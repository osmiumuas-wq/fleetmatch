// City no-entry register, honest ETA, dock calendars & appointments, tyre register.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { istDay } from '@fleetmatch/shared';
import { auth, IdParams } from '../lib/http.ts';
import { notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf, type Actor } from '../platform/actor.ts';
import { S } from '../platform/services.ts';
import { addTyre, bookSlot, cancelSlot, cityRules, createDock, dockDay, dockStats, saveCityRule, tripPlan, tripSlots, tyreAction, tyreBoard, tyreHistory } from '../modules/groundops.ts';

const Hhmm = T.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' });
const Stop = T.Union([T.Literal('PICKUP'), T.Literal('DROP')]);
const CityRule = T.Object({
  placeCode: T.String({ minLength: 3, maxLength: 3 }), city: T.String({ minLength: 2, maxLength: 60 }), minGvwKg: T.Integer({ minimum: 0, maximum: 60000 }),
  windows: T.Array(T.Object({ from: Hhmm, to: Hhmm }), { minItems: 1, maxItems: 6 }), days: T.Optional(T.Union([T.Array(T.Integer({ minimum: 0, maximum: 6 }), { maxItems: 7 }), T.Null()])),
  exempt: T.Optional(T.String({ maxLength: 300 })), scope: T.Optional(T.String({ maxLength: 300 })), status: T.Union([T.Literal('IN_FORCE'), T.Literal('INDICATIVE'), T.Literal('PROPOSED')]),
  source: T.Optional(T.String({ maxLength: 400 })), verifiedOn: T.Optional(T.String({ format: 'date' })),
});

async function visibleTrip(actor: Actor, tripId: string) {
  return S.db.system(async (sql) => {
    const t = await sql.maybe<{ shipper_org_id: string; carrier_org_id: string; driver_id: string | null }>(`SELECT shipper_org_id, carrier_org_id, driver_id FROM exec.trips WHERE id = $1`, [tripId]);
    const ok = t && (actor.isPlatform || t.shipper_org_id === actor.orgId || (t.carrier_org_id === actor.orgId && (actor.role !== 'DRIVER' || t.driver_id === actor.driverId)));
    if (!ok) throw notFound('Trip');
  });
}

