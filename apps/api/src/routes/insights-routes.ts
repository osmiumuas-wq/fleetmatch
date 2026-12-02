// Truck economics, detention, fuel, checkpoints and driver fatigue.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { CHECKPOINT_KINDS, CHECKPOINT_OUTCOMES, GST_INTERCEPTION_GUIDE, FATIGUE_RULES } from '@fleetmatch/shared';
import { auth, IdParams } from '../lib/http.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { S } from '../platform/services.ts';
import { checkpointHotspots, decideDetention, driverFatigue, endCheckpoint, facilityScores, fleetFatigue, fuelAnomalies, fuelPrices, refuelForTrip, saveProfile, startCheckpoint, truckEconomics } from '../modules/insights.ts';

const Uuid = T.String({ format: 'uuid' });
const Profile = T.Object({
  emiMinorMonth: T.Integer({ minimum: 0 }), insuranceMinorYear: T.Integer({ minimum: 0 }), permitTaxMinorYear: T.Integer({ minimum: 0 }), driverSalaryMinorMonth: T.Integer({ minimum: 0 }),
  maintenancePerKmMinor: T.Integer({ minimum: 0, maximum: 5000 }), tyrePerKmMinor: T.Integer({ minimum: 0, maximum: 5000 }), mileageKmpl: T.Number({ exclusiveMinimum: 0, maximum: 30 }), dieselPerLitreMinor: T.Integer({ minimum: 5000, maximum: 20000 }), targetKmMonth: T.Integer({ minimum: 500, maximum: 30000 }),
});

