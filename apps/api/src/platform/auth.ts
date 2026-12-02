// Authentication: password + phone-OTP login, opaque revocable sessions, org switching, API keys.
// Session and API-key secrets are stored only as HMAC-SHA256 digests peppered with TOKEN_PEPPER.

import { ORG_TYPES, permissionsFor, type OrgType, type Permission, type Role } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { hashPassword, hmacHex, normalizePhone, numericCode, randomToken, safeEqualHex, verifyPassword } from '../lib/crypto.ts';
import { AppError, badRequest, conflict, unauthenticated } from '../lib/errors.ts';
import { buildActor, type Actor } from './actor.ts';
import { audit } from './audit.ts';
import { S } from './services.ts';
import { lookupHash, mask, vaultPut } from './vault.ts';

export const SESSION_COOKIE = 'fm_session';

export const tokenHash = (token: string) => hmacHex(S.cfg.tokenPepper, `tok:${token}`);
export const phoneLookup = (phone: string) => lookupHash('PHONE', normalizePhone(phone));

interface SessionRow {
  session_id: string;
  user_id: string;
  user_name: string;
  locale: string;
  membership_id: string;
  role: Role;
  driver_id: string | null;
  org_id: string;
  org_type: OrgType;
  org_name: string;
  org_status: string;
  expires_at: Date;
  user_status: string;
  membership_status: string;
}

const cache = new Map<string, { actor: Actor; until: number }>();

export function invalidateSessionCache(hash?: string) {
  if (hash) cache.delete(hash);
  else cache.clear();
}

export async function createSession(sql: Sql, userId: string, membershipId: string, meta: { ip?: string | null; userAgent?: string | null }) {
  const token = `fms_${randomToken(32)}`;
  const expires = new Date(Date.now() + S.cfg.sessionTtlDays * 86400_000);
  await sql.query(`INSERT INTO core.sessions (user_id, membership_id, token_hash, ip, user_agent, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
    userId,
    membershipId,
    tokenHash(token),
    meta.ip ?? null,
    meta.userAgent?.slice(0, 300) ?? null,
    expires.toISOString(),
  ]);
  await sql.query(`UPDATE core.users SET last_login_at = now() WHERE id = $1`, [userId]);
  return { token, expiresAt: expires.toISOString() };
}

export async function resolveSession(token: string, ip: string | null): Promise<Actor | null> {
  const h = tokenHash(token);
  const hit = cache.get(h);
  if (hit && hit.until > Date.now()) return { ...hit.actor, ip };
  const row = (
    await S.db.query<SessionRow>(
      `SELECT s.id AS session_id, u.id AS user_id, u.name AS user_name, u.locale, u.status AS user_status,
              m.id AS membership_id, m.role, m.driver_id, m.status AS membership_status,
              o.id AS org_id, o.type AS org_type, o.name AS org_name, o.status AS org_status, s.expires_at
         FROM core.sessions s
         JOIN core.users u ON u.id = s.user_id
         JOIN core.memberships m ON m.id = s.membership_id
         JOIN core.orgs o ON o.id = m.org_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
      [h],
    )
  )[0];
  if (!row || row.user_status !== 'ACTIVE' || row.membership_status !== 'ACTIVE' || row.org_status === 'SUSPENDED') return null;
  const actor = buildActor({
    kind: 'user',
    userId: row.user_id,
    name: row.user_name,
    orgId: row.org_id,
    orgType: row.org_type,
    orgName: row.org_name,
    role: row.role,
    membershipId: row.membership_id,
    driverId: row.driver_id,
    sessionId: row.session_id,
    apiKeyId: null,
    scopes: null,
    locale: row.locale,
    ip,
  });
  cache.set(h, { actor, until: Date.now() + 15_000 });
  if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  // Sliding last-seen, throttled by the cache window.
  void S.db.query(`UPDATE core.sessions SET last_seen_at = now() WHERE id = $1`, [row.session_id]).catch(() => undefined);
  return actor;
}

