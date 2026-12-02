// Driver care and fleet health:
//  • food along the route — meals matched to the driver's diet and home cuisine at the legal break points of the
//    honest plan, order-ahead timed to arrival, the fleet meal allowance, and driver hygiene reviews per outlet;
//  • preventive service plans, driver walk-around inspections and job cards;
//  • driver scorecards from GPS, trips, inspections, road stops and ratings.

import {
  ACTIVE_TRIP_STATES, DEFAULT_FOOD_PROFILE, INSPECTION_ITEMS, SERVICE_ITEMS, dietAllows, driverScore, haversineKm, hygieneScore, mealStops, menuScore, planStatus, speedEvents,
  type Diet, type FoodProfile, type HygieneReview, type MenuAttrs,
} from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { raiseException } from './exec.ts';
import { tripPlan } from './groundops.ts';

type Row = Record<string, any>;
const FOOD_CATS = ['FOOD', 'TIFFIN'];

// ---------------------------------------------------------------- food profile
export async function foodProfile(sql: Sql, driverId: string): Promise<FoodProfile> {
  const r = await sql.maybe<Row>(`SELECT diet, cuisines, health FROM care.food_profiles WHERE driver_id = $1`, [driverId]);
  return r ? { diet: r.diet, cuisines: r.cuisines ?? [], health: r.health ?? [] } : { ...DEFAULT_FOOD_PROFILE };
}

export async function saveFoodProfile(sql: Sql, actor: Actor, p: FoodProfile) {
  await sql.query(
    `INSERT INTO care.food_profiles (driver_id, org_id, diet, cuisines, health) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (driver_id) DO UPDATE SET diet = EXCLUDED.diet, cuisines = EXCLUDED.cuisines, health = EXCLUDED.health, updated_at = now()`,
    [actor.driverId, actor.orgId, p.diet, p.cuisines, p.health],
  );
  return p;
}

// Hygiene per outlet, computed across every fleet's reviews (system transaction only).
export async function hygieneFor(sql: Sql, spIds: string[]) {
  if (!spIds.length) return new Map<string, ReturnType<typeof hygieneScore>>();
  const rows = await sql.query<HygieneReview & { service_point_id: string; created_at: Date }>(
    `SELECT service_point_id, food_fresh, water_safe, toilet_clean, felt_unwell, created_at AS at FROM care.hygiene_reviews WHERE service_point_id = ANY($1) AND created_at > now() - interval '180 days'`,
    [spIds],
  );
  const by = new Map<string, HygieneReview[]>();
  for (const r of rows) by.set(r.service_point_id, [...(by.get(r.service_point_id) ?? []), r]);
  return new Map(spIds.map((id) => [id, hygieneScore(by.get(id) ?? [])]));
}

type FoodPoint = Row & { offerings: Row[]; hygiene: ReturnType<typeof hygieneScore>; lat: number; lon: number };
async function foodPoints(sql: Sql): Promise<FoodPoint[]> {
  const sps = await sql.query<Row>(`SELECT id, org_id, category, name, lat, lon, amenities, open_24x7, rating_avg, rating_count, verified, attributes, corridor FROM market.service_points WHERE status = 'ACTIVE' AND category = ANY($1)`, [FOOD_CATS]);
  const offers = sps.length ? await sql.query<Row>(`SELECT id, service_point_id, name, unit, price_minor, attributes FROM market.offerings WHERE available AND service_point_id = ANY($1) ORDER BY sort`, [sps.map((s) => s.id)]) : [];
  const hyg = await hygieneFor(sql, sps.map((s) => s.id));
  return sps.map((s) => Object.assign({}, s, { lat: Number(s.lat), lon: Number(s.lon), offerings: offers.filter((o) => o.service_point_id === s.id), hygiene: hyg.get(s.id)! }));
}