export function registerInsightsRoutes(app: App) {
  // ---------------------------------------------------------------- truck P&L
  app.get('/api/v1/economics', { schema: { tags: ['Economics'], querystring: T.Object({ days: T.Optional(T.Integer({ minimum: 7, maximum: 180 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view', 'finance:view');
    return S.db.system((sql) => truckEconomics(sql, actor.orgId, req.query.days ?? 30));
  });
  app.put('/api/v1/fleet/vehicles/:id/costs', { schema: { tags: ['Economics'], params: IdParams, body: Profile } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    await S.db.tx(tenantOf(actor), (sql) => saveProfile(sql, actor, req.params.id, req.body));
    return { ok: true };
  });

  // ---------------------------------------------------------------- fuel
  app.get('/api/v1/fuel/prices', { schema: { tags: ['Fuel'] } }, async (req) => {
    auth(req);
    return S.db.system((sql) => fuelPrices(sql));
  });
  app.put('/api/v1/fuel/prices', { schema: { tags: ['Fuel'], body: T.Object({ state: T.String({ pattern: '^[A-Z]{2}$' }), perLitreMinor: T.Integer({ minimum: 5000, maximum: 20000 }), asOf: T.String({ format: 'date' }), source: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:finance');
    await S.db.system(async (sql) => {
      await sql.query(`INSERT INTO intel.fuel_prices (state, per_litre_minor, as_of, source) VALUES ($1, $2, $3, $4) ON CONFLICT (state) DO UPDATE SET per_litre_minor = EXCLUDED.per_litre_minor, as_of = EXCLUDED.as_of, source = EXCLUDED.source, updated_at = now()`, [req.body.state, req.body.perLitreMinor, req.body.asOf, req.body.source ?? null]);
      await audit(sql, actor, { action: 'fuel.price', entityType: 'fuel_price', entityId: req.body.state, data: req.body as Record<string, unknown> });
    });
    return { ok: true };
  });
  app.get('/api/v1/fuel/anomalies', { schema: { tags: ['Fuel'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.system((sql) => fuelAnomalies(sql, actor.orgId));
  });
  app.get('/api/v1/trips/:id/refuel', { schema: { tags: ['Fuel'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.system(async (sql) => {
      const t = await sql.maybe<Record<string, any>>(`SELECT * FROM exec.trips WHERE id = $1`, [req.params.id]);
      if (!t || (!actor.isPlatform && t.carrier_org_id !== actor.orgId)) throw notFound('Trip');
      if (actor.role === 'DRIVER' && t.driver_id !== actor.driverId) throw notFound('Trip');
      return refuelForTrip(sql, t);
    });
  });

  // ---------------------------------------------------------------- detention
  app.get('/api/v1/detention', { schema: { tags: ['Detention'], querystring: T.Object({ status: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => ({
      claims: await sql.query(`SELECT d.*, t.ref AS trip_ref, s.name AS shipper, c.name AS carrier FROM freight.detention_claims d JOIN exec.trips t ON t.id = d.trip_id JOIN core.orgs s ON s.id = d.shipper_org_id JOIN core.orgs c ON c.id = d.carrier_org_id WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.created_at DESC LIMIT 300`, [req.query.status ?? null]),
      stats: await sql.one(`SELECT count(*) FILTER (WHERE status = 'PROPOSED')::int AS open, coalesce(sum(amount_minor) FILTER (WHERE status = 'PROPOSED'), 0)::bigint AS open_minor, coalesce(sum(amount_minor) FILTER (WHERE status = 'ACCEPTED'), 0)::bigint AS accepted_minor, round(avg(dwell_min))::int AS avg_dwell_min, count(*)::int AS stops FROM freight.detention_claims`),
    }));
  });
  app.post('/api/v1/detention/:id', { schema: { tags: ['Detention'], params: IdParams, body: T.Object({ action: T.Union([T.Literal('ACCEPT'), T.Literal('DISPUTE'), T.Literal('WAIVE')]), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    // System transaction: accepting posts amendments on both commercial legs (each party's own leg is invisible to the other).
    return S.db.system(async (sql) => {
      const own = await sql.maybe<{ shipper_org_id: string; carrier_org_id: string }>(`SELECT shipper_org_id, carrier_org_id FROM freight.detention_claims WHERE id = $1`, [req.params.id]);
      if (!own || (!actor.isPlatform && own.shipper_org_id !== actor.orgId && own.carrier_org_id !== actor.orgId)) throw notFound('Detention claim');
      if (!actor.isPlatform) requirePerm(actor, 'finance:manage', 'shipment:create', 'trip:dispatch');
      return decideDetention(sql, actor, req.params.id, req.body);
    });
  });
  app.get('/api/v1/trips/:id/detention', { schema: { tags: ['Detention'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT * FROM freight.detention_claims WHERE trip_id = $1 ORDER BY stop DESC`, [req.params.id]));
  });
  app.get('/api/v1/facilities/scores', { schema: { tags: ['Detention'], querystring: T.Object({ shipperOrgId: T.Optional(Uuid) }) } }, async (req) => {
    auth(req);
    // Aggregated, factual wait times are shared network-wide on purpose: they let carriers price waiting and push facilities to improve.
    return S.db.system((sql) => facilityScores(sql, { shipperOrgId: req.query.shipperOrgId ?? null }));
  });

  // ---------------------------------------------------------------- checkpoints
  app.get('/api/v1/checkpoints', { schema: { tags: ['Checkpoints'] } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => ({
      stops: await sql.query(`SELECT c.*, t.ref AS trip_ref, d.name AS driver_name FROM exec.checkpoint_stops c LEFT JOIN exec.trips t ON t.id = c.trip_id LEFT JOIN fleet.drivers d ON d.id = c.driver_id WHERE ($1::uuid IS NULL OR c.driver_id = $1) ORDER BY c.started_at DESC LIMIT 200`, [actor.role === 'DRIVER' ? actor.driverId : null]),
      stats: await sql.one(`SELECT count(*)::int AS stops, round(coalesce(sum(extract(epoch FROM (coalesce(ended_at, now()) - started_at)) / 3600), 0)::numeric, 1)::float AS hours_lost, coalesce(sum(amount_minor) FILTER (WHERE outcome = 'FINE_WITH_RECEIPT'), 0)::bigint AS fines_minor, count(*) FILTER (WHERE outcome = 'UNOFFICIAL_DEMAND')::int AS unofficial, count(*) FILTER (WHERE kind = 'GST_MOBILE_SQUAD')::int AS gst FROM exec.checkpoint_stops WHERE started_at > now() - interval '90 days'`),
    }));
  });
  app.post('/api/v1/checkpoints', { schema: { tags: ['Checkpoints'], body: T.Object({ kind: T.Union(CHECKPOINT_KINDS.map((k) => T.Literal(k))), lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const r = await S.db.system((sql) => startCheckpoint(sql, actor, req.body));
    return reply.status(201).send(r);
  });
  app.post('/api/v1/checkpoints/:id/end', { schema: { tags: ['Checkpoints'], params: IdParams, body: T.Object({ outcome: T.Union(CHECKPOINT_OUTCOMES.map((k) => T.Literal(k))), docsChecked: T.Optional(T.Boolean()), amountMinor: T.Optional(T.Integer({ minimum: 0, maximum: 50_000_000 })), receiptRef: T.Optional(T.String({ maxLength: 60 })), movRefs: T.Optional(T.Record(T.String({ pattern: '^MOV-(0[1-9]|1[01])$' }), T.String({ maxLength: 40 }))), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.system((sql) => endCheckpoint(sql, actor, req.params.id, req.body));
  });
  app.get('/api/v1/checkpoints/hotspots', { schema: { tags: ['Checkpoints'] } }, async (req) => {
    auth(req);
    return S.db.system((sql) => checkpointHotspots(sql));
  });
  app.get('/api/v1/checkpoints/gst-guide', { schema: { tags: ['Checkpoints'] } }, async (req) => {
    auth(req);
    return { steps: GST_INTERCEPTION_GUIDE };
  });

  // ---------------------------------------------------------------- driver fatigue
  app.get('/api/v1/driver/fatigue', { schema: { tags: ['Safety'] } }, async (req) => {
    const actor = auth(req);
    if (!actor.driverId) throw forbidden('This login is not linked to a driver profile');
    return S.db.system(async (sql) => ({ ...(await driverFatigue(sql, actor.driverId!)), rules: FATIGUE_RULES }));
  });
  app.get('/api/v1/fleet/fatigue', { schema: { tags: ['Safety'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view', 'trip:dispatch');
    return S.db.system((sql) => fleetFatigue(sql, actor.orgId));
  });
}
