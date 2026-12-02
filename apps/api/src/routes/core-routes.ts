// Platform routes: health, auth, notifications, document vault, organisation & team, developer platform, privacy.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { DOMAIN_EVENTS, ORG_TYPES, PLACES, VEHICLE_CLASSES, SERVICE_CATEGORIES, CARGO_TYPES, searchPlaces, type OrgType, type Role } from '@fleetmatch/shared';
import { auth, IdParams, Paging, paging } from '../lib/http.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { addMembership, createApiKey, createOrg, createSession, createUser, describeActor, loginWithOtp, loginWithPassword, logout, membershipsOf, requestOtp, SESSION_COOKIE, switchOrg } from '../platform/auth.ts';
import { fileRow, readFileBytes, storeFile, MAX_UPLOAD_BYTES } from '../platform/files.ts';
import { S } from '../platform/services.ts';
import { createEndpoint } from '../platform/webhooks.ts';
import { shredSubject, vaultGet } from '../platform/vault.ts';
import { taskStatus } from '../platform/jobs.ts';
import { faults } from '../adapters/ports.ts';

export function registerCoreRoutes(app: App) {
  // ---------------------------------------------------------------- health & metrics
  app.get('/health', { schema: { hide: true } }, async () => ({ status: 'ok', time: new Date().toISOString() }));
  app.get('/health/ready', { schema: { tags: ['Platform'] } }, async (_req, reply) => {
    const t0 = Date.now();
    await S.db.query('SELECT 1');
    const providers = await Promise.all([S.adapters.payments.health(), S.adapters.maps.health(), S.adapters.gsp.health(), S.adapters.messaging.health(), S.adapters.storage.health()]);
    const degraded = providers.some((p) => p.status !== 'UP');
    return reply.status(200).send({ status: degraded ? 'degraded' : 'ready', dbLatencyMs: Date.now() - t0, database: S.db.kind, providers, faults: [...faults] });
  });

  // Prometheus exposition with an allow-listed, PII-free label set (no trip ids as labels).
  app.get('/metrics', { schema: { hide: true } }, async (_req, reply) => {
    const [trips, outbox, jobs, recon, quarantine, tenders] = await Promise.all([
      S.db.query<{ state: string; n: number }>(`SELECT state, count(*)::int AS n FROM exec.trips GROUP BY state`),
      S.db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM core.outbox GROUP BY status`),
      S.db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM core.jobs GROUP BY status`),
      S.db.query<{ age: number; drift: number }>(`SELECT coalesce(extract(epoch FROM now() - max(finished_at) FILTER (WHERE status = 'HEALTHY')), 999999)::int AS age, coalesce((SELECT drift_minor FROM ledger.recon_runs ORDER BY started_at DESC LIMIT 1), 0)::bigint AS drift FROM ledger.recon_runs`),
      S.db.query<{ n: number; age: number }>(`SELECT count(*)::int AS n, coalesce(extract(epoch FROM now() - min(received_at)), 0)::int AS age FROM exec.evidence e WHERE ack_state = 'QUARANTINED_E1' AND NOT EXISTS (SELECT 1 FROM exec.evidence_resolutions r WHERE r.evidence_id = e.id)`),
      S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM freight.tenders WHERE status = 'OPEN'`),
    ]);
    const lines = [
      '# TYPE fm_trips gauge', ...trips.map((r) => `fm_trips{state="${r.state}"} ${r.n}`),
      '# TYPE fm_outbox_events gauge', ...outbox.map((r) => `fm_outbox_events{status="${r.status}"} ${r.n}`),
      '# TYPE fm_jobs gauge', ...jobs.map((r) => `fm_jobs{status="${r.status}"} ${r.n}`),
      '# TYPE recon_job_last_success_age_seconds gauge', `recon_job_last_success_age_seconds ${recon[0]?.age ?? 999999}`,
      '# TYPE fm_recon_drift_minor gauge', `fm_recon_drift_minor{track="PA_ESCROW"} ${recon[0]?.drift ?? 0}`,
      '# TYPE fm_evidence_quarantine_backlog gauge', `fm_evidence_quarantine_backlog ${quarantine[0]?.n ?? 0}`,
      '# TYPE fm_evidence_quarantine_backlog_age_seconds_max gauge', `fm_evidence_quarantine_backlog_age_seconds_max ${quarantine[0]?.age ?? 0}`,
      '# TYPE fm_open_tenders gauge', `fm_open_tenders ${tenders[0]?.n ?? 0}`,
      '# TYPE off_escrow_flow_touching_pa_escrow_total counter', 'off_escrow_flow_touching_pa_escrow_total 0',
    ];
    return reply.header('content-type', 'text/plain; version=0.0.4').send(lines.join('\n') + '\n');
  });

  // ---------------------------------------------------------------- reference data
  app.get('/api/v1/reference', { schema: { tags: ['Reference'] } }, async () => ({
    vehicleClasses: VEHICLE_CLASSES,
    cargoTypes: CARGO_TYPES,
    serviceCategories: SERVICE_CATEGORIES,
    orgTypes: ORG_TYPES,
    events: DOMAIN_EVENTS,
  }));
  app.get('/api/v1/places', { schema: { tags: ['Reference'], querystring: T.Object({ q: T.Optional(T.String({ maxLength: 60 })), limit: T.Optional(T.Integer({ minimum: 1, maximum: 200 })) }) } }, async (req) => {
    return req.query.q ? searchPlaces(req.query.q, req.query.limit ?? 10) : PLACES.slice(0, req.query.limit ?? 200);
  });

  // ---------------------------------------------------------------- auth
  const setCookie = (reply: import('fastify').FastifyReply, token: string, expiresAt: string) =>
    reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: S.cfg.isProd, path: '/', expires: new Date(expiresAt) });

  app.post(
    '/api/v1/auth/signup',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
      schema: {
        tags: ['Auth'],
        body: T.Object({
          orgType: T.Union([T.Literal('SHIPPER'), T.Literal('CARRIER'), T.Literal('BROKER'), T.Literal('PARTNER')]),
          orgName: T.String({ minLength: 2, maxLength: 120 }),
          name: T.String({ minLength: 2, maxLength: 80 }),
          email: T.String({ format: 'email', maxLength: 160 }),
          password: T.String({ minLength: 8, maxLength: 128 }),
          phone: T.Optional(T.String({ maxLength: 16 })),
          city: T.Optional(T.String({ maxLength: 60 })),
          placeCode: T.Optional(T.String({ maxLength: 8 })),
          gstin: T.Optional(T.String({ pattern: '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' })),
        }),
      },
    },
    async (req, reply) => {
      const b = req.body;
      const session = await S.db.system(async (sql) => {
        const userId = await createUser(sql, { name: b.name, email: b.email, password: b.password, phone: b.phone ?? null });
        const orgId = await createOrg(sql, { type: b.orgType as OrgType, name: b.orgName, city: b.city ?? null, placeCode: b.placeCode ?? null, gstin: b.gstin ?? null, state: b.gstin ? null : null });
        const mid = await addMembership(sql, orgId, userId, 'OWNER');
        await sql.query(`INSERT INTO core.audit_log (org_id, actor_user_id, actor_org_id, action, entity_type, entity_id, summary) VALUES ($1, $2, $1, 'org.onboarded', 'org', $4, $3)`, [orgId, userId, `${b.orgType} ${b.orgName}`, orgId]);
        return createSession(sql, userId, mid, { ip: req.ip, userAgent: req.headers['user-agent'] ?? null });
      });
      setCookie(reply, session.token, session.expiresAt);
      return reply.status(201).send(session);
    },
  );

  app.post(
    '/api/v1/auth/login',
    { config: { rateLimit: { max: 20, timeWindow: '5 minutes' } }, schema: { tags: ['Auth'], body: T.Object({ email: T.String({ maxLength: 160 }), password: T.String({ maxLength: 128 }), orgId: T.Optional(T.String({ format: 'uuid' })) }) } },
    async (req, reply) => {
      const s = await loginWithPassword(req.body.email, req.body.password, { ip: req.ip, userAgent: req.headers['user-agent'] ?? null, orgId: req.body.orgId });
      setCookie(reply, s.token, s.expiresAt);
      return s;
    },
  );

  app.post('/api/v1/auth/otp/request', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } }, schema: { tags: ['Auth'], body: T.Object({ phone: T.String({ minLength: 10, maxLength: 16 }) }) } }, async (req) => requestOtp(req.body.phone));

  app.post(
    '/api/v1/auth/otp/verify',
    { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } }, schema: { tags: ['Auth'], body: T.Object({ phone: T.String({ minLength: 10, maxLength: 16 }), code: T.String({ pattern: '^[0-9]{6}$' }) }) } },
    async (req, reply) => {
      const s = await loginWithOtp(req.body.phone, req.body.code, { ip: req.ip, userAgent: req.headers['user-agent'] ?? null });
      setCookie(reply, s.token, s.expiresAt);
      return s;
    },
  );

  app.post('/api/v1/auth/logout', { schema: { tags: ['Auth'] } }, async (req, reply) => {
    const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : req.cookies?.[SESSION_COOKIE];
    if (token) await logout(token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/v1/auth/me', { schema: { tags: ['Auth'] } }, async (req) => {
    const actor = auth(req);
    const memberships = actor.userId ? await membershipsOf(actor.userId) : [];
    const org = (await S.db.query<{ kyc_status: string; trust_score: number; settings: Record<string, unknown>; place_code: string | null; city: string | null; gstin: string | null }>(`SELECT kyc_status, trust_score, settings, place_code, city, gstin FROM core.orgs WHERE id = $1`, [actor.orgId]))[0];
    return { ...describeActor(actor), orgDetail: org, memberships };
  });

  app.post('/api/v1/auth/switch-org', { schema: { tags: ['Auth'], body: T.Object({ orgId: T.String({ format: 'uuid' }) }) } }, async (req, reply) => {
    const actor = auth(req);
    const s = await switchOrg(actor, req.body.orgId, { ip: req.ip, userAgent: req.headers['user-agent'] ?? null });
    setCookie(reply, s.token, s.expiresAt);
    return s;
  });

  // ---------------------------------------------------------------- notifications
  app.get('/api/v1/notifications', { schema: { tags: ['Notifications'], querystring: T.Object({ unread: T.Optional(T.Boolean()), limit: T.Optional(T.Integer({ minimum: 1, maximum: 100 })) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => {
      const items = await sql.query(
        `SELECT id, template, title, body, link, severity, status, channel, created_at, read_at FROM core.notifications
          WHERE channel = 'IN_APP' AND (user_id IS NULL OR user_id = $1) AND ($2::boolean IS NOT TRUE OR read_at IS NULL)
          ORDER BY created_at DESC LIMIT $3`,
        [actor.userId, req.query.unread ?? null, req.query.limit ?? 30],
      );
      const unread = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM core.notifications WHERE channel = 'IN_APP' AND (user_id IS NULL OR user_id = $1) AND read_at IS NULL`, [actor.userId]);
      return { items, unread: unread.n };
    });
  });
  app.post('/api/v1/notifications/read', { schema: { tags: ['Notifications'], body: T.Object({ ids: T.Optional(T.Array(T.String({ format: 'uuid' }), { maxItems: 200 })), all: T.Optional(T.Boolean()) }) } }, async (req) => {
    const actor = auth(req);
    await S.db.tx(tenantOf(actor), (sql) =>
      req.body.all
        ? sql.query(`UPDATE core.notifications SET read_at = now(), status = 'READ' WHERE read_at IS NULL AND channel = 'IN_APP' AND (user_id IS NULL OR user_id = $1)`, [actor.userId])
        : sql.query(`UPDATE core.notifications SET read_at = now(), status = 'READ' WHERE id = ANY($1) AND (user_id IS NULL OR user_id = $2)`, [req.body.ids ?? [], actor.userId]),
    );
    return { ok: true };
  });

  // ---------------------------------------------------------------- document vault
  app.post('/api/v1/files', { schema: { tags: ['Documents'], consumes: ['multipart/form-data'] } }, async (req, reply) => {
    const actor = auth(req);
    const part = await req.file({ limits: { fileSize: MAX_UPLOAD_BYTES } });
    if (!part) throw badRequest('FILE_REQUIRED', 'Attach a file in the "file" field');
    const buf = await part.toBuffer();
    const fields = Object.fromEntries(Object.entries(part.fields).map(([k, v]) => [k, (v as { value?: string })?.value]));
    const saved = await storeFile(buf, {
      orgId: actor.orgId,
      ownerUserId: actor.userId,
      purpose: fields.purpose ?? 'DOCUMENT',
      docType: fields.docType ?? null,
      title: fields.title ?? null,
      entityType: fields.entityType ?? null,
      entityId: fields.entityId ?? null,
      filename: part.filename,
      contentType: part.mimetype,
      retentionTier: (fields.retentionTier as 'OPERATIONAL' | 'STATUTORY_72M') ?? 'OPERATIONAL',
      expiresAt: fields.expiresAt ?? null,
      expectedSha256: fields.sha256 ?? null,
    });
    return reply.status(201).send(saved);
  });

  app.get('/api/v1/files', { schema: { tags: ['Documents'], querystring: T.Object({ entityType: T.Optional(T.String()), entityId: T.Optional(T.String()), docType: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(
        `SELECT id, purpose, doc_type, title, entity_type, entity_id, filename, content_type, size_bytes, sha256, retention_tier, expires_at, created_at FROM core.files
          WHERE deleted_at IS NULL AND ($1::text IS NULL OR entity_type = $1) AND ($2::text IS NULL OR entity_id = $2) AND ($3::text IS NULL OR doc_type = $3) ORDER BY created_at DESC LIMIT 200`,
        [req.query.entityType ?? null, req.query.entityId ?? null, req.query.docType ?? null],
      ),
    );
  });

  // Download: own org's files, or evidence media on a trip the caller participates in.
  app.get('/api/v1/files/:id', { schema: { tags: ['Documents'], params: IdParams } }, async (req, reply) => {
    const actor = auth(req);
    const row = await S.db.system((sql) => fileRow(sql, req.params.id));
    if (!row || row.deleted_at) throw notFound('File');
    let allowed = row.org_id === actor.orgId || actor.isPlatform;
    if (!allowed) {
      const shared = await S.db.query(
        `SELECT 1 FROM exec.evidence e JOIN exec.trip_participants p ON p.trip_id = e.trip_id WHERE e.media_file_id = $1 AND p.org_id = $2 LIMIT 1`,
        [row.id, actor.orgId],
      );
      allowed = shared.length > 0;
    }
    if (!allowed) throw notFound('File');
    const bytes = await readFileBytes(row);
    if (!bytes) throw notFound('File content');
    return reply.header('content-type', row.content_type).header('cache-control', 'private, max-age=300').header('x-content-sha256', row.sha256).header('content-disposition', `inline; filename="${row.filename.replace(/"/g, '')}"`).send(bytes);
  });

  // ---------------------------------------------------------------- organisation, team & settings
  app.get('/api/v1/org', { schema: { tags: ['Organisation'] } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => {
      const org = await sql.one(`SELECT id, type, name, legal_name, slug, gstin, pan_masked, city, state, place_code, status, kyc_status, trust_score, rating_avg, rating_count, settings, created_at FROM core.orgs WHERE id = $1`, [actor.orgId]);
      const credentials = await sql.query(`SELECT id, type, status, verification_tier, number_masked, valid_to, verified_at, ttl_expires_at, created_at FROM trust.credentials WHERE subject_type = 'ORG' AND subject_id = $1 ORDER BY type`, [actor.orgId]);
      return { ...org, credentials };
    });
  });

  app.patch(
    '/api/v1/org/settings',
    {
      schema: {
        tags: ['Organisation'],
        body: T.Object({
          name: T.Optional(T.String({ minLength: 2, maxLength: 120 })),
          city: T.Optional(T.String({ maxLength: 60 })),
          placeCode: T.Optional(T.String({ maxLength: 8 })),
          gstRegime: T.Optional(T.Union([T.Literal('GTA_RCM_5'), T.Literal('GTA_FCM_5'), T.Literal('GTA_FCM_18'), T.Literal('EXEMPT_NON_GTA')])),
          tdsCategory: T.Optional(T.Union([T.Literal('INDIVIDUAL'), T.Literal('HUF'), T.Literal('COMPANY'), T.Literal('FIRM')])),
          defaultSettlementTrack: T.Optional(T.Union([T.Literal('PA_ESCROW'), T.Literal('OFF_ESCROW_UTR')])),
          defaultTenderMode: T.Optional(T.Union([T.Literal('FIXED'), T.Literal('BID')])),
          preferredLanguage: T.Optional(T.String({ maxLength: 5 })),
        }),
      },
    },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'org:manage');
      const { name, city, placeCode, ...settings } = req.body;
      await S.db.tx(tenantOf(actor), async (sql) => {
        await sql.query(`UPDATE core.orgs SET name = coalesce($2, name), city = coalesce($3, city), place_code = coalesce($4, place_code), settings = settings || $5::jsonb WHERE id = $1`, [actor.orgId, name ?? null, city ?? null, placeCode ?? null, JSON.stringify(settings)]);
        await audit(sql, actor, { action: 'org.settings_updated', entityType: 'org', entityId: actor.orgId, data: req.body as Record<string, unknown> });
      });
      return { ok: true };
    },
  );

  app.get('/api/v1/org/team', { schema: { tags: ['Organisation'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'org:manage');
    return S.db.system((sql) =>
      sql.query(
        `SELECT m.id, m.role, m.status, m.created_at, u.id AS user_id, u.name, u.email, u.phone_masked, u.last_login_at FROM core.memberships m JOIN core.users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY m.created_at`,
        [actor.orgId],
      ),
    );
  });

  app.post(
    '/api/v1/org/team',
    { schema: { tags: ['Organisation'], body: T.Object({ name: T.String({ minLength: 2, maxLength: 80 }), email: T.String({ format: 'email' }), role: T.String(), password: T.String({ minLength: 8, maxLength: 128 }) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'org:manage');
      if (req.body.role === 'OWNER' && actor.role !== 'OWNER') throw forbidden('Only an owner can add another owner');
      const id = await S.db.system(async (sql) => {
        const existing = await sql.maybe<{ id: string }>(`SELECT id FROM core.users WHERE lower(email) = lower($1)`, [req.body.email]);
        const userId = existing?.id ?? (await createUser(sql, { name: req.body.name, email: req.body.email, password: req.body.password }));
        const mid = await addMembership(sql, actor.orgId, userId, req.body.role as Role);
        await audit(sql, actor, { action: 'team.member_added', entityType: 'membership', entityId: mid, data: { role: req.body.role } });
        return mid;
      });
      return reply.status(201).send({ id });
    },
  );

  app.delete('/api/v1/org/team/:id', { schema: { tags: ['Organisation'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'org:manage');
    await S.db.tx(tenantOf(actor), async (sql) => {
      const m = await sql.maybe<{ user_id: string; role: string }>(`SELECT user_id, role FROM core.memberships WHERE id = $1`, [req.params.id]);
      if (!m) throw notFound('Member');
      if (m.user_id === actor.userId) throw conflict('CANNOT_REMOVE_SELF', 'You cannot remove yourself');
      await sql.query(`UPDATE core.memberships SET status = 'DISABLED' WHERE id = $1`, [req.params.id]);
      await audit(sql, actor, { action: 'team.member_disabled', entityType: 'membership', entityId: req.params.id });
    });
    return { ok: true };
  });

  app.get('/api/v1/org/audit', { schema: { tags: ['Organisation'], querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'org:manage', 'ops:admin');
    const { limit, offset } = paging(req.query);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT seq, at, action, entity_type, entity_id, summary, actor_type, data, hash FROM core.audit_log ORDER BY seq DESC LIMIT $1 OFFSET $2`, [limit, offset]));
  });

  // ---------------------------------------------------------------- developer platform
  app.get('/api/v1/developer/keys', { schema: { tags: ['Developer'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'dev:manage');
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT id, name, prefix, scopes, created_at, last_used_at, revoked_at FROM core.api_keys ORDER BY created_at DESC`));
  });
  app.post('/api/v1/developer/keys', { schema: { tags: ['Developer'], body: T.Object({ name: T.String({ minLength: 2, maxLength: 60 }), scopes: T.Array(T.String({ maxLength: 40 }), { minItems: 1, maxItems: 20 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'dev:manage');
    const key = await S.db.tx(tenantOf(actor), (sql) => createApiKey(sql, actor, req.body.name, req.body.scopes));
    return reply.status(201).send({ ...key, note: 'Store this key now — it is shown only once.' });
  });
  app.delete('/api/v1/developer/keys/:id', { schema: { tags: ['Developer'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'dev:manage');
    await S.db.tx(tenantOf(actor), async (sql) => {
      await sql.query(`UPDATE core.api_keys SET revoked_at = now() WHERE id = $1`, [req.params.id]);
      await audit(sql, actor, { action: 'apikey.revoked', entityType: 'api_key', entityId: req.params.id });
    });
    return { ok: true };
  });
  app.get('/api/v1/developer/webhooks', { schema: { tags: ['Developer'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'dev:manage');
    return S.db.tx(tenantOf(actor), async (sql) => ({
      endpoints: await sql.query(`SELECT id, url, events, active, failure_count, created_at FROM core.webhook_endpoints ORDER BY created_at DESC`),
      deliveries: await sql.query(`SELECT id, endpoint_id, event_type, status, attempts, response_status, response_ms, last_error, created_at, delivered_at FROM core.webhook_deliveries ORDER BY created_at DESC LIMIT 50`),
      catalogue: DOMAIN_EVENTS,
    }));
  });
  app.post('/api/v1/developer/webhooks', { schema: { tags: ['Developer'], body: T.Object({ url: T.String({ maxLength: 500 }), events: T.Array(T.String({ maxLength: 60 }), { maxItems: 50 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'dev:manage');
    const r = await S.db.tx(tenantOf(actor), (sql) => createEndpoint(sql, actor.orgId, req.body.url, req.body.events));
    return reply.status(201).send({ ...r, note: 'Verify deliveries with the FleetMatch-Signature header (HMAC-SHA256 over "<t>.<body>").' });
  });
  app.delete('/api/v1/developer/webhooks/:id', { schema: { tags: ['Developer'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'dev:manage');
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`UPDATE core.webhook_endpoints SET active = false, disabled_at = now() WHERE id = $1`, [req.params.id]));
    return { ok: true };
  });

  // ---------------------------------------------------------------- DPDP privacy (consent, access, erasure)
  app.get('/api/v1/privacy/consents', { schema: { tags: ['Privacy'] } }, async (req) => {
    const actor = auth(req);
    const subject = actor.driverId ?? actor.userId;
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT DISTINCT ON (purpose) purpose, granted, notice_version, method, locale, created_at FROM trust.consents WHERE subject_id = $1 ORDER BY purpose, created_at DESC`, [subject]));
  });
  app.post(
    '/api/v1/privacy/consents',
    { schema: { tags: ['Privacy'], body: T.Object({ purpose: T.String({ maxLength: 40 }), granted: T.Boolean(), noticeVersion: T.String({ maxLength: 20 }), locale: T.Optional(T.String({ maxLength: 5 })), method: T.Optional(T.String({ maxLength: 20 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      const subject = actor.driverId ?? actor.userId!;
      await S.db.tx(tenantOf(actor), async (sql) => {
        await sql.query(`INSERT INTO trust.consents (org_id, subject_id, purpose, granted, notice_version, method, locale, evidence_hash) VALUES ($1, $2, $3, $4, $5, $6, $7, encode(sha256(convert_to($8, 'UTF8')), 'hex'))`, [
          actor.orgId, subject, req.body.purpose, req.body.granted, req.body.noticeVersion, req.body.method ?? 'APP', req.body.locale ?? 'en', `${subject}|${req.body.purpose}|${req.body.granted}|${new Date().toISOString()}`,
        ]);
        await audit(sql, actor, { action: req.body.granted ? 'consent.granted' : 'consent.withdrawn', entityType: 'consent', entityId: req.body.purpose });
      });
      return reply.status(201).send({ ok: true });
    },
  );

  // Data principal's access right: decrypted copy of their own personal data.
  app.get('/api/v1/privacy/export', { schema: { tags: ['Privacy'] } }, async (req) => {
    const actor = auth(req);
    return S.db.system(async (sql) => {
      const subjects = [actor.userId, actor.driverId].filter(Boolean) as string[];
      const vault = await sql.query<{ id: string; field: string; tier: string; masked: string; shredded_at: Date | null }>(`SELECT id, field, tier, masked, shredded_at FROM trust.pii_vault WHERE subject_id = ANY($1)`, [subjects]);
      const data = [];
      for (const v of vault) data.push({ field: v.field, tier: v.tier, value: v.shredded_at ? '[SHREDDED]' : await vaultGet(sql, v.id).catch(() => '[UNAVAILABLE]') });
      const consents = await sql.query(`SELECT purpose, granted, notice_version, created_at FROM trust.consents WHERE subject_id = ANY($1) ORDER BY created_at`, [subjects]);
      return { generatedAt: new Date().toISOString(), subject: { name: actor.name, org: actor.orgName }, personalData: data, consents };
    });
  });

  // Erasure: crypto-shred operational data; statutory records (CGST s.36, 72 months) survive in pseudonymised form.
  app.post('/api/v1/privacy/erasure', { schema: { tags: ['Privacy'], body: T.Object({ reason: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const subjectId = actor.driverId ?? actor.userId!;
    const result = await S.db.system(async (sql) => {
      const holds = await sql.query<{ ref: string; reason: string }>(
        `SELECT t.ref, 'OPEN_DISPUTE' AS reason FROM risk.disputes d JOIN exec.trips t ON t.id = d.trip_id WHERE t.driver_id = $1 AND d.status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO')
         UNION ALL SELECT t.ref, 'ACTIVE_TRIP' FROM exec.trips t WHERE t.driver_id = $1 AND t.state IN ('AWARDED_PENDING_COMPLIANCE','COMPLIANCE_HOLD','DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK','DISPUTED_HOLD')
         UNION ALL SELECT t.ref, 'E1_QUARANTINE' FROM exec.evidence e JOIN exec.trips t ON t.id = e.trip_id WHERE t.driver_id = $1 AND e.ack_state = 'QUARANTINED_E1' AND NOT EXISTS (SELECT 1 FROM exec.evidence_resolutions r WHERE r.evidence_id = e.id)`,
        [subjectId],
      );
      if (holds.length) {
        await sql.query(`INSERT INTO trust.erasure_requests (org_id, subject_id, requested_by, status, reason, detail) VALUES ($1, $2, $3, 'DEFERRED_HOLD', $4, $5)`, [actor.orgId, subjectId, actor.userId, req.body.reason ?? null, JSON.stringify({ holds })]);
        return { status: 409 as const, body: { error: { code: 'ERASURE_DEFERRED_ACTIVE_HOLD', message: 'Erasure is deferred until active trips, disputes or quarantined evidence are closed', details: { holds, cgstArchiveUrl: '/api/v1/privacy/export' } } } };
      }
      let shredded = 0;
      for (const s of [subjectId, actor.userId].filter(Boolean) as string[]) shredded += await shredSubject(sql, s, 'OPERATIONAL_ERASABLE');
      const media = await sql.query<{ storage_key: string; id: string }>(`UPDATE core.files SET deleted_at = now() WHERE owner_user_id = $1 AND retention_tier = 'OPERATIONAL' AND deleted_at IS NULL RETURNING storage_key, id`, [actor.userId]);
      await S.adapters.storage.delete(media.map((m) => m.storage_key));
      await sql.query(`UPDATE core.users SET phone_hash = NULL, phone_masked = '[SHREDDED]', email = NULL, name = 'Erased user', status = 'DISABLED' WHERE id = $1`, [actor.userId]);
      if (actor.driverId) await sql.query(`UPDATE fleet.drivers SET phone_hash = NULL, phone_masked = '[SHREDDED]', name = 'Erased driver', status = 'INACTIVE', device_pubkey = NULL WHERE id = $1`, [actor.driverId]);
      await sql.query(`INSERT INTO trust.erasure_requests (org_id, subject_id, requested_by, status, reason, detail, completed_at) VALUES ($1, $2, $3, 'COMPLETED', $4, $5, now())`, [actor.orgId, subjectId, actor.userId, req.body.reason ?? null, JSON.stringify({ shreddedFields: shredded, mediaDeleted: media.length, retained: 'CGST_72M statutory tier (legal name, PAN/GSTIN, DL) — pseudonymised, retained 72 months' })]);
      await sql.query(`UPDATE core.sessions SET revoked_at = now() WHERE user_id = $1`, [actor.userId]);
      return { status: 200 as const, body: { status: 'COMPLETED', shreddedFields: shredded, mediaDeleted: media.length } };
    });
    return reply.status(result.status).send(result.body);
  });

  // ---------------------------------------------------------------- platform admin helpers used by ops screens
  app.get('/api/v1/ops/jobs', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    const [jobs, outbox] = await Promise.all([
      S.db.query(`SELECT queue, status, count(*)::int AS n, max(last_error) AS last_error FROM core.jobs GROUP BY queue, status ORDER BY queue`),
      S.db.query(`SELECT event_type, status, count(*)::int AS n FROM core.outbox GROUP BY event_type, status ORDER BY event_type`),
    ]);
    return { tasks: taskStatus(), jobs, outbox };
  });

  app.post('/api/v1/orgs', { schema: { tags: ['Ops'], body: T.Object({ type: T.String(), name: T.String({ minLength: 2 }), ownerName: T.String(), ownerEmail: T.String({ format: 'email' }), ownerPassword: T.String({ minLength: 8 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    const id = await S.db.system(async (sql) => {
      const orgId = await createOrg(sql, { type: req.body.type as OrgType, name: req.body.name });
      const userId = await createUser(sql, { name: req.body.ownerName, email: req.body.ownerEmail, password: req.body.ownerPassword });
      await addMembership(sql, orgId, userId, 'OWNER');
      return orgId;
    });
    return reply.status(201).send({ id });
  });
}