export function registerGroundOpsRoutes(app: App) {
  // ---------------------------------------------------------------- city no-entry windows & honest ETA
  app.get('/api/v1/city-restrictions', { schema: { tags: ['Routing'] } }, async (req) => {
    auth(req);
    return S.db.system((sql) => cityRules(sql));
  });
  app.post('/api/v1/city-restrictions', { schema: { tags: ['Routing'], body: CityRule } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:compliance');
    return reply.status(201).send(await S.db.system((sql) => saveCityRule(sql, actor, null, req.body)));
  });
  app.put('/api/v1/city-restrictions/:id', { schema: { tags: ['Routing'], params: IdParams, body: CityRule } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:compliance');
    return S.db.system((sql) => saveCityRule(sql, actor, req.params.id, req.body));
  });
  app.get('/api/v1/trips/:id/plan', { schema: { tags: ['Routing'], params: IdParams, querystring: T.Object({ drivers: T.Optional(T.Union([T.Literal(1), T.Literal(2)])) }) } }, async (req) => {
    const actor = auth(req);
    await visibleTrip(actor, req.params.id);
    return S.db.system((sql) => tripPlan(sql, req.params.id, req.query.drivers ?? 1));
  });

  // ---------------------------------------------------------------- docks
  app.get('/api/v1/docks', { schema: { tags: ['Docks'], querystring: T.Object({ day: T.Optional(T.String({ format: 'date' })) }) } }, async (req) => {
    const actor = auth(req);
    const day = req.query.day ?? istDay(new Date());
    return S.db.tx(tenantOf(actor), async (sql) => {
      const docks = await sql.query<Record<string, any>>(`SELECT * FROM freight.docks WHERE org_id = $1 ORDER BY place_code, name`, [actor.orgId]);
      const out = [];
      for (const d of docks) out.push({ ...d, schedule: await dockDay(sql, d, day) });
      return { day, docks: out, stats: await dockStats(sql, actor.orgId) };
    });
  });
  app.post('/api/v1/docks', { schema: { tags: ['Docks'], body: T.Object({ placeCode: T.String({ minLength: 3, maxLength: 3 }), name: T.String({ minLength: 2, maxLength: 80 }), address: T.Optional(T.String({ maxLength: 200 })), openFrom: Hhmm, openTo: Hhmm, slotMin: T.Optional(T.Integer({ minimum: 15, maximum: 480 })), bays: T.Optional(T.Integer({ minimum: 1, maximum: 50 })), handles: T.Optional(T.Union([T.Literal('LOADING'), T.Literal('UNLOADING'), T.Literal('BOTH')])) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create', 'org:manage');
    return reply.status(201).send(await S.db.tx(tenantOf(actor), (sql) => createDock(sql, actor, req.body)));
  });
  app.patch('/api/v1/docks/:id', { schema: { tags: ['Docks'], params: IdParams, body: T.Object({ active: T.Optional(T.Boolean()), bays: T.Optional(T.Integer({ minimum: 1, maximum: 50 })), openFrom: T.Optional(Hhmm), openTo: T.Optional(Hhmm) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create', 'org:manage');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const r = await sql.maybe(`UPDATE freight.docks SET active = coalesce($2, active), bays = coalesce($3, bays), open_from = coalesce($4, open_from), open_to = coalesce($5, open_to) WHERE id = $1 AND org_id = $6 RETURNING id`, [req.params.id, req.body.active ?? null, req.body.bays ?? null, req.body.openFrom ?? null, req.body.openTo ?? null, actor.orgId]);
      if (!r) throw notFound('Dock');
      return { ok: true };
    });
  });
  // Slots run through a system transaction: the shipper's dock calendar is private, but the carrier on the trip may book it.
  app.get('/api/v1/trips/:id/dock-slots', { schema: { tags: ['Docks'], params: IdParams, querystring: T.Object({ stop: Stop }) } }, async (req) => {
    const actor = auth(req);
    return S.db.system((sql) => tripSlots(sql, actor, req.params.id, req.query.stop));
  });
  app.post('/api/v1/trips/:id/dock-slots', { schema: { tags: ['Docks'], params: IdParams, body: T.Object({ stop: Stop, slotStart: T.String({ format: 'date-time' }) }) } }, async (req, reply) => {
    const actor = auth(req);
    return reply.status(201).send(await S.db.system((sql) => bookSlot(sql, actor, req.params.id, req.body)));
  });
  app.delete('/api/v1/dock-appointments/:id', { schema: { tags: ['Docks'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.system((sql) => cancelSlot(sql, actor, req.params.id));
  });

  // ---------------------------------------------------------------- tyres
  app.get('/api/v1/fleet/tyres', { schema: { tags: ['Tyres'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), (sql) => tyreBoard(sql, actor.orgId));
  });
  app.post('/api/v1/fleet/tyres', { schema: { tags: ['Tyres'], body: T.Object({ serial: T.String({ minLength: 4, maxLength: 30, pattern: '^[A-Za-z0-9-/]+$' }), brand: T.String({ minLength: 2, maxLength: 40 }), model: T.Optional(T.String({ maxLength: 40 })), size: T.String({ minLength: 4, maxLength: 20 }), kind: T.Optional(T.Union([T.Literal('NEW'), T.Literal('RETREAD')])), costMinor: T.Integer({ minimum: 0, maximum: 20_000_000 }), vendor: T.Optional(T.String({ maxLength: 80 })), purchasedOn: T.Optional(T.String({ format: 'date' })), treadMm: T.Optional(T.Number({ minimum: 0, maximum: 30 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    return reply.status(201).send(await S.db.tx(tenantOf(actor), (sql) => addTyre(sql, actor, req.body)));
  });
  app.post('/api/v1/fleet/tyres/:id/action', { schema: { tags: ['Tyres'], params: IdParams, body: T.Object({ action: T.Union(['FIT', 'REMOVE', 'ROTATE', 'INSPECT', 'RETREAD_OUT', 'RETREAD_BACK', 'SCRAP'].map((a) => T.Literal(a))), vehicleId: T.Optional(T.String({ format: 'uuid' })), position: T.Optional(T.String({ pattern: '^A[1-9]-(L|R|LO|LI|RI|RO)$' })), odometerKm: T.Optional(T.Integer({ minimum: 0, maximum: 5_000_000 })), treadMm: T.Optional(T.Number({ minimum: 0, maximum: 30 })), pressurePsi: T.Optional(T.Integer({ minimum: 0, maximum: 200 })), costMinor: T.Optional(T.Integer({ minimum: 0, maximum: 20_000_000 })), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    return S.db.tx(tenantOf(actor), (sql) => tyreAction(sql, actor, req.params.id, req.body as Parameters<typeof tyreAction>[3]));
  });
  app.get('/api/v1/fleet/tyres/:id/history', { schema: { tags: ['Tyres'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), (sql) => tyreHistory(sql, actor.orgId, req.params.id));
  });
}