type Route = { from: { lat: number; lon: number }; to: { lat: number; lon: number }; totalKm: number; stopKm: number; maxShift?: number };
// Where an outlet sits relative to the corridor: how far off the line, and how many km before (−) or after (+) the break point.
function onRoute(p: { lat: number; lon: number }, r: Route) {
  const k = Math.cos((r.from.lat * Math.PI) / 180);
  const bx = (r.to.lon - r.from.lon) * k, by = r.to.lat - r.from.lat;
  const px = (p.lon - r.from.lon) * k, py = p.lat - r.from.lat;
  const t = (px * bx + py * by) / (bx * bx + by * by || 1);
  const foot = { lat: r.from.lat + by * t, lon: r.from.lon + (bx * t) / k };
  return { t, off: haversineKm(p, foot), shift: t * r.totalKm - r.stopKm };
}

// Along a route: outlets within 20 km of the corridor and 45 km either side of the break, so the driver shifts the
// break slightly instead of detouring. Without a route: straight-line radius.
function rankOutlets(points: FoodPoint[], at: { lat: number; lon: number }, profile: FoodProfile, radiusKm: number, meal: string, route?: Route) {
  return points
    .map((p) => {
      let km = Math.round(haversineKm(at, p) * 10) / 10;
      let shiftKm: number | null = null;
      if (route) {
        // Never plan a meal at a place where drivers recently fell ill; it still shows, flagged, in the nearby list.
        if (p.hygiene.badge === 'WARNING') return null;
        const g = onRoute(p, route);
        if (g.t < -0.02 || g.t > 1.02 || g.off > 20 || Math.abs(g.shift) > (route.maxShift ?? 45)) return null;
        km = Math.round(g.off * 10) / 10;
        shiftKm = Math.round(g.shift);
      } else if (km > radiusKm) return null;
      const items = p.offerings
        .map((o) => ({ o, s: menuScore(o.attributes as MenuAttrs, profile) }))
        .filter((x) => x.s !== null && (meal === 'TEA' || !(x.o.attributes?.meal) || (x.o.attributes.meal as string[]).includes(meal) || (x.o.attributes.meal as string[]).includes('SNACK')))
        .sort((a, b) => b.s! - a.s!);
      if (!items.length) return null;
      const homeMatch = items.some((x) => profile.cuisines.includes(x.o.attributes?.cuisine));
      const score = items[0]!.s! + p.hygiene.score * 0.3 + (p.verified ? 10 : 0) + (p.amenities?.includes('TRUCK_PARKING') ? 8 : 0) + Number(p.rating_avg ?? 3.5) * 4 - km * (route ? 1.5 : 0.8) - Math.abs(shiftKm ?? 0) * 0.35 - (p.hygiene.badge === 'WARNING' ? 40 : 0);
      return {
        id: p.id, name: p.name, category: p.category, km, shiftKm, lat: p.lat, lon: p.lon, corridor: p.corridor, verified: p.verified, open24x7: p.open_24x7, amenities: p.amenities ?? [],
        rating: p.rating_avg !== null ? Number(p.rating_avg) : null, ratingCount: Number(p.rating_count), hygiene: p.hygiene, fssai: p.attributes?.fssaiLicence ?? null, eatRight: !!p.attributes?.eatRight,
        homeMatch, score: Math.round(score),
        items: items.slice(0, 5).map(({ o }) => ({ id: o.id, name: o.name, unit: o.unit, priceMinor: Number(o.price_minor), diet: (o.attributes?.diet ?? 'NON_VEG') as Diet, cuisine: o.attributes?.cuisine ?? null, spice: o.attributes?.spice ?? null, healthy: o.attributes?.healthy ?? [] })),
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => b.score - a.score);
}

async function mealAllowance(sql: Sql, orgId: string, driverId: string) {
  const pol = await sql.maybe<Row>(`SELECT daily_limit_minor, per_order_limit_minor FROM market.spend_policies WHERE org_id = $1 AND category = 'FOOD' AND active`, [orgId]);
  const spent = await sql.one<{ s: string }>(`SELECT coalesce(sum(total_minor), 0)::text AS s FROM market.orders WHERE buyer_org_id = $1 AND driver_id = $2 AND category = ANY($3) AND payment_method = 'FLEET_ACCOUNT' AND created_at > date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AND status NOT IN ('CANCELLED','REJECTED')`, [orgId, driverId, FOOD_CATS]);
  if (!pol) return { enabled: false, dailyMinor: 0, perOrderMinor: 0, spentTodayMinor: Number(spent.s), leftTodayMinor: 0 };
  return { enabled: true, dailyMinor: Number(pol.daily_limit_minor), perOrderMinor: Number(pol.per_order_limit_minor), spentTodayMinor: Number(spent.s), leftTodayMinor: Math.max(0, Number(pol.daily_limit_minor) - Number(spent.s)) };
}

// Meals for the driver's next legal stops (or near them now when there is no active trip). System transaction.
export async function mealPlan(sql: Sql, actor: Actor, near?: { lat: number; lon: number }) {
  const driverId = actor.driverId!;
  const profile = await foodProfile(sql, driverId);
  const allowance = await mealAllowance(sql, actor.orgId, driverId);
  const points = await foodPoints(sql);
  const recent = await sql.query<Row>(
    `SELECT o.id, o.ref, o.status, o.scheduled_for, o.total_minor, o.created_at, sp.name AS outlet, sp.id AS service_point_id, (h.id IS NOT NULL) AS reviewed
       FROM market.orders o JOIN market.service_points sp ON sp.id = o.service_point_id LEFT JOIN care.hygiene_reviews h ON h.order_id = o.id
      WHERE o.buyer_org_id = $1 AND o.driver_id = $2 AND o.category = ANY($3) ORDER BY o.created_at DESC LIMIT 8`,
    [actor.orgId, driverId, FOOD_CATS],
  );
  const trip = await sql.maybe<Row>(`SELECT * FROM exec.trips WHERE driver_id = $1 AND state = ANY($2) ORDER BY planned_pickup_at LIMIT 1`, [driverId, ACTIVE_TRIP_STATES]);
  const stops: Array<Row> = [];
  if (trip) {
    const plan = await tripPlan(sql, trip.id, 1);
    const moving = plan.fromNow;
    const from = moving ? { lat: Number(trip.last_lat), lon: Number(trip.last_lon) } : { lat: Number(trip.origin_lat), lon: Number(trip.origin_lon) };
    const to = { lat: Number(trip.dest_lat), lon: Number(trip.dest_lon) };
    for (const s of mealStops(plan, from, to, plan.remainingKm).slice(0, 5)) {
      const route = { from, to, totalKm: plan.remainingKm, stopKm: s.km };
      // Nothing near the break: show the nearest good options further along or earlier, marked with how far to shift.
      let outlets = rankOutlets(points, s.point, profile, 45, s.meal, route);
      if (!outlets.length) outlets = rankOutlets(points, s.point, profile, 45, s.meal, { ...route, maxShift: 110 });
      stops.push({ ...s, outlets: outlets.slice(0, 3) });
    }
    stops.push({ at: plan.arriveAt, km: plan.remainingKm, point: to, kind: 'ARRIVAL', meal: 'TEA', minutes: 0, outlets: rankOutlets(points, to, profile, 25, 'TEA').slice(0, 2) });
  }
  const here = near ?? (trip ? (trip.last_lat !== null ? { lat: Number(trip.last_lat), lon: Number(trip.last_lon) } : { lat: Number(trip.origin_lat), lon: Number(trip.origin_lon) }) : null);
  return {
    profile, allowance, recent,
    trip: trip ? { id: trip.id, ref: trip.ref, state: trip.state } : null,
    stops,
    nearby: here ? rankOutlets(points, here, profile, 40, 'TEA').slice(0, 6) : [],
  };
}

export async function reviewHygiene(sql: Sql, actor: Actor, orderId: string, b: { foodFresh: boolean; waterSafe: boolean; toiletClean: boolean; feltUnwell?: boolean; note?: string }) {
  const o = await sql.maybe<Row>(`SELECT o.*, sp.name AS outlet FROM market.orders o JOIN market.service_points sp ON sp.id = o.service_point_id WHERE o.id = $1`, [orderId]);
  if (!o || o.buyer_org_id !== actor.orgId || (actor.role === 'DRIVER' && o.driver_id !== actor.driverId)) throw notFound('Order');
  if (!FOOD_CATS.includes(o.category)) throw badRequest('NOT_FOOD', 'Hygiene reviews are for food orders');
  if (!['DISPATCHED', 'COMPLETED'].includes(o.status)) throw conflict('NOT_SERVED', 'Review after the food is served');
  const done = await sql.maybe(`SELECT 1 FROM care.hygiene_reviews WHERE order_id = $1`, [orderId]);
  if (done) throw conflict('ALREADY_REVIEWED', 'You have already reviewed this meal');
  await sql.query(
    `INSERT INTO care.hygiene_reviews (org_id, order_id, service_point_id, driver_id, food_fresh, water_safe, toilet_clean, felt_unwell, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [actor.orgId, orderId, o.service_point_id, o.driver_id, b.foodFresh, b.waterSafe, b.toiletClean, !!b.feltUnwell, b.note ?? null],
  );
  const h = (await hygieneFor(sql, [o.service_point_id])).get(o.service_point_id)!;
  if (b.feltUnwell) {
    await notifyOrg(sql, o.partner_org_id, { template: 'hygiene.unwell', title: `A driver felt unwell after eating at ${o.outlet}`, body: h.unwell30 >= 2 ? `${h.unwell30} reports in 30 days — your Clean badge is suspended until reviews recover.` : 'Please check food storage, water and kitchen hygiene.', severity: h.unwell30 >= 2 ? 'CRITICAL' : 'WARNING' });
    if (h.unwell30 >= 2) {
      const ops = await sql.maybe<{ id: string }>(`SELECT id FROM core.orgs WHERE type = 'PLATFORM' LIMIT 1`);
      if (ops) await notifyOrg(sql, ops.id, { template: 'hygiene.alert', title: `Food safety alert: ${o.outlet}`, body: `${h.unwell30} drivers reported feeling unwell in 30 days. Consider an FSSAI inspection request.`, severity: 'CRITICAL', link: `/ops/risk` });
    }
  }
  await audit(sql, actor, { action: 'hygiene.review', entityType: 'service_point', entityId: o.service_point_id, data: { orderId, feltUnwell: !!b.feltUnwell } });
  return { ok: true, hygiene: h };
}

// ---------------------------------------------------------------- service plans, inspections, job cards
export async function ensurePlans(sql: Sql, orgId: string, vehicleId: string, odoKm: number) {
  const n = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM fleet.service_plans WHERE vehicle_id = $1`, [vehicleId]);
  if (n.n) return;
  for (const it of SERVICE_ITEMS) {
    await sql.query(
      `INSERT INTO fleet.service_plans (org_id, vehicle_id, item, label, every_km, every_days, critical, last_done_km, last_done_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, current_date) ON CONFLICT DO NOTHING`,
      [orgId, vehicleId, it.code, it.label, it.everyKm, it.everyDays, it.critical, odoKm],
    );
  }
}

export async function fleetHealth(sql: Sql, orgId: string) {
  const vehicles = await sql.query<Row>(`SELECT id, registration_no, vehicle_class, odometer_km, status FROM fleet.vehicles WHERE org_id = $1 AND status <> 'REMOVED' ORDER BY registration_no`, [orgId]);
  for (const v of vehicles) await ensurePlans(sql, orgId, v.id, Number(v.odometer_km));
  const plans = await sql.query<Row>(`SELECT * FROM fleet.service_plans WHERE org_id = $1`, [orgId]);
  const jobs = await sql.query<Row>(`SELECT j.*, v.registration_no FROM fleet.job_cards j JOIN fleet.vehicles v ON v.id = j.vehicle_id WHERE j.org_id = $1 AND (j.status IN ('OPEN','IN_PROGRESS') OR j.closed_at > now() - interval '30 days') ORDER BY j.critical DESC, j.opened_at DESC`, [orgId]);
  const insp = await sql.query<Row>(`SELECT DISTINCT ON (i.vehicle_id) i.id, i.vehicle_id, i.created_at, i.defects, i.critical_defects, d.name AS driver FROM fleet.inspections i LEFT JOIN fleet.drivers d ON d.id = i.driver_id WHERE i.org_id = $1 ORDER BY i.vehicle_id, i.created_at DESC`, [orgId]);
  const out = vehicles.map((v) => {
    const odo = Number(v.odometer_km);
    const ps = plans.filter((p) => p.vehicle_id === v.id).map((p) => ({ id: p.id, item: p.item, label: p.label, everyKm: p.every_km, everyDays: p.every_days, critical: p.critical, lastDoneKm: p.last_done_km, lastDoneAt: p.last_done_at, ...planStatus(p as never, odo) }));
    ps.sort((a, b) => ['OVERDUE', 'DUE_SOON', 'OK'].indexOf(a.status) - ['OVERDUE', 'DUE_SOON', 'OK'].indexOf(b.status));
    const open = jobs.filter((j) => j.vehicle_id === v.id && ['OPEN', 'IN_PROGRESS'].includes(j.status));
    const blockers = [...ps.filter((p) => p.critical && p.status === 'OVERDUE').map((p) => `${p.label} overdue`), ...open.filter((j) => j.critical).map((j) => j.title)];
    const health = Math.max(0, 100 - ps.reduce((s, p) => s + (p.status === 'OVERDUE' ? (p.critical ? 25 : 10) : p.status === 'DUE_SOON' ? 3 : 0), 0) - open.reduce((s, j) => s + (j.critical ? 15 : 5), 0));
    const last = insp.find((i) => i.vehicle_id === v.id) ?? null;
    return { id: v.id, regNo: v.registration_no, vehicleClass: v.vehicle_class, odometerKm: odo, status: v.status, health, blockers, plans: ps, openJobs: open, lastInspection: last };
  });
  return {
    vehicles: out,
    jobs,
    summary: {
      overdue: out.reduce((s, v) => s + v.plans.filter((p) => p.status === 'OVERDUE').length, 0),
      dueSoon: out.reduce((s, v) => s + v.plans.filter((p) => p.status === 'DUE_SOON').length, 0),
      openJobs: jobs.filter((j) => ['OPEN', 'IN_PROGRESS'].includes(j.status)).length,
      blocked: out.filter((v) => v.blockers.length).length,
      avgHealth: out.length ? Math.round(out.reduce((s, v) => s + v.health, 0) / out.length) : 100,
      inspectedToday: insp.filter((i) => Date.now() - new Date(i.created_at).getTime() < 24 * 3_600_000).length,
    },
  };
}

export async function planDone(sql: Sql, actor: Actor, planId: string, b: { odometerKm?: number; costMinor?: number; vendor?: string; note?: string }) {
  const p = await sql.maybe<Row>(`SELECT p.*, v.odometer_km FROM fleet.service_plans p JOIN fleet.vehicles v ON v.id = p.vehicle_id WHERE p.id = $1 AND p.org_id = $2`, [planId, actor.orgId]);
  if (!p) throw notFound('Service item');
  const odo = Math.max(b.odometerKm ?? 0, Number(p.odometer_km));
  await sql.query(`UPDATE fleet.service_plans SET last_done_km = $2, last_done_at = current_date WHERE id = $1`, [planId, odo]);
  if (b.odometerKm) await sql.query(`UPDATE fleet.vehicles SET odometer_km = greatest(odometer_km, $2) WHERE id = $1`, [p.vehicle_id, b.odometerKm]);
  await sql.query(
    `INSERT INTO fleet.maintenance_records (org_id, vehicle_id, kind, odometer_km, cost_minor, vendor, notes, next_due_km, next_due_at) VALUES ($1, $2, 'SERVICE', $3, $4, $5, $6, $7, $8)`,
    [actor.orgId, p.vehicle_id, odo, b.costMinor ?? 0, b.vendor ?? null, `${p.label}${b.note ? ` — ${b.note}` : ''}`, p.every_km ? odo + Number(p.every_km) : null, p.every_days ? new Date(Date.now() + Number(p.every_days) * 86_400_000).toISOString().slice(0, 10) : null],
  );
  await sql.query(`UPDATE fleet.job_cards SET status = 'DONE', closed_at = now() WHERE plan_id = $1 AND status IN ('OPEN','IN_PROGRESS')`, [planId]);
  await audit(sql, actor, { action: 'service.done', entityType: 'vehicle', entityId: p.vehicle_id, data: { item: p.item, odo } });
  return { ok: true };
}

export async function editPlan(sql: Sql, actor: Actor, planId: string, b: { everyKm: number | null; everyDays: number | null }) {
  if (!b.everyKm && !b.everyDays) throw badRequest('INTERVAL_REQUIRED', 'Set a km interval, a day interval, or both');
  const r = await sql.maybe(`UPDATE fleet.service_plans SET every_km = $2, every_days = $3 WHERE id = $1 AND org_id = $4 RETURNING id`, [planId, b.everyKm, b.everyDays, actor.orgId]);
  if (!r) throw notFound('Service item');
  return { ok: true };
}

export async function openJob(sql: Sql, actor: Actor, b: { vehicleId: string; title: string; critical?: boolean; note?: string; source?: 'MANUAL' | 'PLAN'; planId?: string; inspectionId?: string }) {
  const v = await sql.maybe(`SELECT id FROM fleet.vehicles WHERE id = $1 AND org_id = $2`, [b.vehicleId, actor.orgId]);
  if (!v) throw notFound('Vehicle');
  return sql.one<{ id: string }>(
    `INSERT INTO fleet.job_cards (org_id, vehicle_id, source, title, critical, note, plan_id, inspection_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [actor.orgId, b.vehicleId, b.source ?? 'MANUAL', b.title, !!b.critical, b.note ?? null, b.planId ?? null, b.inspectionId ?? null],
  );
}

export async function updateJob(sql: Sql, actor: Actor, id: string, b: { status: 'IN_PROGRESS' | 'DONE' | 'CANCELLED'; costMinor?: number; vendor?: string; note?: string }) {
  const j = await sql.maybe<Row>(`SELECT * FROM fleet.job_cards WHERE id = $1 AND org_id = $2 FOR UPDATE`, [id, actor.orgId]);
  if (!j) throw notFound('Job card');
  if (['DONE', 'CANCELLED'].includes(j.status)) throw conflict('JOB_CLOSED', `This job is already ${String(j.status).toLowerCase()}`);
  const closing = b.status !== 'IN_PROGRESS';
  await sql.query(`UPDATE fleet.job_cards SET status = $2, cost_minor = coalesce($3, cost_minor), vendor = coalesce($4, vendor), note = coalesce($5, note), closed_at = CASE WHEN $6 THEN now() ELSE closed_at END WHERE id = $1`, [id, b.status, b.costMinor ?? null, b.vendor ?? null, b.note ?? null, closing]);
  if (b.status === 'DONE') {
    await sql.query(`INSERT INTO fleet.maintenance_records (org_id, vehicle_id, kind, cost_minor, vendor, notes) VALUES ($1, $2, 'REPAIR', $3, $4, $5)`, [actor.orgId, j.vehicle_id, b.costMinor ?? 0, b.vendor ?? null, j.title]);
    if (j.plan_id) await sql.query(`UPDATE fleet.service_plans p SET last_done_at = current_date, last_done_km = v.odometer_km FROM fleet.vehicles v WHERE p.id = $1 AND v.id = p.vehicle_id`, [j.plan_id]);
  }
  await audit(sql, actor, { action: 'job.update', entityType: 'job_card', entityId: id, data: { status: b.status } });
  return { ok: true };
}

// The truck the driver is on: the active trip's, else the last trip's.
async function driverVehicle(sql: Sql, driverId: string) {
  return sql.maybe<Row>(
    `SELECT t.id AS trip_id, t.vehicle_id, v.registration_no, v.odometer_km, (t.state = ANY($2)) AS active FROM exec.trips t JOIN fleet.vehicles v ON v.id = t.vehicle_id WHERE t.driver_id = $1 ORDER BY (t.state = ANY($2)) DESC, t.planned_pickup_at DESC LIMIT 1`,
    [driverId, ACTIVE_TRIP_STATES],
  );
}

export async function driverInspectionStatus(sql: Sql, driverId: string) {
  const v = await driverVehicle(sql, driverId);
  const last = v ? await sql.maybe<Row>(`SELECT id, created_at, defects, critical_defects FROM fleet.inspections WHERE vehicle_id = $1 AND driver_id = $2 ORDER BY created_at DESC LIMIT 1`, [v.vehicle_id, driverId]) : null;
  const dueToday = !!v && (!last || Date.now() - new Date(last.created_at).getTime() > 18 * 3_600_000);
  return { vehicle: v ? { id: v.vehicle_id, regNo: v.registration_no, tripId: v.active ? v.trip_id : null } : null, last, dueToday, items: INSPECTION_ITEMS };
}

export async function submitInspection(sql: Sql, actor: Actor, b: { items: Array<{ code: string; ok: boolean; note?: string }>; odometerKm?: number }) {
  const v = await driverVehicle(sql, actor.driverId!);
  if (!v) throw conflict('NO_VEHICLE', 'No truck is assigned to you yet');
  const known = new Map(INSPECTION_ITEMS.map((i) => [i.code as string, i]));
  for (const it of b.items) if (!known.has(it.code)) throw badRequest('BAD_ITEM', `Unknown check ${it.code}`);
  if (b.items.length !== INSPECTION_ITEMS.length) throw badRequest('INCOMPLETE', 'Answer every check');
  const defects = b.items.filter((i) => !i.ok);
  const critical = defects.filter((d) => known.get(d.code)!.critical);
  const row = await sql.one<{ id: string }>(
    `INSERT INTO fleet.inspections (org_id, vehicle_id, driver_id, trip_id, kind, items, defects, critical_defects, odometer_km) VALUES ($1, $2, $3, $4, 'PRE_TRIP', $5, $6, $7, $8) RETURNING id`,
    [actor.orgId, v.vehicle_id, actor.driverId, v.active ? v.trip_id : null, JSON.stringify(b.items), defects.length, critical.length, b.odometerKm ?? null],
  );
  if (b.odometerKm) await sql.query(`UPDATE fleet.vehicles SET odometer_km = greatest(odometer_km, $2) WHERE id = $1`, [v.vehicle_id, b.odometerKm]);
  for (const d of defects) {
    const item = known.get(d.code)!;
    const open = await sql.maybe(`SELECT 1 FROM fleet.job_cards WHERE vehicle_id = $1 AND status IN ('OPEN','IN_PROGRESS') AND title = $2`, [v.vehicle_id, item.en]);
    if (!open) await sql.query(`INSERT INTO fleet.job_cards (org_id, vehicle_id, source, title, critical, note, inspection_id) VALUES ($1, $2, 'INSPECTION', $3, $4, $5, $6)`, [actor.orgId, v.vehicle_id, item.en, item.critical, d.note ?? null, row.id]);
  }
  if (critical.length) {
    await notifyOrg(sql, actor.orgId, { template: 'inspection.critical', title: `${v.registration_no}: driver found a safety defect`, body: critical.map((c) => known.get(c.code)!.en).join('; '), severity: 'CRITICAL', link: '/health' });
    if (v.active) await raiseException(sql, v.trip_id, { kind: 'VEHICLE_DEFECT', severity: 'HIGH', title: `Walk-around check failed: ${critical.map((c) => known.get(c.code)!.en).join('; ')}`, dedupe: true, detail: { inspectionId: row.id } });
  }
  return { id: row.id, defects: defects.length, critical: critical.length, safeToDrive: critical.length === 0 };
}

// ---------------------------------------------------------------- driver scorecards
const IST_MS = 330 * 60_000;
export async function scorecards(sql: Sql, orgId: string, days: number, onlyDriver?: string) {
  const drivers = await sql.query<Row>(`SELECT id, name, rating_avg, rating_count FROM fleet.drivers WHERE org_id = $1 AND status <> 'INACTIVE' ${onlyDriver ? 'AND id = $2' : ''} ORDER BY name`, onlyDriver ? [orgId, onlyDriver] : [orgId]);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const out = [];
  for (const d of drivers) {
    const trips = await sql.query<Row>(`SELECT id, state, distance_km, progress_pct, planned_delivery_at, delivered_at FROM exec.trips WHERE driver_id = $1 AND coalesce(departed_at, planned_pickup_at) > $2 AND coalesce(departed_at, planned_pickup_at) < now()`, [d.id, since]);
    const pings = trips.length ? await sql.query<Row>(`SELECT recorded_at, speed_kmh FROM exec.telemetry WHERE trip_id = ANY($1) AND recorded_at > $2 ORDER BY recorded_at`, [trips.map((t) => t.id), since]) : [];
    const p = pings.map((x) => ({ at: new Date(x.recorded_at).getTime(), speedKmh: x.speed_kmh === null ? null : Number(x.speed_kmh) }));
    const ev = speedEvents(p);
    let night = 0;
    const drivingDays = new Set<string>();
    for (let i = 1; i < p.length; i++) {
      const gap = (p[i]!.at - p[i - 1]!.at) / 60_000;
      if ((p[i]!.speedKmh ?? 0) > 5 && gap <= 15) {
        const ist = new Date(p[i]!.at + IST_MS);
        drivingDays.add(ist.toISOString().slice(0, 10));
        if (ist.getUTCHours() < 5) night += gap;
      }
    }
    const done = trips.filter((t) => t.delivered_at);
    const km = trips.reduce((s, t) => s + Number(t.distance_km) * (t.delivered_at ? 1 : Number(t.progress_pct ?? 0) / 100), 0);
    const fatigue = trips.length ? await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM exec.exceptions WHERE trip_id = ANY($1) AND kind = 'FATIGUE_RISK'`, [trips.map((t) => t.id)]) : { n: 0 };
    const fines = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM exec.checkpoint_stops WHERE driver_id = $1 AND started_at > $2 AND outcome = 'FINE_WITH_RECEIPT'`, [d.id, since]);
    const insp = await sql.one<{ n: number }>(`SELECT count(DISTINCT (created_at AT TIME ZONE 'Asia/Kolkata')::date)::int AS n FROM fleet.inspections WHERE driver_id = $1 AND created_at > $2`, [d.id, since]);
    const input = {
      kmDriven: Math.round(km), overspeedEvents: ev.overspeedEvents, hardStops: ev.hardStops, nightMin: Math.round(night), fatigueAlerts: fatigue.n,
      trips: done.length, onTimeTrips: done.filter((t) => new Date(t.delivered_at) <= new Date(t.planned_delivery_at)).length,
      cleanPods: done.filter((t) => t.state !== 'DELIVERED_EXCEPTION').length, fines: fines.n,
      inspectionsDone: insp.n, inspectionDays: Math.max(drivingDays.size, insp.n), ratingAvg: d.rating_count > 0 ? Number(d.rating_avg) : null,
    };
    out.push({ driverId: d.id, name: d.name, input, ...driverScore(input) });
  }
  out.sort((a, b) => b.score - a.score);
  return out.map((x, i) => ({ ...x, rank: i + 1 }));
}

export function assertDriverRole(actor: Actor) {
  if (actor.role !== 'DRIVER' || !actor.driverId) throw forbidden('Driver app only');
  return actor.driverId;
}
export { dietAllows };