export async function resolveApiKey(key: string, ip: string | null): Promise<Actor | null> {
  const row = (
    await S.db.query<{ id: string; org_id: string; scopes: string[]; org_type: OrgType; org_name: string; name: string }>(
      `SELECT k.id, k.org_id, k.scopes, k.name, o.type AS org_type, o.name AS org_name
         FROM core.api_keys k JOIN core.orgs o ON o.id = k.org_id
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND o.status <> 'SUSPENDED'`,
      [tokenHash(key)],
    )
  )[0];
  if (!row) return null;
  void S.db.query(`UPDATE core.api_keys SET last_used_at = now() WHERE id = $1`, [row.id]).catch(() => undefined);
  // API keys act with ADMIN-level role of their org, narrowed by scopes.
  const role: Role = row.org_type === 'PLATFORM' ? 'VIEWER' : 'ADMIN';
  return buildActor({
    kind: 'apikey',
    userId: null,
    name: `API key: ${row.name}`,
    orgId: row.org_id,
    orgType: row.org_type,
    orgName: row.org_name,
    role,
    membershipId: null,
    driverId: null,
    sessionId: null,
    apiKeyId: row.id,
    scopes: row.scopes,
    locale: 'en',
    ip,
  });
}

async function pickMembership(sql: Sql, userId: string, orgId?: string) {
  const ms = await sql.query<{ id: string; org_id: string; role: Role }>(
    `SELECT m.id, m.org_id, m.role FROM core.memberships m JOIN core.orgs o ON o.id = m.org_id
      WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND o.status <> 'SUSPENDED' ORDER BY m.created_at`,
    [userId],
  );
  if (!ms.length) throw new AppError(403, 'NO_ACTIVE_MEMBERSHIP', 'This account is not a member of any active organisation');
  if (orgId) {
    const m = ms.find((x) => x.org_id === orgId);
    if (!m) throw new AppError(403, 'NOT_A_MEMBER', 'You are not a member of that organisation');
    return m;
  }
  return ms[0]!;
}

export async function loginWithPassword(email: string, password: string, meta: { ip?: string | null; userAgent?: string | null; orgId?: string }) {
  const user = (await S.db.query<{ id: string; password_hash: string | null; status: string }>(`SELECT id, password_hash, status FROM core.users WHERE lower(email) = lower($1)`, [email.trim()]))[0];
  // Constant-ish time: always run a scrypt verification, even for unknown e-mails.
  const ok = await verifyPassword(password, user?.password_hash ?? 'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  if (!user || !ok || user.status !== 'ACTIVE') {
    await S.db.system((sql) => audit(sql, null, { action: 'auth.login_failed', entityType: 'user', entityId: user?.id, data: { emailPrefix: email.slice(0, 3) } }));
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  }
  return S.db.system(async (sql) => {
    const m = await pickMembership(sql, user.id, meta.orgId);
    const session = await createSession(sql, user.id, m.id, meta);
    await sql.query(`INSERT INTO core.audit_log (org_id, actor_user_id, actor_org_id, action, entity_type, entity_id) VALUES ($1, $2, $1, 'auth.login', 'user', $3)`, [m.org_id, user.id, user.id]);
    return session;
  });
}

// Seeded demo drivers (+91 90000 000xx). On a public demo site only these numbers get their OTP on screen.
const DEMO_PHONE = /^\+9190000000\d{2}$/;

