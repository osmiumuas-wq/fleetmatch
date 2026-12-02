// Driver super-app API (DriverCare Network, Division 12): offline sync, evidence chain upload, SOS,
// income/expense manager, family connect, jobs and community road reports.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { ACTIVE_TRIP_STATES, distanceToSegmentKm, haversineKm, HALT_REASONS } from '@fleetmatch/shared';
import { auth, IdParams } from '../lib/http.ts';
import { badRequest, forbidden, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf, type Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { emit } from '../platform/events.ts';
import { notify, notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { vaultPut } from '../platform/vault.ts';
import { randomToken } from '../lib/crypto.ts';
import { ingestEvidence, podSessionSecret, raiseException, tokenDigest, type TripRow } from '../modules/exec.ts';
import { applyMilestone } from '../modules/pod.ts';

function requireDriver(actor: Actor): string {
  requirePerm(actor, 'trip:driver');
  if (!actor.driverId) throw forbidden('This login is not linked to a driver profile');
  return actor.driverId;
}

export function registerDriverRoutes(app: App) {
  const tags = ['Driver app'];

  // Delta sync for the offline cache; includes the per-trip secret used to sign the offline POD code.
  app.get('/api/v1/driver/assignments', { schema: { tags, querystring: T.Object({ since: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    const trips = await S.db.tx(tenantOf(actor), (sql) =>
      sql.query<TripRow & { updated_at: Date }>(
        `SELECT * FROM exec.trips WHERE driver_id = $1 AND (state = ANY($2) OR updated_at > now() - interval '24 hours') AND ($3::timestamptz IS NULL OR updated_at > $3::timestamptz) ORDER BY planned_pickup_at`,
        [driverId, ACTIVE_TRIP_STATES, req.query.since ?? null],
      ),
    );
    const enriched = await S.db.system(async (sql) => {
      const out = [];
      for (const t of trips) {
        const last = await sql.query<{ device_session_seq: number; seq: number; entry_hash: string; ack_state: string; event_type: string; quarantine_reason: string | null; id: string }>(
          `SELECT id, device_session_seq, seq, entry_hash, ack_state, event_type, quarantine_reason FROM exec.evidence WHERE trip_id = $1 AND device_session_seq = $2 ORDER BY seq`,
          [t.id, t.device_session_seq],
        );
        const consignee = await sql.one<{ consignee: { name?: string } }>(`SELECT consignee FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
        out.push({
          id: t.id, ref: t.ref, state: t.state, executionMode: t.execution_mode, fencingToken: t.fencing_token, deviceSessionSeq: t.device_session_seq,
          load: t.load, origin: { lat: t.origin_lat, lon: t.origin_lon }, destination: { lat: t.dest_lat, lon: t.dest_lon }, distanceKm: t.distance_km,
          plannedPickupAt: t.planned_pickup_at, plannedDeliveryAt: t.planned_delivery_at, etaAt: t.eta_at, clearanceStatus: t.clearance_status, ewbStatus: t.ewb_status,
          consigneeName: consignee.consignee?.name ?? null, updatedAt: t.updated_at,
          podSessionSecret: podSessionSecret(t.id, t.fencing_token),
          serverChain: { lastSeq: last.at(-1)?.seq ?? 0, lastHash: last.at(-1)?.entry_hash ?? null, quarantined: last.filter((e) => e.ack_state === 'QUARANTINED_E1').map((e) => ({ id: e.id, seq: e.seq, eventType: e.event_type, reason: e.quarantine_reason })) },
          commercial: { access: 'REDACTED_ROLE_SCOPE' },
        });
      }
      return out;
    });
    return { serverTime: new Date().toISOString(), trips: enriched };
  });

  // Registers the device's public key (Ed25519 preferred, ES256 fallback); private key never leaves the phone.
  app.post('/api/v1/driver/device', { schema: { tags, body: T.Object({ publicKeySpki: T.String({ minLength: 40, maxLength: 400 }), alg: T.Union([T.Literal('Ed25519'), T.Literal('ES256')]), label: T.Optional(T.String({ maxLength: 60 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    const id = await S.db.tx(tenantOf(actor), async (sql) => {
      await sql.query(`UPDATE fleet.devices SET revoked_at = now() WHERE driver_id = $1 AND revoked_at IS NULL`, [driverId]);
      const d = await sql.one<{ id: string }>(`INSERT INTO fleet.devices (org_id, driver_id, pubkey, alg, label) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [actor.orgId, driverId, req.body.publicKeySpki, req.body.alg, req.body.label ?? null]);
      await sql.query(`UPDATE fleet.drivers SET device_pubkey = $2, device_alg = $3, device_id = $4 WHERE id = $1`, [driverId, req.body.publicKeySpki, req.body.alg, d.id]);
      await audit(sql, actor, { action: 'device.registered', entityType: 'device', entityId: d.id, data: { alg: req.body.alg } });
      return d.id;
    });
    return reply.status(201).send({ deviceId: id });
  });

  // Signed, hash-chained evidence batch from the offline outbox. Every entry gets a receipt so the device can
  // release ACCEPTED rows and keep QUARANTINED_E1 rows locked for a re-shoot.
  app.post(
    '/api/v1/driver/evidence/batch',
    {
      schema: {
        tags,
        body: T.Object({
          tripId: T.String({ format: 'uuid' }),
          entries: T.Array(
            T.Object({
              deviceSessionSeq: T.Integer({ minimum: 1 }), seq: T.Integer({ minimum: 1 }), fencingToken: T.Integer({ minimum: 1 }), eventType: T.String({ maxLength: 40 }), payloadSchemaVersion: T.Integer({ minimum: 1 }),
              createdUtc: T.String({ maxLength: 40 }), mediaSha256: T.Union([T.String({ pattern: '^[0-9a-f]{64}$' }), T.Null()]), payload: T.Record(T.String(), T.Unknown()), prevHash: T.String({ pattern: '^[0-9a-f]{64}$' }),
              entryHash: T.String({ pattern: '^[0-9a-f]{64}$' }), signature: T.String({ maxLength: 200 }), lat: T.Optional(T.Union([T.Number(), T.Null()])), lon: T.Optional(T.Union([T.Number(), T.Null()])),
            }),
            { minItems: 1, maxItems: 100 },
          ),
        }),
      },
    },
    async (req) => {
      const actor = auth(req);
      const driverId = requireDriver(actor);
      return S.db.system(async (sql) => {
        const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [req.body.tripId]);
        if (!t || t.driver_id !== driverId) throw notFound('Trip');
        const dev = await sql.one<{ device_id: string | null; device_pubkey: string | null; device_alg: string | null }>(`SELECT device_id, device_pubkey, device_alg FROM fleet.drivers WHERE id = $1`, [driverId]);
        const receipts = await ingestEvidence(sql, t, { id: dev.device_id, pubkey: dev.device_pubkey, alg: dev.device_alg }, req.body.entries as never);
        // Accepted entries drive the trip (the chain, not the UI button, is the source of truth).
        for (const r of receipts) {
          if (r.ackState !== 'ACCEPTED') continue;
          const e = req.body.entries.find((x) => x.seq === r.seq && x.deviceSessionSeq === r.deviceSessionSeq)!;
          try {
            await applyMilestone(sql, t.id, e.eventType, e.payload, { actorType: 'DRIVER', actor, lat: e.lat ?? null, lon: e.lon ?? null });
          } catch (err) {
            // A blocked transition (e.g. Red Legal Hold) must not reject the evidence itself.
            (r as { transitionError?: string }).transitionError = (err as Error).message;
          }
        }
        const fresh = await sql.one<{ state: string; clearance_status: string; ewb_status: string }>(`SELECT state, clearance_status, ewb_status FROM exec.trips WHERE id = $1`, [t.id]);
        return { receipts, trip: fresh, partial: receipts.some((r) => r.ackState !== 'ACCEPTED') ? 'PARTIAL_MIXED' : 'ALL_ACCEPTED' };
      });
    },
  );

  // Home screen: active trip, today's money, alerts, help nearby, road reports along the route.
  app.get('/api/v1/driver/home', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    return S.db.system(async (sql) => {
      const driver = await sql.one(`SELECT id, name, rating_avg, rating_count, safety_score, languages, device_id IS NOT NULL AS device_registered FROM fleet.drivers WHERE id = $1`, [driverId]);
      const trip = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE driver_id = $1 AND state = ANY($2) ORDER BY planned_pickup_at LIMIT 1`, [driverId, ACTIVE_TRIP_STATES]);
      const pos = trip?.last_lat != null ? { lat: trip.last_lat, lon: trip.last_lon! } : trip ? { lat: trip.origin_lat, lon: trip.origin_lon } : null;
      const earnings = await sql.one<{ month: number; today: number }>(
        `SELECT coalesce(sum(amount_minor) FILTER (WHERE at > date_trunc('month', now())), 0)::bigint AS month, coalesce(sum(amount_minor) FILTER (WHERE at > date_trunc('day', now())), 0)::bigint AS today FROM care.earnings WHERE driver_id = $1 AND kind <> 'ADVANCE'`,
        [driverId],
      );
      const spend = await sql.one<{ month: number }>(`SELECT coalesce(sum(amount_minor), 0)::bigint AS month FROM care.expenses WHERE driver_id = $1 AND spent_at > date_trunc('month', now())`, [driverId]);
      const reports = pos ? await sql.query<{ id: string; kind: string; lat: number; lon: number; note: string | null; upvotes: number; created_at: Date }>(`SELECT id, kind, lat, lon, note, upvotes, created_at FROM exec.road_reports WHERE expires_at > now() ORDER BY created_at DESC LIMIT 200`) : [];
      const relevant = trip && pos ? reports.filter((r) => distanceToSegmentKm(r, pos, { lat: trip.dest_lat, lon: trip.dest_lon }) < 15).slice(0, 8) : reports.slice(0, 5);
      const help = pos
        ? await sql.query(`SELECT id, category, name, lat, lon, rating_avg, verified, open_24x7, price_from_minor FROM market.service_points WHERE status = 'ACTIVE' AND category IN ('FOOD','PARKING','REST_STAY','ROADSIDE','FUEL','HEALTHCARE','HYGIENE') AND abs(lat - $1) < 1.5 AND abs(lon - $2) < 1.5 LIMIT 400`, [pos.lat, pos.lon])
        : [];
      const nearby = pos ? help.map((h) => ({ ...h, km: Math.round(haversineKm(pos, h as { lat: number; lon: number }) * 10) / 10 })).sort((a, b) => a.km - b.km).slice(0, 8) : [];
      const quarantine = trip ? await sql.query(`SELECT id, seq, event_type, quarantine_reason FROM exec.evidence e WHERE trip_id = $1 AND ack_state = 'QUARANTINED_E1' AND NOT EXISTS (SELECT 1 FROM exec.evidence_resolutions r WHERE r.evidence_id = e.id)`, [trip.id]) : [];
      return {
        driver,
        activeTrip: trip ? { id: trip.id, ref: trip.ref, state: trip.state, load: trip.load, etaAt: trip.eta_at, progressPct: trip.progress_pct, clearanceStatus: trip.clearance_status, ewbStatus: trip.ewb_status, redLegalHold: trip.load.ewbRequired && trip.ewb_status !== 'ACTIVE' && ['AT_PICKUP_LOADING', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP'].includes(trip.state), quarantine } : null,
        money: { earnedThisMonthMinor: Number(earnings.month), earnedTodayMinor: Number(earnings.today), spentThisMonthMinor: Number(spend.month) },
        roadReports: relevant,
        nearby,
        haltReasons: HALT_REASONS,
      };
    });
  });

  // ---------------------------------------------------------------- income & expense manager (not a stored-value wallet)
  app.get('/api/v1/driver/wallet', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    return S.db.tx(tenantOf(actor), async (sql) => ({
      earnings: await sql.query(`SELECT id, trip_id, kind, amount_minor, note, at FROM care.earnings WHERE driver_id = $1 ORDER BY at DESC LIMIT 100`, [driverId]),
      expenses: await sql.query(`SELECT id, trip_id, category, amount_minor, note, status, spent_at, receipt_file_id FROM care.expenses WHERE driver_id = $1 ORDER BY spent_at DESC LIMIT 100`, [driverId]),
      summary: await sql.one(
        `SELECT (SELECT coalesce(sum(amount_minor), 0)::bigint FROM care.earnings WHERE driver_id = $1 AND kind <> 'ADVANCE' AND at > date_trunc('month', now())) AS earned_month,
                (SELECT coalesce(sum(amount_minor), 0)::bigint FROM care.earnings WHERE driver_id = $1 AND kind = 'ADVANCE' AND at > date_trunc('month', now())) AS advances_month,
                (SELECT coalesce(sum(amount_minor), 0)::bigint FROM care.expenses WHERE driver_id = $1 AND spent_at > date_trunc('month', now())) AS spent_month,
                (SELECT coalesce(sum(amount_minor), 0)::bigint FROM care.expenses WHERE driver_id = $1 AND status IN ('SUBMITTED','APPROVED')) AS reimbursable`,
        [driverId],
      ),
    }));
  });

  app.post('/api/v1/driver/expenses', { schema: { tags, body: T.Object({ category: T.String(), amountMinor: T.Integer({ minimum: 100, maximum: 20_000_000 }), note: T.Optional(T.String({ maxLength: 200 })), tripId: T.Optional(T.String({ format: 'uuid' })), receiptFileId: T.Optional(T.String({ format: 'uuid' })), spentAt: T.Optional(T.String()) }) } }, async (req, reply) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    const b = req.body;
    const row = await S.db.tx(tenantOf(actor), (sql) => sql.one(`INSERT INTO care.expenses (org_id, driver_id, trip_id, category, amount_minor, note, receipt_file_id, spent_at) VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($8::timestamptz, now())) RETURNING id`, [actor.orgId, driverId, b.tripId ?? null, b.category, b.amountMinor, b.note ?? null, b.receiptFileId ?? null, b.spentAt ?? null]));
    return reply.status(201).send(row);
  });

  // Fleet side: approve/reject driver expense claims.
  app.get('/api/v1/fleet/expenses', { schema: { tags: ['Fleet'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT e.*, d.name AS driver_name FROM care.expenses e JOIN fleet.drivers d ON d.id = e.driver_id ORDER BY e.spent_at DESC LIMIT 200`));
  });
  app.post('/api/v1/fleet/expenses/:id/review', { schema: { tags: ['Fleet'], params: IdParams, body: T.Object({ approve: T.Boolean() }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    await S.db.tx(tenantOf(actor), async (sql) => {
      const e = await sql.maybe<{ driver_id: string; amount_minor: number; trip_id: string | null; category: string }>(`UPDATE care.expenses SET status = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1 AND status = 'SUBMITTED' RETURNING driver_id, amount_minor, trip_id, category`, [req.params.id, req.body.approve ? 'APPROVED' : 'REJECTED', actor.userId]);
      if (e && req.body.approve) await sql.query(`INSERT INTO care.earnings (org_id, driver_id, trip_id, kind, amount_minor, note) VALUES ($1, $2, $3, 'REIMBURSEMENT', $4, $5)`, [actor.orgId, e.driver_id, e.trip_id, e.amount_minor, `${e.category} reimbursement`]);
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- SOS (driver safety, P9)
  app.post('/api/v1/driver/sos', { schema: { tags, body: T.Object({ kind: T.Union([T.Literal('ACCIDENT'), T.Literal('MEDICAL'), T.Literal('THEFT'), T.Literal('BREAKDOWN'), T.Literal('HARASSMENT'), T.Literal('FIRE'), T.Literal('OTHER')]), lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    const b = req.body;
    const r = await S.db.system(async (sql) => {
      const trip = await sql.maybe<{ id: string; ref: string }>(`SELECT id, ref FROM exec.trips WHERE driver_id = $1 AND state = ANY($2) ORDER BY planned_pickup_at LIMIT 1`, [driverId, ACTIVE_TRIP_STATES]);
      const sos = await sql.one<{ id: string }>(`INSERT INTO care.sos (org_id, driver_id, trip_id, kind, lat, lon, note) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [actor.orgId, driverId, trip?.id ?? null, b.kind, b.lat ?? null, b.lon ?? null, b.note ?? null]);
      const notified: string[] = ['fleet', 'platform'];
      if (trip) await raiseException(sql, trip.id, { kind: 'SOS', severity: 'CRITICAL', title: `SOS: ${b.kind.toLowerCase()} — ${actor.name}`, lat: b.lat, lon: b.lon, detail: { sosId: sos.id, note: b.note ?? null } });
      await notifyOrg(sql, actor.orgId, { template: 'sos', title: `SOS from ${actor.name}`, body: `${b.kind}${trip ? ` on ${trip.ref}` : ''}${b.lat ? ` at ${b.lat.toFixed(4)}, ${b.lon?.toFixed(4)}` : ''}. Call the driver now.`, severity: 'CRITICAL', link: trip ? `/trips/${trip.id}` : '/fleet' });
      await notifyOrg(sql, S.platformOrgId, { template: 'sos', title: `SOS: ${b.kind} · ${actor.orgName}`, body: `${actor.name}${trip ? ` · ${trip.ref}` : ''}`, severity: 'CRITICAL', link: '/ops/tower' });
      const family = await sql.query<{ name: string; phone_vault_id: string | null; phone_masked: string | null }>(`SELECT name, phone_vault_id, phone_masked FROM care.family_links WHERE driver_id = $1 AND active AND notify_sos`, [driverId]);
      for (const f of family) {
        await notify(sql, { orgId: actor.orgId, template: 'sos.family', title: 'FleetMatch safety alert', body: `${actor.name} raised an SOS (${b.kind.toLowerCase()}). Their fleet and FleetMatch support are responding.`, channels: ['SMS'], recipientVaultId: f.phone_vault_id, recipientMasked: f.phone_masked });
        notified.push(`family:${f.name}`);
      }
      await sql.query(`UPDATE care.sos SET notified = $2 WHERE id = $1`, [sos.id, JSON.stringify(notified)]);
      if (trip) await emit(sql, { type: 'trip.sos', aggregateType: 'trip', aggregateId: trip.id, orgIds: [actor.orgId], payload: { tripId: trip.id, sosId: sos.id, kind: b.kind } });
      return { id: sos.id, notified };
    });
    return reply.status(201).send(r);
  });

  // ---------------------------------------------------------------- Driver Family Connect (consent-gated)
  app.get('/api/v1/driver/family', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT id, name, relation, phone_masked, share_live_trip, notify_sos, active, created_at FROM care.family_links WHERE driver_id = $1 ORDER BY created_at`, [driverId]));
  });
  app.post('/api/v1/driver/family', { schema: { tags, body: T.Object({ name: T.String({ minLength: 2, maxLength: 60 }), relation: T.Optional(T.String({ maxLength: 30 })), phone: T.String({ minLength: 10, maxLength: 16 }), shareLiveTrip: T.Boolean(), notifySos: T.Boolean() }) } }, async (req, reply) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    const token = randomToken(18);
    const r = await S.db.system(async (sql) => {
      const ref = await vaultPut(sql, driverId, 'PHONE', req.body.phone);
      const consent = await sql.one<{ id: string }>(`INSERT INTO trust.consents (org_id, subject_id, purpose, granted, notice_version, method) VALUES ($1, $2, 'FAMILY_CONNECT', true, 'fc-v1', 'APP') RETURNING id`, [actor.orgId, driverId]);
      const row = await sql.one<{ id: string }>(
        `INSERT INTO care.family_links (org_id, driver_id, name, relation, phone_masked, phone_vault_id, share_live_trip, notify_sos, consent_id, token_hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [actor.orgId, driverId, req.body.name, req.body.relation ?? null, ref.masked, ref.id, req.body.shareLiveTrip, req.body.notifySos, consent.id, tokenDigest(token)],
      );
      await notify(sql, { orgId: actor.orgId, template: 'family.invite', title: `${actor.name} added you on FleetMatch`, body: `See their trip status here: ${S.cfg.apiBaseUrl}/c/f/${token}`, channels: ['SMS'], recipientVaultId: ref.id, recipientMasked: ref.masked });
      return row;
    });
    return reply.status(201).send({ id: r.id, shareUrl: `${S.cfg.apiBaseUrl}/c/f/${token}` });
  });
  app.delete('/api/v1/driver/family/:id', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    await S.db.tx(tenantOf(actor), async (sql) => {
      await sql.query(`UPDATE care.family_links SET active = false WHERE id = $1 AND driver_id = $2`, [req.params.id, driverId]);
      await sql.query(`INSERT INTO trust.consents (org_id, subject_id, purpose, granted, notice_version, method) VALUES ($1, $2, 'FAMILY_CONNECT', false, 'fc-v1', 'APP')`, [actor.orgId, driverId]);
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- jobs & community
  app.get('/api/v1/jobs', { schema: { tags: ['DriverCare'] } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT j.*, o.name AS org_name, o.trust_score, o.rating_avg FROM care.jobs j JOIN core.orgs o ON o.id = j.org_id WHERE j.status = 'OPEN' ORDER BY j.created_at DESC LIMIT 100`));
  });
  app.post('/api/v1/jobs', { schema: { tags: ['DriverCare'], body: T.Object({ title: T.String({ minLength: 4, maxLength: 120 }), vehicleClass: T.Optional(T.String()), placeCode: T.Optional(T.String()), salaryMinMinor: T.Optional(T.Integer()), salaryMaxMinor: T.Optional(T.Integer()), description: T.Optional(T.String({ maxLength: 1000 })), requirements: T.Optional(T.Array(T.String({ maxLength: 60 }), { maxItems: 10 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    const b = req.body;
    const r = await S.db.tx(tenantOf(actor), (sql) => sql.one(`INSERT INTO care.jobs (org_id, title, vehicle_class, place_code, salary_min_minor, salary_max_minor, description, requirements) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, [actor.orgId, b.title, b.vehicleClass ?? null, b.placeCode ?? null, b.salaryMinMinor ?? null, b.salaryMaxMinor ?? null, b.description ?? null, b.requirements ?? []]));
    return reply.status(201).send(r);
  });
  app.post('/api/v1/jobs/:id/apply', { schema: { tags: ['DriverCare'], params: IdParams, body: T.Object({ message: T.Optional(T.String({ maxLength: 500 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    await S.db.system(async (sql) => {
      const job = await sql.maybe<{ org_id: string; title: string }>(`SELECT org_id, title FROM care.jobs WHERE id = $1 AND status = 'OPEN'`, [req.params.id]);
      if (!job) throw notFound('Job');
      await sql.query(`INSERT INTO care.job_applications (job_id, job_org_id, applicant_org_id, applicant_user_id, driver_id, message) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (job_id, driver_id) DO NOTHING`, [req.params.id, job.org_id, actor.orgId, actor.userId, driverId, req.body.message ?? null]);
      await notifyOrg(sql, job.org_id, { template: 'job.application', title: `New application: ${job.title}`, body: `${actor.name} applied`, severity: 'INFO', link: '/fleet/jobs' }, ['OWNER', 'ADMIN']);
    });
    return reply.status(201).send({ ok: true });
  });

  app.get('/api/v1/road-reports', { schema: { tags: ['DriverCare'], querystring: T.Object({ lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), radiusKm: T.Optional(T.Number({ maximum: 500 })) }) } }, async (req) => {
    auth(req);
    const rows = await S.db.query<{ id: string; kind: string; lat: number; lon: number; note: string | null; upvotes: number; downvotes: number; created_at: Date; expires_at: Date }>(`SELECT id, kind, lat, lon, note, upvotes, downvotes, created_at, expires_at FROM exec.road_reports WHERE expires_at > now() ORDER BY created_at DESC LIMIT 300`);
    const { lat, lon, radiusKm } = req.query;
    return lat !== undefined && lon !== undefined ? rows.filter((r) => haversineKm({ lat, lon }, r) <= (radiusKm ?? 100)) : rows;
  });
  app.post('/api/v1/road-reports', { schema: { tags: ['DriverCare'], body: T.Object({ kind: T.String(), lat: T.Number(), lon: T.Number(), note: T.Optional(T.String({ maxLength: 200 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const hours: Record<string, number> = { POLICE_CHECK: 3, TRAFFIC: 2, ACCIDENT: 4, ROAD_CLOSURE: 24, FLOOD: 24, NO_ENTRY: 12, UNSAFE_AREA: 72, FUEL_SHORTAGE: 12, GOOD_PARKING: 720, OTHER: 6 };
    if (!hours[req.body.kind]) throw badRequest('INVALID_KIND', 'Unknown report type');
    const r = await S.db.system((sql) => sql.one(`INSERT INTO exec.road_reports (org_id, reporter_user_id, kind, lat, lon, note, expires_at) VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(hours => $7)) RETURNING id`, [actor.orgId, actor.userId, req.body.kind, req.body.lat, req.body.lon, req.body.note ?? null, hours[req.body.kind]]));
    return reply.status(201).send(r);
  });
  app.post('/api/v1/road-reports/:id/vote', { schema: { tags: ['DriverCare'], params: IdParams, body: T.Object({ up: T.Boolean() }) } }, async (req) => {
    auth(req);
    await S.db.query(`UPDATE exec.road_reports SET upvotes = upvotes + $2, downvotes = downvotes + $3, expires_at = CASE WHEN $3 = 1 AND downvotes + 1 >= 3 THEN now() ELSE expires_at END WHERE id = $1`, [req.params.id, req.body.up ? 1 : 0, req.body.up ? 0 : 1]);
    return { ok: true };
  });

  // Milestone shortcut for drivers whose app could not sign (lost key) — recorded at E2 by the server.
  app.post('/api/v1/driver/trips/:id/halt', { schema: { tags, params: IdParams, body: T.Object({ reason: T.Union(HALT_REASONS.map((h) => T.Literal(h))), lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), note: T.Optional(T.String({ maxLength: 200 })) }) } }, async (req) => {
    const actor = auth(req);
    const driverId = requireDriver(actor);
    await S.db.system(async (sql) => {
      const t = await sql.maybe<{ driver_id: string }>(`SELECT driver_id FROM exec.trips WHERE id = $1`, [req.params.id]);
      if (!t || t.driver_id !== driverId) throw notFound('Trip');
      await applyMilestone(sql, req.params.id, 'HALT_REASON', { reason: req.body.reason, note: req.body.note ?? null }, { actorType: 'DRIVER', actor, lat: req.body.lat ?? null, lon: req.body.lon ?? null });
    });
    return { ok: true };
  });
}
