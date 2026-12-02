// Driver food along the route, hygiene reviews, fleet health (service plans, inspections, job cards) and scorecards.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { CUISINES, DIETS, HEALTH_PREFS, INSPECTION_ITEMS } from '@fleetmatch/shared';
import { auth, IdParams } from '../lib/http.ts';
import { requirePerm, tenantOf } from '../platform/actor.ts';
import { S } from '../platform/services.ts';
import { assertDriverRole, driverInspectionStatus, editPlan, fleetHealth, foodProfile, mealPlan, openJob, planDone, reviewHygiene, saveFoodProfile, scorecards, submitInspection, updateJob } from '../modules/care.ts';

const lit = <A extends readonly string[]>(xs: A) => T.Union(xs.map((x) => T.Literal(x)));
const Profile = T.Object({ diet: lit(DIETS), cuisines: T.Array(lit(CUISINES), { maxItems: 6 }), health: T.Array(lit(HEALTH_PREFS), { maxItems: 4 }) });

export function registerCareRoutes(app: App) {
  // ---------------------------------------------------------------- food
  app.get('/api/v1/driver/food-profile', { schema: { tags: ['Driver app'] } }, async (req) => {
    const actor = auth(req);
    const driverId = assertDriverRole(actor);
    return S.db.tx(tenantOf(actor), (sql) => foodProfile(sql, driverId));
  });
  app.put('/api/v1/driver/food-profile', { schema: { tags: ['Driver app'], body: Profile } }, async (req) => {
    const actor = auth(req);
    assertDriverRole(actor);
    return S.db.tx(tenantOf(actor), (sql) => saveFoodProfile(sql, actor, req.body as never));
  });
  // Outlets, menus and hygiene span every partner and fleet, so the plan runs in a system transaction scoped to the driver.
  app.get('/api/v1/driver/meal-plan', { schema: { tags: ['Driver app'], querystring: T.Object({ lat: T.Optional(T.Number({ minimum: -90, maximum: 90 })), lon: T.Optional(T.Number({ minimum: -180, maximum: 180 })) }) } }, async (req) => {
    const actor = auth(req);
    assertDriverRole(actor);
    const near = req.query.lat !== undefined && req.query.lon !== undefined ? { lat: req.query.lat, lon: req.query.lon } : undefined;
    return S.db.system((sql) => mealPlan(sql, actor, near));
  });
  app.post('/api/v1/orders/:id/hygiene', { schema: { tags: ['Services'], params: IdParams, body: T.Object({ foodFresh: T.Boolean(), waterSafe: T.Boolean(), toiletClean: T.Boolean(), feltUnwell: T.Optional(T.Boolean()), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    return reply.status(201).send(await S.db.system((sql) => reviewHygiene(sql, actor, req.params.id, req.body)));
  });

  // ---------------------------------------------------------------- fleet health
  app.get('/api/v1/fleet/health', { schema: { tags: ['Fleet'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    return S.db.tx(tenantOf(actor), (sql) => fleetHealth(sql, actor.orgId));
  });
  app.post('/api/v1/fleet/service-plans/:id/done', { schema: { tags: ['Fleet'], params: IdParams, body: T.Object({ odometerKm: T.Optional(T.Integer({ minimum: 0, maximum: 5_000_000 })), costMinor: T.Optional(T.Integer({ minimum: 0, maximum: 100_000_000 })), vendor: T.Optional(T.String({ maxLength: 80 })), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    return S.db.tx(tenantOf(actor), (sql) => planDone(sql, actor, req.params.id, req.body));
  });
  app.put('/api/v1/fleet/service-plans/:id', { schema: { tags: ['Fleet'], params: IdParams, body: T.Object({ everyKm: T.Union([T.Integer({ minimum: 500, maximum: 500_000 }), T.Null()]), everyDays: T.Union([T.Integer({ minimum: 7, maximum: 1_095 }), T.Null()]) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    return S.db.tx(tenantOf(actor), (sql) => editPlan(sql, actor, req.params.id, req.body));
  });
  app.post('/api/v1/fleet/job-cards', { schema: { tags: ['Fleet'], body: T.Object({ vehicleId: T.String({ format: 'uuid' }), title: T.String({ minLength: 3, maxLength: 120 }), critical: T.Optional(T.Boolean()), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    return reply.status(201).send(await S.db.tx(tenantOf(actor), (sql) => openJob(sql, actor, req.body)));
  });
  app.patch('/api/v1/fleet/job-cards/:id', { schema: { tags: ['Fleet'], params: IdParams, body: T.Object({ status: T.Union([T.Literal('IN_PROGRESS'), T.Literal('DONE'), T.Literal('CANCELLED')]), costMinor: T.Optional(T.Integer({ minimum: 0, maximum: 100_000_000 })), vendor: T.Optional(T.String({ maxLength: 80 })), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    return S.db.tx(tenantOf(actor), (sql) => updateJob(sql, actor, req.params.id, req.body));
  });

  // ---------------------------------------------------------------- driver walk-around check
  app.get('/api/v1/driver/inspection', { schema: { tags: ['Driver app'] } }, async (req) => {
    const actor = auth(req);
    const driverId = assertDriverRole(actor);
    return S.db.system((sql) => driverInspectionStatus(sql, driverId));
  });
  app.post('/api/v1/driver/inspections', { schema: { tags: ['Driver app'], body: T.Object({ items: T.Array(T.Object({ code: T.String({ maxLength: 30 }), ok: T.Boolean(), note: T.Optional(T.String({ maxLength: 200 })) }), { minItems: 1, maxItems: INSPECTION_ITEMS.length }), odometerKm: T.Optional(T.Integer({ minimum: 0, maximum: 5_000_000 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    assertDriverRole(actor);
    return reply.status(201).send(await S.db.system((sql) => submitInspection(sql, actor, req.body)));
  });

  // ---------------------------------------------------------------- scorecards
  app.get('/api/v1/fleet/scorecards', { schema: { tags: ['Safety'], querystring: T.Object({ days: T.Optional(T.Integer({ minimum: 7, maximum: 180 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view');
    // Telemetry, exceptions and road stops are trip-scoped tables; every query below is filtered to this fleet's drivers.
    return S.db.system((sql) => scorecards(sql, actor.orgId, req.query.days ?? 30));
  });
  app.get('/api/v1/driver/scorecard', { schema: { tags: ['Driver app'] } }, async (req) => {
    const actor = auth(req);
    const driverId = assertDriverRole(actor);
    return S.db.system(async (sql) => (await scorecards(sql, actor.orgId, 30, driverId))[0] ?? null);
  });
}
