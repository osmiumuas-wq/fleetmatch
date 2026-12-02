// Risk & Assurance Centre + Control Tower (platform operations), Intelligence APIs, TrustGraph and Customer Experience.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { ACTIVE_TRIP_STATES, ref } from '@fleetmatch/shared';
import { auth, IdParams, Paging, paging } from '../lib/http.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { faults } from '../adapters/ports.ts';
import { complianceOverview, credentialExpiryScan, reviewCredential } from '../modules/compliance.ts';
import { reviewSignal } from '../modules/risk.ts';
import { backhaulSuggestions, carbonReport, forecastDemand, laneRates, platformBi, recomputeRateIndex, simulateTwin, slaReport, supplyOutlook, twinSnapshot } from '../modules/intel.ts';
import { decideAppeal, fileAppeal, trustBreakdown } from '../modules/trust.ts';
import { computeQuote } from '../modules/pricing.ts';
import { resolveLocation } from '../modules/freight.ts';

const SLA_HOURS: Record<string, number> = { URGENT: 2, HIGH: 8, NORMAL: 24, LOW: 72 };

export function registerOpsRoutes(app: App) {
  // ---------------------------------------------------------------- Control Tower (S16)
  app.get('/api/v1/ops/tower', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:tower');
    return S.db.system(async (sql) => {
      const [byState, exceptions, positions, kpi, quarantine, holds, sos] = await Promise.all([
        sql.query(`SELECT state, count(*)::int AS n FROM exec.trips GROUP BY state`),
        sql.query(`SELECT e.id, e.trip_id, e.kind, e.severity, e.status, e.title, e.reason, e.penalty_exempt, e.opened_at, e.lat, e.lon, t.ref AS trip_ref, o.name AS carrier FROM exec.exceptions e JOIN exec.trips t ON t.id = e.trip_id JOIN core.orgs o ON o.id = t.carrier_org_id WHERE e.status <> 'RESOLVED' ORDER BY CASE e.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, e.opened_at LIMIT 100`),
        sql.query(`SELECT t.id, t.ref, t.state, t.last_lat AS lat, t.last_lon AS lon, t.last_ping_at, t.progress_pct, t.risk_level, t.eta_at, t.planned_delivery_at, t.load->'origin'->>'name' AS origin_name, t.load->'destination'->>'name' AS dest_name, t.load->>'registrationNo' AS registration_no, o.name AS carrier FROM exec.trips t JOIN core.orgs o ON o.id = t.carrier_org_id WHERE t.state = ANY($1) AND t.last_lat IS NOT NULL`, [ACTIVE_TRIP_STATES]),
        sql.one(
          `SELECT count(*) FILTER (WHERE state = ANY($1))::int AS active, count(*) FILTER (WHERE state = 'IN_TRANSIT')::int AS in_transit,
                  count(*) FILTER (WHERE state = ANY($1) AND eta_at > planned_delivery_at + interval '1 hour')::int AS at_risk,
                  count(*) FILTER (WHERE delivered_at > now() - interval '24 hours')::int AS delivered_24h,
                  count(*) FILTER (WHERE state = ANY($1) AND last_ping_at < now() - interval '2 hours' AND state = 'IN_TRANSIT')::int AS gps_gaps
             FROM exec.trips`,
          [ACTIVE_TRIP_STATES],
        ),
        sql.query(`SELECT e.id, e.trip_id, e.event_type, e.quarantine_reason, e.received_at, e.media_file_id, e.device_session_seq, e.seq, t.ref AS trip_ref FROM exec.evidence e JOIN exec.trips t ON t.id = e.trip_id WHERE e.ack_state = 'QUARANTINED_E1' AND NOT EXISTS (SELECT 1 FROM exec.evidence_resolutions r WHERE r.evidence_id = e.id) ORDER BY e.received_at LIMIT 100`),
        sql.query(`SELECT t.id, t.ref, t.state, t.clearance_status, t.ewb_status, t.planned_pickup_at, o.name AS carrier FROM exec.trips t JOIN core.orgs o ON o.id = t.carrier_org_id WHERE t.state IN ('COMPLIANCE_HOLD','AWARDED_PENDING_COMPLIANCE') OR (t.state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING') AND t.ewb_status NOT IN ('NOT_REQUIRED','ACTIVE')) ORDER BY t.planned_pickup_at LIMIT 50`),
        sql.query(`SELECT s.id, s.kind, s.status, s.lat, s.lon, s.created_at, d.name AS driver, o.name AS fleet FROM care.sos s JOIN fleet.drivers d ON d.id = s.driver_id JOIN core.orgs o ON o.id = s.org_id WHERE s.status <> 'RESOLVED' ORDER BY s.created_at DESC LIMIT 20`),
      ]);
      const pod = await sql.query(`SELECT t.id, t.ref, t.delivered_at, t.pod_grade FROM exec.trips t WHERE t.state IN ('DELIVERED_CLEAN','DELIVERED_EXCEPTION') AND coalesce(t.pod_grade, 'E0') NOT IN ('E4','E5') ORDER BY t.delivered_at LIMIT 50`);
      return { kpi, byState, exceptions, positions, quarantine, holds, sos, podAging: pod };
    });
  });

  app.post('/api/v1/ops/sos/:id/acknowledge', { schema: { tags: ['Ops'], params: IdParams, body: T.Object({ resolve: T.Optional(T.Boolean()) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:tower', 'trip:dispatch');
    await S.db.system((sql) => sql.query(`UPDATE care.sos SET status = $2, acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, $3), resolved_at = CASE WHEN $2 = 'RESOLVED' THEN now() END WHERE id = $1 AND (org_id = $4 OR $5)`, [req.params.id, req.body.resolve ? 'RESOLVED' : 'ACKNOWLEDGED', actor.userId, actor.orgId, actor.isPlatform]));
    return { ok: true };
  });

  // ---------------------------------------------------------------- compliance desk
  app.get('/api/v1/ops/compliance', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:compliance');
    return S.db.system((sql) => complianceOverview(sql));
  });
  app.post('/api/v1/ops/credentials/:id/review', { schema: { tags: ['Ops'], params: IdParams, body: T.Object({ approve: T.Boolean(), note: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:compliance');
    await S.db.system((sql) => reviewCredential(sql, actor, req.params.id, req.body.approve, req.body.note));
    return { ok: true };
  });
  app.post('/api/v1/ops/compliance/scan', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:compliance');
    return credentialExpiryScan();
  });

  // ---------------------------------------------------------------- risk centre
  app.get('/api/v1/ops/risk', { schema: { tags: ['Ops'], querystring: T.Object({ status: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:risk');
    return S.db.system(async (sql) => ({
      signals: await sql.query(`SELECT s.*, o.name AS org_name, t.ref AS trip_ref FROM risk.signals s LEFT JOIN core.orgs o ON o.id = s.org_id LEFT JOIN exec.trips t ON t.id = s.trip_id WHERE ($1::text IS NULL OR s.status = $1) ORDER BY s.created_at DESC LIMIT 200`, [req.query.status ?? null]),
      byRule: await sql.query(`SELECT rule, severity, count(*)::int AS n, count(*) FILTER (WHERE status = 'OPEN')::int AS open FROM risk.signals GROUP BY rule, severity ORDER BY n DESC`),
      cases: await sql.query(`SELECT c.*, o.name AS org_name FROM risk.cases c LEFT JOIN core.orgs o ON o.id = c.org_id ORDER BY c.created_at DESC LIMIT 100`),
      appeals: await sql.query(`SELECT a.*, o.name AS org_name, e.kind, e.delta, e.reason AS event_reason FROM trust.appeals a JOIN core.orgs o ON o.id = a.org_id LEFT JOIN trust.trust_events e ON e.id = a.event_id ORDER BY a.created_at DESC LIMIT 100`),
      riskiest: await sql.query(`SELECT o.id, o.name, o.type, o.trust_score, count(s.id)::int AS open_signals, max(s.score)::int AS max_score FROM core.orgs o JOIN risk.signals s ON s.org_id = o.id AND s.status = 'OPEN' GROUP BY o.id ORDER BY max_score DESC, open_signals DESC LIMIT 15`),
    }));
  });
  app.post('/api/v1/ops/risk/signals/:id/review', { schema: { tags: ['Ops'], params: IdParams, body: T.Object({ confirm: T.Boolean(), note: T.String({ minLength: 3, maxLength: 500 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:risk');
    await S.db.system((sql) => reviewSignal(sql, actor, req.params.id, req.body.confirm, req.body.note));
    return { ok: true };
  });
  app.post('/api/v1/ops/appeals/:id/decide', { schema: { tags: ['Ops'], params: IdParams, body: T.Object({ accept: T.Boolean(), resolution: T.String({ minLength: 3, maxLength: 500 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:risk');
    await S.db.system((sql) => decideAppeal(sql, actor, req.params.id, req.body.accept, req.body.resolution));
    return { ok: true };
  });

  // ---------------------------------------------------------------- platform administration
  app.get('/api/v1/ops/orgs', { schema: { tags: ['Ops'], querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:compliance', 'ops:risk');
    const { limit, offset } = paging(req.query);
    return S.db.system((sql) =>
      sql.query(
        `SELECT o.id, o.type, o.name, o.city, o.status, o.kyc_status, o.trust_score, o.rating_avg, o.rating_count, o.created_at, o.settings,
                (SELECT count(*)::int FROM core.memberships m WHERE m.org_id = o.id) AS members,
                (SELECT count(*)::int FROM fleet.vehicles v WHERE v.org_id = o.id AND v.status <> 'REMOVED') AS vehicles,
                (SELECT count(*)::int FROM risk.signals s WHERE s.org_id = o.id AND s.status = 'OPEN') AS open_signals
           FROM core.orgs o WHERE ($1::text IS NULL OR o.name ILIKE '%' || $1 || '%') AND ($2::text IS NULL OR o.type = $2) ORDER BY o.created_at DESC LIMIT $3 OFFSET $4`,
        [req.query.q ?? null, req.query.status ?? null, limit, offset],
      ),
    );
  });
  app.post('/api/v1/ops/orgs/:id/status', { schema: { tags: ['Ops'], params: IdParams, body: T.Object({ status: T.Optional(T.Union([T.Literal('ACTIVE'), T.Literal('SUSPENDED')])), kycStatus: T.Optional(T.Union([T.Literal('VERIFIED'), T.Literal('REJECTED'), T.Literal('PENDING')])), paKycVerified: T.Optional(T.Boolean()), reason: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:compliance');
    if (req.params.id === S.platformOrgId) throw badRequest('PLATFORM_ORG', 'The platform organisation cannot be modified here');
    await S.db.system(async (sql) => {
      await sql.query(
        `UPDATE core.orgs SET status = coalesce($2, status), kyc_status = coalesce($3, kyc_status),
                settings = CASE WHEN $3 = 'VERIFIED' THEN settings || '{"panVerified": true}' ELSE settings END || CASE WHEN $4::boolean IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('paKycVerified', $4::boolean) END WHERE id = $1`,
        [req.params.id, req.body.status ?? null, req.body.kycStatus ?? null, req.body.paKycVerified ?? null],
      );
      await audit(sql, actor, { action: 'org.status_changed', entityType: 'org', entityId: req.params.id, orgId: req.params.id, data: req.body as Record<string, unknown> });
      await notifyOrg(sql, req.params.id, { template: 'org.status', title: 'Account status updated', body: req.body.reason, severity: req.body.status === 'SUSPENDED' ? 'CRITICAL' : 'INFO' });
    });
    return { ok: true };
  });
  app.get('/api/v1/ops/flags', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    return S.db.query(`SELECT key, enabled, config, config_hash, description, updated_at FROM core.feature_flags ORDER BY key`);
  });
  app.post('/api/v1/ops/flags/:key', { schema: { tags: ['Ops'], params: T.Object({ key: T.String({ maxLength: 60 }) }), body: T.Object({ enabled: T.Boolean() }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    await S.db.system(async (sql) => {
      const r = await sql.maybe(`UPDATE core.feature_flags SET enabled = $2, updated_at = now(), updated_by = $3 WHERE key = $1 RETURNING key`, [req.params.key, req.body.enabled, actor.userId]);
      if (!r) throw notFound('Flag');
      await audit(sql, actor, { action: 'flag.toggled', entityType: 'feature_flag', entityId: req.params.key, data: { enabled: req.body.enabled } });
    });
    return { ok: true };
  });

  // Business-continuity drills: inject provider faults (disabled in production).
  app.get('/api/v1/ops/continuity', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:tower');
    const providers = await Promise.all([S.adapters.payments.health(), S.adapters.maps.health(), S.adapters.gsp.health(), S.adapters.messaging.health(), S.adapters.storage.health(), S.adapters.fastag.health(), S.adapters.customs.health(), S.adapters.containers.health(), S.adapters.enforcement.health()]);
    const checks = await S.db.query(`SELECT check_name, provider, outcome, count(*)::int AS n, round(avg(latency_ms))::int AS avg_ms FROM compliance.check_log WHERE created_at > now() - interval '24 hours' GROUP BY 1, 2, 3 ORDER BY 1`);
    return {
      providers,
      faults: [...faults],
      availableFaults: S.cfg.isProd ? [] : ['ULIP_504', 'GSP_503', 'EWB_5002', 'PA_PAYOUT_FAIL', 'MAPS_DOWN', 'FASTAG_DOWN', 'ICEGATE_DOWN', 'LDB_DOWN', 'PARIVAHAN_DOWN'],
      checks,
      degradedModes: [
        { when: 'ULIP / VAHAN / SARATHI unavailable', fallback: 'Dispatcher records a provisional E2 gate clearance with a document photo; 24 h SLA, auto-escalates to compliance hold' },
        { when: 'NIC e-way bill GSP unavailable', fallback: 'Red Legal Hold stays on; gate-out is never bypassed (P3); dispatcher retries Part-B from the workbench' },
        { when: 'Payment rail payout failure', fallback: 'Payout moves to ON_HOLD with the bank reason and retries; escrow stays reconciled' },
        { when: 'Maps provider down', fallback: 'Great-circle × road-factor routing with conservative ETAs' },
        { when: 'Driver has no signal', fallback: 'Offline outbox + signed hash chain; offline delivery code for the consignee' },
        { when: 'FASTag issuer unavailable', fallback: 'Toll debits queue at the issuer and post when it returns; recharges are retried; dispatch is not blocked' },
        { when: 'ICEGATE / LDB unavailable', fallback: 'Customs and container status keep the last known state with its age; CHA enters milestones manually with a document photo' },
        { when: 'Parivahan e-challan unavailable', fallback: 'Challan sync skips the run and shows the last sync time; pending fines are not cleared' },
      ],
    };
  });
  app.post('/api/v1/ops/continuity/faults', { schema: { tags: ['Ops'], body: T.Object({ fault: T.String({ maxLength: 30 }), enabled: T.Boolean() }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    if (S.cfg.isProd) throw badRequest('DISABLED_IN_PRODUCTION', 'Fault injection is disabled in production');
    if (req.body.enabled) faults.add(req.body.fault);
    else faults.delete(req.body.fault);
    await S.db.system((sql) => audit(sql, actor, { action: 'continuity.fault', data: req.body as Record<string, unknown> }));
    return { faults: [...faults] };
  });

  app.get('/api/v1/ops/audit', { schema: { tags: ['Ops'], querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    const { limit, offset } = paging(req.query);
    return S.db.system(async (sql) => ({
      entries: await sql.query(`SELECT a.seq, a.at, a.action, a.entity_type, a.entity_id, a.summary, a.actor_type, a.data, a.hash, a.prev_hash, o.name AS org_name FROM core.audit_log a LEFT JOIN core.orgs o ON o.id = a.actor_org_id WHERE ($1::text IS NULL OR a.action ILIKE '%' || $1 || '%') ORDER BY a.seq DESC LIMIT $2 OFFSET $3`, [req.query.q ?? null, limit, offset]),
      verification: (await sql.query(`SELECT * FROM core.verify_audit_chain()`))[0],
    }));
  });

  // ---------------------------------------------------------------- Intelligence Network
  app.get('/api/v1/intel/rates', { schema: { tags: ['Intelligence'], querystring: T.Object({ vehicleClass: T.Optional(T.String()), lane: T.Optional(T.String()) }) } }, async (req) => {
    auth(req);
    return S.db.system((sql) => laneRates(sql, req.query));
  });
  app.post('/api/v1/intel/rates/estimate', { schema: { tags: ['Intelligence'], body: T.Object({ originCode: T.String(), destCode: T.String(), vehicleClass: T.String(), weightKg: T.Optional(T.Integer()) }) } }, async (req) => {
    const actor = auth(req);
    const o = resolveLocation({ placeCode: req.body.originCode });
    const d = resolveLocation({ placeCode: req.body.destCode });
    const q = await S.db.system((sql) => computeQuote(sql, { origin: o, dest: d, vehicleClass: req.body.vehicleClass, weightKg: req.body.weightKg ?? 1000, cargoType: 'GENERAL', hazmat: false, pickupAt: new Date(Date.now() + 36 * 3_600_000), settlementTrack: 'PA_ESCROW', cargoValueMinor: 0, insuranceOpted: false }));
    // Market view: carriers see payout-side benchmark; shippers see all-in price; never both.
    const carrierView = actor.orgType === 'CARRIER' || actor.orgType === 'BROKER';
    return { distanceKm: q.distanceKm, transitMin: q.transitMin, source: q.benchmark.source, samples: q.benchmark.samples, lowMinor: carrierView ? q.benchmark.lowMinor : q.benchmark.lowMinor + q.internal.platformFeeMinor, medianMinor: carrierView ? q.benchmark.medianMinor : q.shipper.priceMinor, highMinor: carrierView ? q.benchmark.highMinor : q.benchmark.highMinor + q.internal.platformFeeMinor, perspective: carrierView ? 'CARRIER_PAYOUT' : 'SHIPPER_PRICE', carbon: q.carbon };
  });
  app.get('/api/v1/intel/forecast', { schema: { tags: ['Intelligence'] } }, async (req) => {
    auth(req);
    return S.db.system(async (sql) => ({ demand: await sql.query(`SELECT key AS lane, day, value, lower, upper, model FROM intel.forecasts WHERE kind = 'DEMAND' AND day >= current_date ORDER BY key, day`), supply: await supplyOutlook(sql) }));
  });
  app.get('/api/v1/intel/backhaul', { schema: { tags: ['Intelligence'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'tender:view');
    return S.db.system((sql) => backhaulSuggestions(sql, actor.orgId));
  });
  app.get('/api/v1/intel/carbon', { schema: { tags: ['Intelligence'] } }, async (req) => {
    const actor = auth(req);
    return S.db.system((sql) => carbonReport(sql, actor.isPlatform ? null : actor.orgId));
  });
  app.get('/api/v1/intel/sla', { schema: { tags: ['Intelligence'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'analytics:view', 'trip:view');
    return S.db.system((sql) => slaReport(sql, actor.isPlatform ? null : actor.orgId));
  });
  app.get('/api/v1/intel/bi', { schema: { tags: ['Intelligence'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance', 'ops:admin');
    return S.db.system((sql) => platformBi(sql));
  });
  app.post('/api/v1/intel/recompute', { schema: { tags: ['Intelligence'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin');
    return { rateIndexRows: await recomputeRateIndex(), forecastRows: await forecastDemand() };
  });
  app.post(
    '/api/v1/intel/twin',
    { schema: { tags: ['Intelligence'], summary: 'Digital Twin: simulate the network under a scenario (seeded, reproducible)', body: T.Object({ name: T.Optional(T.String({ maxLength: 80 })), days: T.Integer({ minimum: 1, maximum: 60 }), demandMultiplier: T.Number({ minimum: 0.1, maximum: 5 }), fleetMultiplier: T.Number({ minimum: 0.1, maximum: 5 }), priceChangePct: T.Number({ minimum: -40, maximum: 40 }), backhaulMatching: T.Boolean(), registryOutagePct: T.Number({ minimum: 0, maximum: 100 }), seed: T.Optional(T.Integer({ minimum: 1, maximum: 2147483647 })), compareBaseline: T.Optional(T.Boolean()) }) } },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'ops:admin', 'ops:finance', 'analytics:view');
      const snapshot = await S.db.system((sql) => twinSnapshot(sql));
      const params = { ...req.body, seed: req.body.seed ?? 42 };
      const scenario = simulateTwin(snapshot, params);
      const baseline = req.body.compareBaseline === false ? null : simulateTwin(snapshot, { ...params, demandMultiplier: 1, fleetMultiplier: 1, priceChangePct: 0, backhaulMatching: false, registryOutagePct: 0 });
      await S.db.system((sql) => sql.query(`INSERT INTO intel.simulations (name, params, seed, model_version, snapshot, result, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [req.body.name ?? 'Scenario', JSON.stringify(params), params.seed, scenario.modelVersion, JSON.stringify(snapshot), JSON.stringify({ scenario: scenario.kpis, baseline: baseline?.kpis ?? null }), actor.userId]));
      return { snapshot, scenario, baseline };
    },
  );
  app.get('/api/v1/intel/twin/history', { schema: { tags: ['Intelligence'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:finance', 'analytics:view');
    return S.db.query(`SELECT id, name, params, seed, model_version, result, created_at FROM intel.simulations ORDER BY created_at DESC LIMIT 20`);
  });

  // ---------------------------------------------------------------- TrustGraph (own org)
  app.get('/api/v1/trust', { schema: { tags: ['TrustGraph'] } }, async (req) => {
    const actor = auth(req);
    return S.db.system(async (sql) => ({
      ...(await trustBreakdown(sql, actor.orgId)),
      events: await sql.query(`SELECT id, kind, delta, reason, status, created_at FROM trust.trust_events WHERE org_id = $1 ORDER BY created_at DESC LIMIT 100`, [actor.orgId]),
      appeals: await sql.query(`SELECT id, subject, reason, status, resolution, created_at, resolved_at FROM trust.appeals WHERE org_id = $1 ORDER BY created_at DESC`, [actor.orgId]),
      ratings: await sql.query(`SELECT stars, tags, comment, created_at FROM trust.ratings WHERE ratee_org_id = $1 AND ratee_type = 'ORG' ORDER BY created_at DESC LIMIT 50`, [actor.orgId]),
    }));
  });
  app.post('/api/v1/trust/events/:id/appeal', { schema: { tags: ['TrustGraph'], params: IdParams, body: T.Object({ reason: T.String({ minLength: 10, maxLength: 1000 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    const r = await S.db.system((sql) => fileAppeal(sql, actor, req.params.id, req.body.reason));
    return reply.status(201).send(r);
  });

  // ---------------------------------------------------------------- Customer Experience (support desk)
  app.get('/api/v1/support/tickets', { schema: { tags: ['Support'], querystring: Paging } }, async (req) => {
    const actor = auth(req);
    const { limit, offset } = paging(req.query);
    if (actor.isPlatform) {
      requirePerm(actor, 'ops:support');
      return S.db.system((sql) => sql.query(`SELECT t.*, o.name AS org_name, (t.sla_due_at < now() AND t.status NOT IN ('RESOLVED','CLOSED')) AS sla_breached FROM support.tickets t JOIN core.orgs o ON o.id = t.org_id WHERE ($1::text IS NULL OR t.status = $1) ORDER BY CASE t.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END, t.sla_due_at LIMIT $2 OFFSET $3`, [req.query.status ?? null, limit, offset]));
    }
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT * FROM support.tickets ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [limit, offset]));
  });
  app.post(
    '/api/v1/support/tickets',
    { schema: { tags: ['Support'], body: T.Object({ category: T.Union([T.Literal('TRIP'), T.Literal('PAYMENT'), T.Literal('ACCOUNT'), T.Literal('MARKETPLACE'), T.Literal('TECHNICAL'), T.Literal('SAFETY'), T.Literal('COMPLIANCE'), T.Literal('OTHER')]), subject: T.String({ minLength: 5, maxLength: 160 }), body: T.String({ minLength: 5, maxLength: 4000 }), priority: T.Optional(T.Union([T.Literal('LOW'), T.Literal('NORMAL'), T.Literal('HIGH'), T.Literal('URGENT')])), tripId: T.Optional(T.String({ format: 'uuid' })), orderId: T.Optional(T.String({ format: 'uuid' })), language: T.Optional(T.String({ maxLength: 5 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      const b = req.body;
      const priority = b.category === 'SAFETY' ? 'URGENT' : b.priority ?? 'NORMAL';
      const r = await S.db.tx(tenantOf(actor), async (sql) => {
        const t = await sql.one<{ id: string; ref: string }>(
          `INSERT INTO support.tickets (ref, org_id, user_id, category, priority, subject, trip_id, order_id, language, channel, sla_due_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(hours => $11)) RETURNING id, ref`,
          [ref('TKT'), actor.orgId, actor.userId, b.category, priority, b.subject, b.tripId ?? null, b.orderId ?? null, b.language ?? actor.locale, actor.role === 'DRIVER' ? 'DRIVER_APP' : 'WEB', SLA_HOURS[priority]],
        );
        await sql.query(`INSERT INTO support.messages (ticket_id, org_id, author_user_id, author_side, body) VALUES ($1, $2, $3, 'CUSTOMER', $4)`, [t.id, actor.orgId, actor.userId, b.body]);
        return t;
      });
      await S.db.system((sql) => notifyOrg(sql, S.platformOrgId, { template: 'ticket.new', title: `${priority} ticket ${r.ref}`, body: `${actor.orgName}: ${b.subject}`, severity: priority === 'URGENT' ? 'CRITICAL' : 'INFO', link: '/ops/support' }, ['ADMIN', 'SUPPORT', 'OPS']));
      return reply.status(201).send(r);
    },
  );
  app.get('/api/v1/support/tickets/:id', { schema: { tags: ['Support'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    const run = actor.isPlatform ? S.db.system.bind(S.db) : (fn: (sql: import('../db/client.ts').Sql) => Promise<unknown>) => S.db.tx(tenantOf(actor), fn);
    return run(async (sql) => {
      const t = await sql.maybe(`SELECT * FROM support.tickets WHERE id = $1`, [req.params.id]);
      if (!t) throw notFound('Ticket');
      const messages = await sql.query(`SELECT id, author_side, body, internal, created_at FROM support.messages WHERE ticket_id = $1 ${actor.isPlatform ? '' : 'AND NOT internal'} ORDER BY created_at`, [req.params.id]);
      return { ...t, messages };
    });
  });
  app.post('/api/v1/support/tickets/:id/messages', { schema: { tags: ['Support'], params: IdParams, body: T.Object({ body: T.String({ minLength: 1, maxLength: 4000 }), internal: T.Optional(T.Boolean()), status: T.Optional(T.Union([T.Literal('OPEN'), T.Literal('PENDING_CUSTOMER'), T.Literal('PENDING_INTERNAL'), T.Literal('RESOLVED'), T.Literal('CLOSED')])) }) } }, async (req, reply) => {
    const actor = auth(req);
    await S.db.system(async (sql) => {
      const t = await sql.maybe<{ org_id: string; ref: string }>(`SELECT org_id, ref FROM support.tickets WHERE id = $1`, [req.params.id]);
      if (!t || (!actor.isPlatform && t.org_id !== actor.orgId)) throw notFound('Ticket');
      await sql.query(`INSERT INTO support.messages (ticket_id, org_id, author_user_id, author_side, body, internal) VALUES ($1, $2, $3, $4, $5, $6)`, [req.params.id, t.org_id, actor.userId, actor.isPlatform ? 'AGENT' : 'CUSTOMER', req.body.body, actor.isPlatform && !!req.body.internal]);
      const status = req.body.status ?? (actor.isPlatform ? 'PENDING_CUSTOMER' : 'OPEN');
      await sql.query(`UPDATE support.tickets SET status = $2, updated_at = now(), resolved_at = CASE WHEN $2 IN ('RESOLVED','CLOSED') THEN now() END, assignee_user_id = CASE WHEN $3 THEN coalesce(assignee_user_id, $4) ELSE assignee_user_id END WHERE id = $1`, [req.params.id, status, actor.isPlatform, actor.userId]);
      if (actor.isPlatform && !req.body.internal) await notifyOrg(sql, t.org_id, { template: 'ticket.reply', title: `Support replied on ${t.ref}`, body: req.body.body.slice(0, 160), severity: 'INFO', link: `/support/${req.params.id}` });
    });
    return reply.status(201).send({ ok: true });
  });
  app.post('/api/v1/support/tickets/:id/csat', { schema: { tags: ['Support'], params: IdParams, body: T.Object({ score: T.Integer({ minimum: 1, maximum: 5 }) }) } }, async (req) => {
    const actor = auth(req);
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`UPDATE support.tickets SET csat = $2 WHERE id = $1`, [req.params.id, req.body.score]));
    return { ok: true };
  });
}
