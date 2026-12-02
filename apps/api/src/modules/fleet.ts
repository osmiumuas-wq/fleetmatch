// Fleet Network (Division 2): vehicles, drivers, credentials (TrustGraph P10), maintenance, fuel, availability.

import { VEHICLE_REQUIRED_CREDENTIALS, isVehicleClass, vehicleClass, HOS_POLICY, type CredentialType } from '@fleetmatch/shared';
import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import type { Sql } from '../db/client.ts';
import { auth, IdParams, Paging, paging } from '../lib/http.ts';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.ts';
import { requireOrgType, requirePerm, tenantOf, type Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { S } from '../platform/services.ts';
import { vaultPut } from '../platform/vault.ts';
import { normalizePhone } from '../lib/crypto.ts';
import { addMembership, createUser, phoneLookup } from '../platform/auth.ts';
import { sha256Hex } from '../lib/crypto.ts';

export const normReg = (r: string) => r.toUpperCase().replace(/[\s-]/g, '');

// ---------------------------------------------------------------- credentials
export interface CredentialInput {
  subjectType: 'ORG' | 'VEHICLE' | 'DRIVER' | 'SERVICE_POINT';
  subjectId: string;
  type: CredentialType;
  number?: string | null;
  issuer?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  fileId?: string | null;
  attributes?: Record<string, unknown>;
}

export async function upsertCredential(sql: Sql, orgId: string, c: CredentialInput, verification?: { tier: 'E2' | 'E3'; source: string; ttlDays: number; evidence: string }) {
  let numberMasked: string | null = null;
  let vaultId: string | null = null;
  if (c.number) {
    const field = c.type === 'ORG_PAN' ? 'PAN' : c.type === 'ORG_GSTIN' ? 'GSTIN' : c.type === 'DRIVER_LICENSE' ? 'DL_NUMBER' : null;
    if (field) {
      const ref = await vaultPut(sql, c.subjectId, field, c.number);
      vaultId = ref.id;
      numberMasked = ref.masked;
    } else {
      numberMasked = c.number.length > 4 ? `••${c.number.slice(-6)}` : c.number;
    }
  }
  const existing = await sql.maybe<{ id: string }>(`SELECT id FROM trust.credentials WHERE subject_type = $1 AND subject_id = $2 AND type = $3 AND status <> 'REVOKED' ORDER BY created_at DESC LIMIT 1`, [c.subjectType, c.subjectId, c.type]);
  const status = verification ? 'VERIFIED' : 'PENDING';
  const params = [
    orgId, c.subjectType, c.subjectId, c.type, numberMasked, vaultId, c.issuer ?? null, c.validFrom ?? null, c.validTo ?? null, status,
    verification?.tier ?? 'E0', verification?.source ?? 'SELF_DECLARED', verification ? new Date().toISOString() : null,
    verification ? new Date(Date.now() + verification.ttlDays * 86400_000).toISOString() : null,
    verification ? sha256Hex(verification.evidence) : null, c.fileId ?? null, JSON.stringify(c.attributes ?? {}),
  ];
  if (existing) {
    // Every placeholder must be referenced (and typed) or PostgreSQL cannot infer parameter types.
    const [orgIdP, , , , masked, vault, issuer, from, to, status, tier, source, verifiedAt, ttl, evidence, fileId, attrs] = params;
    await sql.query(
      `UPDATE trust.credentials SET org_id = $1, number_masked = coalesce($2::text, number_masked), number_vault_id = coalesce($3::uuid, number_vault_id), issuer = coalesce($4::text, issuer),
              valid_from = coalesce($5::date, valid_from), valid_to = coalesce($6::date, valid_to), status = $7, verification_tier = $8, source = $9,
              verified_at = $10::timestamptz, ttl_expires_at = $11::timestamptz, evidence_hash = $12::text, file_id = coalesce($13::uuid, file_id), attributes = $14::jsonb
        WHERE id = $15`,
      [orgIdP, masked, vault, issuer, from, to, status, tier, source, verifiedAt, ttl, evidence, fileId, attrs, existing.id],
    );
    return existing.id;
  }
  const row = await sql.one<{ id: string }>(
    `INSERT INTO trust.credentials (org_id, subject_type, subject_id, type, number_masked, number_vault_id, issuer, valid_from, valid_to, status, verification_tier, source, verified_at, ttl_expires_at, evidence_hash, file_id, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
    params,
  );
  return row.id;
}

export interface CredentialSummary {
  type: string;
  status: string;
  validTo: string | null;
  tier: string;
  verifiedAt: string | null;
  ttlExpiresAt: string | null;
  numberMasked: string | null;
  expiresInDays: number | null;
  health: 'OK' | 'EXPIRING' | 'EXPIRED' | 'MISSING' | 'UNVERIFIED';
}

export async function credentialsFor(sql: Sql, subjectType: string, subjectIds: string[]): Promise<Map<string, CredentialSummary[]>> {
  const out = new Map<string, CredentialSummary[]>();
  if (!subjectIds.length) return out;
  const rows = await sql.query<{ subject_id: string; type: string; status: string; valid_to: string | null; verification_tier: string; verified_at: Date | null; ttl_expires_at: Date | null; number_masked: string | null }>(
    `SELECT DISTINCT ON (subject_id, type) subject_id, type, status, valid_to, verification_tier, verified_at, ttl_expires_at, number_masked
       FROM trust.credentials WHERE subject_type = $1 AND subject_id = ANY($2) AND status <> 'REVOKED' ORDER BY subject_id, type, created_at DESC`,
    [subjectType, subjectIds],
  );
  const today = Date.now();
  for (const r of rows) {
    const days = r.valid_to ? Math.floor((new Date(`${r.valid_to}T23:59:59Z`).getTime() - today) / 86400_000) : null;
    const health: CredentialSummary['health'] = days !== null && days < 0 ? 'EXPIRED' : r.status !== 'VERIFIED' ? 'UNVERIFIED' : days !== null && days <= 30 ? 'EXPIRING' : 'OK';
    const list = out.get(r.subject_id) ?? [];
    list.push({ type: r.type, status: r.status, validTo: r.valid_to, tier: r.verification_tier, verifiedAt: r.verified_at?.toISOString() ?? null, ttlExpiresAt: r.ttl_expires_at?.toISOString() ?? null, numberMasked: r.number_masked, expiresInDays: days, health });
    out.set(r.subject_id, list);
  }
  return out;
}

function complianceHealth(creds: CredentialSummary[] | undefined, required: CredentialType[]) {
  const list = creds ?? [];
  const missing = required.filter((t) => !list.some((c) => c.type === t));
  const expired = list.filter((c) => c.health === 'EXPIRED').map((c) => c.type);
  const expiring = list.filter((c) => c.health === 'EXPIRING').map((c) => c.type);
  const unverified = list.filter((c) => c.health === 'UNVERIFIED').map((c) => c.type);
  const status = expired.length || missing.length ? 'BLOCKED' : unverified.length ? 'PENDING' : expiring.length ? 'EXPIRING' : 'OK';
  return { status, missing, expired, expiring, unverified };
}

// ---------------------------------------------------------------- vehicles
export async function listVehicles(sql: Sql, actor: Actor, q: { status?: string; q?: string; limit: number; offset: number }) {
  const rows = await sql.query(
    `SELECT v.*, p.lat, p.lon, p.recorded_at AS position_at, p.speed_kmh,
            (SELECT t.id FROM exec.trips t WHERE t.vehicle_id = v.id AND t.state IN ('AWARDED_PENDING_COMPLIANCE','COMPLIANCE_HOLD','DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK') LIMIT 1) AS active_trip_id
       FROM fleet.vehicles v LEFT JOIN exec.vehicle_positions p ON p.vehicle_id = v.id
      WHERE v.status <> 'REMOVED' AND ($1::text IS NULL OR v.status = $1) AND ($2::text IS NULL OR v.registration_no ILIKE '%' || $2 || '%')
      ORDER BY v.registration_no LIMIT $3 OFFSET $4`,
    [q.status ?? null, q.q ?? null, q.limit, q.offset],
  );
  const creds = await credentialsFor(sql, 'VEHICLE', rows.map((r) => r.id));
  return rows.map((v) => ({ ...v, credentials: creds.get(v.id) ?? [], compliance: complianceHealth(creds.get(v.id), VEHICLE_REQUIRED_CREDENTIALS), availability: v.active_trip_id ? 'ON_TRIP' : v.status === 'ACTIVE' ? 'AVAILABLE' : v.status }));
}

export async function createVehicle(sql: Sql, actor: Actor, b: { registrationNo: string; vehicleClass: string; bodyType?: string; make?: string; model?: string; year?: number; ownership?: string; homeBase?: string; gpsDeviceId?: string; documents?: Array<{ type: CredentialType; number?: string; validTo: string; issuer?: string }> }) {
  if (!isVehicleClass(b.vehicleClass)) throw badRequest('INVALID_VEHICLE_CLASS', 'Unknown vehicle class');
  const reg = normReg(b.registrationNo);
  if (!/^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{3,4}$/.test(reg) && !/^\d{2}BH\d{4}[A-Z]{1,2}$/.test(reg)) throw badRequest('INVALID_REGISTRATION', 'Registration number format is not valid (e.g. TN28AB1234)');
  const cls = vehicleClass(b.vehicleClass);
  const body = b.bodyType ?? cls.bodies[0];
  if (!cls.bodies.includes(body as never)) throw badRequest('INVALID_BODY_TYPE', `${cls.label} does not come with a ${body} body`);
  // Cross-tenant identity check (fraud control). RLS hides other carriers' fleets, so this goes through a
  // SECURITY DEFINER function that answers yes/no without exposing the other tenant's row.
  const clash = await sql.one<{ taken: boolean }>(`SELECT fleet.registration_active_elsewhere($1, $2) AS taken`, [reg, actor.orgId]);
  if (clash.taken) throw conflict('VEHICLE_ALREADY_REGISTERED', 'This registration is already active on another FleetMatch carrier. Contact support if you recently bought this vehicle.');
  const row = await sql.one<{ id: string }>(
    `INSERT INTO fleet.vehicles (org_id, registration_no, vehicle_class, body_type, make, model, year, capacity_kg, gvw_kg, ownership, home_base, gps_device_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [actor.orgId, reg, cls.code, body, b.make ?? null, b.model ?? null, b.year ?? null, cls.capacityKg, cls.gvwKg, b.ownership ?? 'OWNED', b.homeBase ?? null, b.gpsDeviceId ?? null],
  );
  for (const d of b.documents ?? []) {
    await upsertCredential(sql, actor.orgId, { subjectType: 'VEHICLE', subjectId: row.id, type: d.type, number: d.number, validTo: d.validTo, issuer: d.issuer });
  }
  await sql.query(`UPDATE core.orgs SET settings = jsonb_set(settings, '{ownedVehicles}', to_jsonb((SELECT count(*) FROM fleet.vehicles WHERE org_id = $1 AND status <> 'REMOVED' AND ownership = 'OWNED')::int)) WHERE id = $1`, [actor.orgId]);
  await audit(sql, actor, { action: 'vehicle.created', entityType: 'vehicle', entityId: row.id, data: { reg, class: cls.code } });
  return row.id;
}

// ---------------------------------------------------------------- drivers
export async function listDrivers(sql: Sql, actor: Actor, q: { q?: string; limit: number; offset: number }) {
  const rows = await sql.query(
    `SELECT d.id, d.name, d.phone_masked, d.dl_masked, d.dl_valid_to, d.dl_class, d.hazmat_endorsed, d.languages, d.experience_years, d.home_base, d.status,
            d.rating_avg, d.rating_count, d.safety_score, d.user_id IS NOT NULL AS has_app, d.device_id IS NOT NULL AS device_registered,
            (SELECT t.id FROM exec.trips t WHERE t.driver_id = d.id AND t.state IN ('AWARDED_PENDING_COMPLIANCE','COMPLIANCE_HOLD','DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK') LIMIT 1) AS active_trip_id
       FROM fleet.drivers d WHERE ($1::text IS NULL OR d.name ILIKE '%' || $1 || '%') ORDER BY d.name LIMIT $2 OFFSET $3`,
    [q.q ?? null, q.limit, q.offset],
  );
  const creds = await credentialsFor(sql, 'DRIVER', rows.map((r) => r.id));
  return rows.map((d) => ({ ...d, credentials: creds.get(d.id) ?? [], compliance: complianceHealth(creds.get(d.id), ['DRIVER_LICENSE']), availability: d.active_trip_id ? 'ON_TRIP' : d.status === 'ACTIVE' ? 'AVAILABLE' : d.status }));
}

export async function createDriver(sql: Sql, actor: Actor, b: { name: string; phone: string; dlNumber: string; dlValidTo: string; dob?: string; hazmatEndorsed?: boolean; languages?: string[]; experienceYears?: number; homeBase?: string; createLogin?: boolean }) {
  const phone = normalizePhone(b.phone);
  if (!/^\+91\d{10}$/.test(phone)) throw badRequest('INVALID_PHONE', 'Enter a 10-digit Indian mobile number');
  if (b.dlValidTo < new Date().toISOString().slice(0, 10)) throw unprocessable('CREDENTIAL_EXPIRED', 'Driving licence has already expired');
  const row = await sql.one<{ id: string }>(
    `INSERT INTO fleet.drivers (org_id, name, phone_hash, dl_valid_to, hazmat_endorsed, languages, experience_years, home_base) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [actor.orgId, b.name.trim(), phoneLookup(phone), b.dlValidTo, b.hazmatEndorsed ?? false, b.languages ?? ['en'], b.experienceYears ?? null, b.homeBase ?? null],
  );
  // Personal data lives in the vault under the driver's own subject id (DPDP erasure works per driver).
  const ph = await vaultPut(sql, row.id, 'PHONE', phone);
  const dl = await vaultPut(sql, row.id, 'DL_NUMBER', b.dlNumber.toUpperCase());
  if (b.dob) await vaultPut(sql, row.id, 'DOB', b.dob);
  await sql.query(`UPDATE fleet.drivers SET phone_vault_id = $2, phone_masked = $3, dl_vault_id = $4, dl_masked = $5 WHERE id = $1`, [row.id, ph.id, ph.masked, dl.id, dl.masked]);
  await upsertCredential(sql, actor.orgId, { subjectType: 'DRIVER', subjectId: row.id, type: 'DRIVER_LICENSE', validTo: b.dlValidTo, issuer: 'SARATHI' });
  await audit(sql, actor, { action: 'driver.created', entityType: 'driver', entityId: row.id, data: { name: b.name } });
  return { id: row.id, phone };
}

// Driver app login (phone OTP). Must run in a system transaction: users, memberships and the PII vault
// are platform-owned and not reachable from tenant-scoped SQL.
export async function provisionDriverLogin(sql: Sql, orgId: string, driverId: string, name: string, phone: string, locale = 'en') {
  const existing = await sql.maybe<{ id: string }>(`SELECT id FROM core.users WHERE phone_hash = $1`, [phoneLookup(phone)]);
  const userId = existing?.id ?? (await createUser(sql, { name, phone, locale }));
  await addMembership(sql, orgId, userId, 'DRIVER', driverId);
  await sql.query(`UPDATE fleet.drivers SET user_id = $2 WHERE id = $1`, [driverId, userId]);
  return userId;
}

// ---------------------------------------------------------------- driver hours-of-service (P9)
export async function drivingMinutesLast24h(sql: Sql, driverId: string): Promise<number> {
  const r = await sql.one<{ n: number }>(
    `SELECT count(*)::int AS n FROM exec.telemetry tl JOIN exec.trips t ON t.id = tl.trip_id
      WHERE t.driver_id = $1 AND tl.recorded_at > now() - interval '24 hours' AND tl.speed_kmh > 5`,
    [driverId],
  );
  // Telemetry cadence is ~5 minutes while moving.
  return r.n * 5;
}

export async function assertDriverRested(sql: Sql, driverId: string, pickupAt: Date) {
  const driven = await drivingMinutesLast24h(sql, driverId);
  const hoursUntilPickup = (pickupAt.getTime() - Date.now()) / 3_600_000;
  if (driven >= HOS_POLICY.maxDailyDrivingMin && hoursUntilPickup < HOS_POLICY.minDailyRestMin / 60) {
    throw unprocessable('HOS_REST_REQUIRED', `Driver has driven ${Math.round(driven / 60)} h in the last 24 h and needs ${HOS_POLICY.minDailyRestMin / 60} h rest before this pickup (driver safety policy)`, { drivenMinutes: driven });
  }
}

// ---------------------------------------------------------------- routes
export function registerFleet(app: App) {
  const tags = ['Fleet'];

  app.get('/api/v1/fleet/vehicles', { schema: { tags, querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), (sql) => listVehicles(sql, actor, { ...paging(req.query), status: req.query.status, q: req.query.q }));
  });

  app.post(
    '/api/v1/fleet/vehicles',
    {
      schema: {
        tags,
        body: T.Object({
          registrationNo: T.String({ minLength: 6, maxLength: 15 }),
          vehicleClass: T.String(),
          bodyType: T.Optional(T.String()),
          make: T.Optional(T.String({ maxLength: 40 })),
          model: T.Optional(T.String({ maxLength: 40 })),
          year: T.Optional(T.Integer({ minimum: 1990, maximum: 2030 })),
          ownership: T.Optional(T.Union([T.Literal('OWNED'), T.Literal('LEASED'), T.Literal('ATTACHED')])),
          homeBase: T.Optional(T.String({ maxLength: 8 })),
          gpsDeviceId: T.Optional(T.String({ maxLength: 60 })),
          documents: T.Optional(T.Array(T.Object({ type: T.String(), number: T.Optional(T.String()), validTo: T.String({ format: 'date' }), issuer: T.Optional(T.String()) }), { maxItems: 10 })),
        }),
      },
    },
    async (req, reply) => {
      const actor = auth(req);
      requireOrgType(actor, 'CARRIER', 'BROKER');
      requirePerm(actor, 'fleet:manage');
      const id = await S.db.tx(tenantOf(actor), (sql) => createVehicle(sql, actor, req.body as never));
      return reply.status(201).send({ id });
    },
  );

  app.patch(
    '/api/v1/fleet/vehicles/:id',
    { schema: { tags, params: IdParams, body: T.Object({ status: T.Optional(T.Union([T.Literal('ACTIVE'), T.Literal('MAINTENANCE'), T.Literal('INACTIVE'), T.Literal('REMOVED')])), homeBase: T.Optional(T.String()), gpsDeviceId: T.Optional(T.String()), odometerKm: T.Optional(T.Integer({ minimum: 0 })) }) } },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'fleet:manage');
      const b = req.body;
      return S.db.tx(tenantOf(actor), async (sql) => {
        const v = await sql.maybe(`SELECT id FROM fleet.vehicles WHERE id = $1`, [req.params.id]);
        if (!v) throw notFound('Vehicle');
        if (b.status && b.status !== 'ACTIVE') {
          const busy = await sql.maybe(`SELECT 1 FROM exec.capacity_leases WHERE resource_type = 'VEHICLE' AND resource_id = $1 AND status IN ('HOLD','COMMITTED') AND upper(during) > now()`, [req.params.id]);
          if (busy) throw conflict('VEHICLE_COMMITTED', 'Vehicle is committed to an upcoming or active trip; hand it off first');
        }
        await sql.query(`UPDATE fleet.vehicles SET status = coalesce($2, status), home_base = coalesce($3, home_base), gps_device_id = coalesce($4, gps_device_id), odometer_km = coalesce($5, odometer_km) WHERE id = $1`, [req.params.id, b.status ?? null, b.homeBase ?? null, b.gpsDeviceId ?? null, b.odometerKm ?? null]);
        await audit(sql, actor, { action: 'vehicle.updated', entityType: 'vehicle', entityId: req.params.id, data: b as Record<string, unknown> });
        return { ok: true };
      });
    },
  );

  app.get('/api/v1/fleet/drivers', { schema: { tags, querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), (sql) => listDrivers(sql, actor, { ...paging(req.query), q: req.query.q }));
  });

  app.post(
    '/api/v1/fleet/drivers',
    {
      schema: {
        tags,
        body: T.Object({
          name: T.String({ minLength: 2, maxLength: 80 }),
          phone: T.String({ minLength: 10, maxLength: 16 }),
          dlNumber: T.String({ minLength: 8, maxLength: 20 }),
          dlValidTo: T.String({ format: 'date' }),
          dob: T.Optional(T.String({ format: 'date' })),
          hazmatEndorsed: T.Optional(T.Boolean()),
          languages: T.Optional(T.Array(T.String({ maxLength: 5 }), { maxItems: 6 })),
          experienceYears: T.Optional(T.Integer({ minimum: 0, maximum: 60 })),
          homeBase: T.Optional(T.String({ maxLength: 8 })),
        }),
      },
    },
    async (req, reply) => {
      const actor = auth(req);
      requireOrgType(actor, 'CARRIER', 'BROKER');
      requirePerm(actor, 'fleet:manage');
      // System transaction: the driver's phone, DL and DOB go to the PII vault (tenant role has no vault access).
      const d = await S.db.system(async (sql) => {
        const created = await createDriver(sql, actor, req.body);
        await provisionDriverLogin(sql, actor.orgId, created.id, req.body.name, created.phone);
        return created;
      });
      return reply.status(201).send({ id: d.id });
    },
  );

  app.post(
    '/api/v1/fleet/credentials',
    {
      schema: {
        tags: ['TrustGraph'],
        body: T.Object({
          subjectType: T.Union([T.Literal('ORG'), T.Literal('VEHICLE'), T.Literal('DRIVER'), T.Literal('SERVICE_POINT')]),
          subjectId: T.String({ format: 'uuid' }),
          type: T.String(),
          number: T.Optional(T.String({ maxLength: 40 })),
          issuer: T.Optional(T.String({ maxLength: 80 })),
          validFrom: T.Optional(T.String({ format: 'date' })),
          validTo: T.Optional(T.String({ format: 'date' })),
          fileId: T.Optional(T.String({ format: 'uuid' })),
        }),
      },
    },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'fleet:manage', 'org:manage', 'market:manage');
      const b = req.body;
      // System transaction (document numbers go to the PII vault) with an explicit ownership check.
      const id = await S.db.system(async (sql) => {
        const table = b.subjectType === 'VEHICLE' ? 'fleet.vehicles' : b.subjectType === 'DRIVER' ? 'fleet.drivers' : b.subjectType === 'SERVICE_POINT' ? 'market.service_points' : null;
        if (table) {
          const owned = await sql.maybe(`SELECT 1 FROM ${table} WHERE id = $1 AND org_id = $2`, [b.subjectId, actor.orgId]);
          if (!owned) throw notFound('Subject');
        } else if (b.subjectId !== actor.orgId) throw notFound('Subject');
        const cid = await upsertCredential(sql, actor.orgId, b as CredentialInput);
        await audit(sql, actor, { action: 'credential.submitted', entityType: 'credential', entityId: cid, data: { type: b.type, subjectType: b.subjectType } });
        return cid;
      });
      return reply.status(201).send({ id, status: 'PENDING' });
    },
  );

  app.get('/api/v1/fleet/maintenance', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const records = await sql.query(`SELECT m.*, v.registration_no FROM fleet.maintenance_records m JOIN fleet.vehicles v ON v.id = m.vehicle_id ORDER BY performed_at DESC LIMIT 200`);
      const due = await sql.query(
        `SELECT id, registration_no, vehicle_class, odometer_km, next_service_due_km, next_service_due_at,
                CASE WHEN next_service_due_km IS NOT NULL AND odometer_km >= next_service_due_km THEN 'OVERDUE'
                     WHEN next_service_due_at IS NOT NULL AND next_service_due_at < current_date THEN 'OVERDUE'
                     WHEN next_service_due_km IS NOT NULL AND odometer_km >= next_service_due_km - 1500 THEN 'DUE_SOON'
                     WHEN next_service_due_at IS NOT NULL AND next_service_due_at < current_date + 14 THEN 'DUE_SOON' ELSE 'OK' END AS service_status
           FROM fleet.vehicles WHERE status <> 'REMOVED' ORDER BY next_service_due_at NULLS LAST`,
      );
      return { records, due };
    });
  });

  app.post(
    '/api/v1/fleet/maintenance',
    { schema: { tags, body: T.Object({ vehicleId: T.String({ format: 'uuid' }), kind: T.String(), odometerKm: T.Optional(T.Integer()), costMinor: T.Optional(T.Integer({ minimum: 0 })), vendor: T.Optional(T.String()), notes: T.Optional(T.String({ maxLength: 500 })), nextDueKm: T.Optional(T.Integer()), nextDueAt: T.Optional(T.String({ format: 'date' })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'fleet:manage');
      const b = req.body;
      await S.db.tx(tenantOf(actor), async (sql) => {
        await sql.query(`INSERT INTO fleet.maintenance_records (org_id, vehicle_id, kind, odometer_km, cost_minor, vendor, notes, next_due_km, next_due_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [
          actor.orgId, b.vehicleId, b.kind, b.odometerKm ?? null, b.costMinor ?? 0, b.vendor ?? null, b.notes ?? null, b.nextDueKm ?? null, b.nextDueAt ?? null,
        ]);
        await sql.query(`UPDATE fleet.vehicles SET odometer_km = greatest(odometer_km, coalesce($2, 0)), next_service_due_km = coalesce($3, next_service_due_km), next_service_due_at = coalesce($4::date, next_service_due_at) WHERE id = $1`, [b.vehicleId, b.odometerKm ?? null, b.nextDueKm ?? null, b.nextDueAt ?? null]);
      });
      return reply.status(201).send({ ok: true });
    },
  );

  // Fuel Intelligence: economy per vehicle vs class benchmark with anomaly flag.
  app.get('/api/v1/fleet/fuel', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const logs = await sql.query(`SELECT f.*, v.registration_no FROM fleet.fuel_logs f JOIN fleet.vehicles v ON v.id = f.vehicle_id ORDER BY filled_at DESC LIMIT 200`);
      const per = await sql.query<{ vehicle_id: string; registration_no: string; vehicle_class: string; litres: number; km: number; spend: number }>(
        `SELECT f.vehicle_id, v.registration_no, v.vehicle_class, sum(f.litres)::float AS litres, (max(f.odometer_km) - min(f.odometer_km))::int AS km, sum(f.amount_minor)::bigint AS spend
           FROM fleet.fuel_logs f JOIN fleet.vehicles v ON v.id = f.vehicle_id WHERE f.filled_at > now() - interval '60 days'
          GROUP BY f.vehicle_id, v.registration_no, v.vehicle_class HAVING count(*) >= 2`,
      );
      const economy = per.map((p) => {
        const kmpl = p.litres > 0 && p.km > 0 ? p.km / p.litres : null;
        const bench = vehicleClass(p.vehicle_class).mileageKmpl;
        return { vehicleId: p.vehicle_id, registrationNo: p.registration_no, kmpl: kmpl ? Math.round(kmpl * 100) / 100 : null, benchmarkKmpl: bench, spendMinor: Number(p.spend), km: p.km, anomaly: kmpl !== null && kmpl < bench * 0.75, costPerKmMinor: p.km > 0 ? Math.round(Number(p.spend) / p.km) : null };
      });
      return { logs, economy };
    });
  });

  app.post(
    '/api/v1/fleet/fuel',
    { schema: { tags, body: T.Object({ vehicleId: T.String({ format: 'uuid' }), litres: T.Number({ exclusiveMinimum: 0, maximum: 2000 }), amountMinor: T.Integer({ minimum: 0 }), odometerKm: T.Integer({ minimum: 0 }), station: T.Optional(T.String({ maxLength: 120 })), tripId: T.Optional(T.String({ format: 'uuid' })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'fleet:manage', 'trip:driver');
      const b = req.body;
      await S.db.tx(tenantOf(actor), async (sql) => {
        await sql.query(`INSERT INTO fleet.fuel_logs (org_id, vehicle_id, driver_id, trip_id, litres, amount_minor, odometer_km, station) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [actor.orgId, b.vehicleId, actor.driverId, b.tripId ?? null, b.litres, b.amountMinor, b.odometerKm, b.station ?? null]);
        await sql.query(`UPDATE fleet.vehicles SET odometer_km = greatest(odometer_km, $2) WHERE id = $1`, [b.vehicleId, b.odometerKm]);
      });
      return reply.status(201).send({ ok: true });
    },
  );
}