export async function requestOtp(phone: string, purpose = 'LOGIN'): Promise<{ challengeId: string; devCode?: string; maskedPhone: string }> {
  const p = normalizePhone(phone);
  if (!/^\+\d{10,15}$/.test(p)) throw badRequest('INVALID_PHONE', 'Enter a valid mobile number');
  const target = phoneLookup(p);
  const code = numericCode(6);
  const id = await S.db.system(async (sql) => {
    const recent = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM core.otp_challenges WHERE target_hash = $1 AND created_at > now() - interval '1 hour'`, [target]);
    if (recent.n >= 6) throw new AppError(429, 'OTP_RATE_LIMITED', 'Too many OTP requests. Try again in an hour.');
    const row = await sql.one<{ id: string }>(
      `INSERT INTO core.otp_challenges (purpose, target_hash, code_hash, expires_at) VALUES ($1, $2, $3, now() + interval '10 minutes') RETURNING id`,
      [purpose, target, hmacHex(S.cfg.tokenPepper, `otp:${code}`)],
    );
    return row.id;
  });
  await S.adapters.messaging.send('SMS', p, `${code} is your FleetMatch verification code. Valid for 10 minutes. Never share it.`);
  return { challengeId: id, maskedPhone: mask('PHONE', p), ...(S.cfg.exposeDevSecrets || (S.cfg.publicDemo && DEMO_PHONE.test(p)) ? { devCode: code } : {}) };
}

export async function verifyOtpChallenge(sql: Sql, phone: string, code: string, purpose = 'LOGIN'): Promise<void> {
  const target = phoneLookup(phone);
  const ch = await sql.maybe<{ id: string; code_hash: string; attempts: number; max_attempts: number }>(
    `SELECT id, code_hash, attempts, max_attempts FROM core.otp_challenges
      WHERE target_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
    [target, purpose],
  );
  if (!ch) throw new AppError(401, 'OTP_EXPIRED', 'The code has expired. Request a new one.');
  if (ch.attempts >= ch.max_attempts) throw new AppError(429, 'OTP_LOCKED', 'Too many wrong attempts. Request a new code.');
  const ok = safeEqualHex(ch.code_hash, hmacHex(S.cfg.tokenPepper, `otp:${code.trim()}`));
  if (!ok) {
    await sql.query(`UPDATE core.otp_challenges SET attempts = attempts + 1 WHERE id = $1`, [ch.id]);
    throw new AppError(401, 'OTP_INVALID', `Incorrect code. ${ch.max_attempts - ch.attempts - 1} attempts left.`);
  }
  await sql.query(`UPDATE core.otp_challenges SET consumed_at = now() WHERE id = $1`, [ch.id]);
}

export async function loginWithOtp(phone: string, code: string, meta: { ip?: string | null; userAgent?: string | null }) {
  // Two transactions: a wrong code must still persist its attempt counter even though login fails.
  let verifyError: unknown = null;
  await S.db.system(async (sql) => {
    try {
      await verifyOtpChallenge(sql, phone, code);
    } catch (e) {
      verifyError = e;
    }
  });
  if (verifyError) throw verifyError;
  return S.db.system(async (sql) => {
    const user = await sql.maybe<{ id: string; status: string }>(`SELECT id, status FROM core.users WHERE phone_hash = $1`, [phoneLookup(phone)]);
    if (!user || user.status !== 'ACTIVE') throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'No FleetMatch account uses this number. Ask your fleet owner to add you.');
    const m = await pickMembership(sql, user.id);
    return createSession(sql, user.id, m.id, meta);
  });
}

export async function switchOrg(actor: Actor, orgId: string, meta: { ip?: string | null; userAgent?: string | null }) {
  if (!actor.userId) throw unauthenticated();
  return S.db.system(async (sql) => {
    const m = await pickMembership(sql, actor.userId!, orgId);
    if (actor.sessionId) await sql.query(`UPDATE core.sessions SET revoked_at = now() WHERE id = $1`, [actor.sessionId]);
    invalidateSessionCache();
    return createSession(sql, actor.userId!, m.id, meta);
  });
}

export async function logout(token: string) {
  const h = tokenHash(token);
  invalidateSessionCache(h);
  await S.db.query(`UPDATE core.sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [h]);
}

export async function membershipsOf(userId: string) {
  return S.db.query<{ org_id: string; org_name: string; org_type: OrgType; role: Role }>(
    `SELECT o.id AS org_id, o.name AS org_name, o.type AS org_type, m.role FROM core.memberships m JOIN core.orgs o ON o.id = m.org_id
      WHERE m.user_id = $1 AND m.status = 'ACTIVE' ORDER BY o.name`,
    [userId],
  );
}

export function describeActor(actor: Actor) {
  return {
    user: { id: actor.userId, name: actor.name, locale: actor.locale },
    org: { id: actor.orgId, name: actor.orgName, type: actor.orgType },
    role: actor.role,
    driverId: actor.driverId,
    permissions: [...actor.permissions] as Permission[],
    isPlatform: actor.isPlatform,
  };
}

// ---------------------------------------------------------------- user & org provisioning
export interface NewUser {
  name: string;
  email?: string | null;
  phone?: string | null;
  password?: string | null;
  locale?: string;
}

export async function createUser(sql: Sql, u: NewUser): Promise<string> {
  const email = u.email?.trim().toLowerCase() || null;
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid e-mail address');
  if (u.password && u.password.length < 8) throw badRequest('WEAK_PASSWORD', 'Password must be at least 8 characters');
  if (email) {
    const dup = await sql.maybe(`SELECT 1 FROM core.users WHERE lower(email) = $1`, [email]);
    if (dup) throw conflict('EMAIL_TAKEN', 'An account with this e-mail already exists');
  }
  const phone = u.phone ? normalizePhone(u.phone) : null;
  const pHash = phone ? phoneLookup(phone) : null;
  if (pHash) {
    const dup = await sql.maybe(`SELECT 1 FROM core.users WHERE phone_hash = $1`, [pHash]);
    if (dup) throw conflict('PHONE_TAKEN', 'An account with this mobile number already exists');
  }
  const row = await sql.one<{ id: string }>(
    `INSERT INTO core.users (name, email, phone_hash, phone_masked, password_hash, locale) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [u.name.trim(), email, pHash, phone ? mask('PHONE', phone) : null, u.password ? await hashPassword(u.password) : null, u.locale ?? 'en'],
  );
  if (phone) {
    const ref = await vaultPut(sql, row.id, 'PHONE', phone);
    await sql.query(`UPDATE core.users SET phone_vault_id = $2 WHERE id = $1`, [row.id, ref.id]);
  }
  return row.id;
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'org'
  );
}

export async function createOrg(sql: Sql, o: { type: OrgType; name: string; city?: string | null; state?: string | null; placeCode?: string | null; gstin?: string | null; settings?: Record<string, unknown> }): Promise<string> {
  if (!ORG_TYPES.includes(o.type)) throw badRequest('INVALID_ORG_TYPE', 'Unknown organisation type');
  let slug = slugify(o.name);
  const taken = await sql.maybe(`SELECT 1 FROM core.orgs WHERE slug = $1`, [slug]);
  if (taken) slug = `${slug}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const defaults: Record<OrgType, Record<string, unknown>> = {
    SHIPPER: { defaultSettlementTrack: 'PA_ESCROW', tdsCategory: 'COMPANY' },
    CARRIER: { gstRegime: 'GTA_RCM_5', tdsCategory: 'INDIVIDUAL', ownedVehicles: 1, tdsDeclaration: false, panVerified: false, paKycVerified: false },
    BROKER: { gstRegime: 'GTA_FCM_18', tdsCategory: 'COMPANY' },
    PARTNER: { commissionBps: 1000 },
    PLATFORM: {},
  };
  const row = await sql.one<{ id: string }>(
    `INSERT INTO core.orgs (type, name, legal_name, slug, gstin, city, state, place_code, settings) VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [o.type, o.name.trim(), slug, o.gstin ?? null, o.city ?? null, o.state ?? null, o.placeCode ?? null, JSON.stringify({ ...defaults[o.type], ...(o.settings ?? {}) })],
  );
  return row.id;
}

export async function addMembership(sql: Sql, orgId: string, userId: string, role: Role, driverId: string | null = null): Promise<string> {
  const org = await sql.one<{ type: OrgType }>(`SELECT type FROM core.orgs WHERE id = $1`, [orgId]);
  if (!permissionsFor(org.type, role).length) throw badRequest('INVALID_ROLE', `Role ${role} is not valid for a ${org.type} organisation`);
  const row = await sql.one<{ id: string }>(
    `INSERT INTO core.memberships (org_id, user_id, role, driver_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'ACTIVE', driver_id = coalesce(EXCLUDED.driver_id, core.memberships.driver_id) RETURNING id`,
    [orgId, userId, role, driverId],
  );
  return row.id;
}

export async function createApiKey(sql: Sql, actor: Actor, name: string, scopes: string[]) {
  const key = `fmk_live_${randomToken(24)}`;
  const row = await sql.one<{ id: string }>(`INSERT INTO core.api_keys (org_id, name, prefix, key_hash, scopes, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [
    actor.orgId,
    name,
    key.slice(0, 13),
    tokenHash(key),
    scopes,
    actor.userId,
  ]);
  await audit(sql, actor, { action: 'apikey.created', entityType: 'api_key', entityId: row.id, data: { name, scopes } });
  return { id: row.id, key };
}
