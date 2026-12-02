// Driver food along the route, hygiene reviews, service plans, walk-around inspections, job cards and scorecards.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dietAllows, driverScore, hygieneScore, mealAt, menuScore, planStatus, speedEvents } from '@fleetmatch/shared';
import { S } from '../src/platform/services.ts';
import { bookOpenTender, carrierWithFleet, driverLogin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

const ist = (hhmm: string) => new Date(`2026-11-10T${hhmm}:00+05:30`);

describe('food rules', () => {
  it('never shows meat to a vegetarian and keeps Jain strict', () => {
    expect(dietAllows('VEG', 'VEG')).toBe(true);
    expect(dietAllows('VEG', 'EGG')).toBe(false);
    expect(dietAllows('VEG', undefined)).toBe(false); // untagged items are treated as non-veg
    expect(dietAllows('EGG', 'EGG')).toBe(true);
    expect(dietAllows('JAIN', 'VEG')).toBe(false);
    expect(dietAllows('NON_VEG', 'JAIN')).toBe(true);
  });
  it('prefers home cuisine and low spice when asked', () => {
    const p = { diet: 'NON_VEG' as const, cuisines: ['SOUTH_INDIAN' as const], health: ['LOW_SPICE' as const] };
    expect(menuScore({ diet: 'VEG', cuisine: 'SOUTH_INDIAN', spice: 1 }, p)!).toBeGreaterThan(menuScore({ diet: 'VEG', cuisine: 'PUNJABI', spice: 3 }, p)!);
    expect(menuScore({ diet: 'NON_VEG' }, { ...p, diet: 'VEG' })).toBeNull();
  });
  it('labels meals by Indian meal times', () => {
    expect(mealAt(ist('08:00'))).toBe('BREAKFAST');
    expect(mealAt(ist('13:30'))).toBe('LUNCH');
    expect(mealAt(ist('21:00'))).toBe('DINNER');
    expect(mealAt(ist('17:00'))).toBe('TEA');
  });
  it('scores hygiene from reviews and pulls the Clean badge after two illness reports', () => {
    const good = Array.from({ length: 6 }, () => ({ food_fresh: true, water_safe: true, toilet_clean: true, felt_unwell: false, at: new Date() }));
    expect(hygieneScore(good).badge).toBe('CLEAN');
    expect(hygieneScore(good.slice(0, 1)).badge).toBe('UNRATED'); // one review is not enough
    const sick = [...good, { food_fresh: false, water_safe: false, toilet_clean: true, felt_unwell: true, at: new Date() }, { food_fresh: true, water_safe: false, toilet_clean: true, felt_unwell: true, at: new Date() }];
    const h = hygieneScore(sick);
    expect(h.badge).toBe('WARNING');
    expect(h.unwell30).toBe(2);
    expect(h.score).toBeLessThan(hygieneScore(good).score);
  });
});

describe('maintenance and scores', () => {
  it('flags service by km or days, whichever comes first', () => {
    const now = Date.now();
    expect(planStatus({ every_km: 30_000, every_days: 180, last_done_km: 100_000, last_done_at: new Date(now - 10 * 86_400_000) }, 110_000, now).status).toBe('OK');
    expect(planStatus({ every_km: 30_000, every_days: 180, last_done_km: 100_000, last_done_at: new Date(now - 10 * 86_400_000) }, 129_000, now).status).toBe('DUE_SOON');
    expect(planStatus({ every_km: 30_000, every_days: 180, last_done_km: 100_000, last_done_at: new Date(now - 200 * 86_400_000) }, 105_000, now).status).toBe('OVERDUE');
    expect(planStatus({ every_km: null, every_days: 90, last_done_km: null, last_done_at: new Date(now - 30 * 86_400_000) }, 0, now).dueInDays).toBe(60);
  });
  it('counts over-speed runs once and catches sudden stops', () => {
    const t = (m: number) => m * 30_000;
    const ev = speedEvents([{ at: t(0), speedKmh: 70 }, { at: t(1), speedKmh: 88 }, { at: t(2), speedKmh: 90 }, { at: t(3), speedKmh: 75 }, { at: t(4), speedKmh: 86 }, { at: t(5), speedKmh: 30 }]);
    expect(ev.overspeedEvents).toBe(2);
    expect(ev.hardStops).toBe(1);
  });
  it('rewards safe drivers and coaches risky ones', () => {
    const base = { kmDriven: 2000, overspeedEvents: 0, hardStops: 0, nightMin: 0, fatigueAlerts: 0, trips: 4, onTimeTrips: 4, cleanPods: 4, fines: 0, inspectionsDone: 5, inspectionDays: 5, ratingAvg: 4.8 };
    const safe = driverScore(base);
    expect(safe.score).toBe(100);
    expect(safe.grade).toBe('A');
    const risky = driverScore({ ...base, overspeedEvents: 8, hardStops: 6, fatigueAlerts: 2, inspectionsDone: 1, onTimeTrips: 2 });
    expect(risky.score).toBeLessThan(75);
    expect(risky.tips.length).toBeGreaterThan(1);
  });
});

async function foodOutlet(over: { lat: number; lon: number }) {
  const partner = await signup('PARTNER');
  const sp = await S.db.system((sql) => sql.one<{ id: string }>(
    `INSERT INTO market.service_points (org_id, category, name, lat, lon, amenities, verified, attributes) VALUES ($1, 'FOOD', 'Test Dhaba', $2, $3, '{TRUCK_PARKING}', true, '{"fssaiLicence":"DEMO-1"}') RETURNING id`,
    [partner.orgId, over.lat, over.lon],
  ));
  const veg = await S.db.system((sql) => sql.one<{ id: string }>(`INSERT INTO market.offerings (org_id, service_point_id, name, price_minor, attributes) VALUES ($1, $2, 'Veg meals', 10000, '{"diet":"VEG","cuisine":"SOUTH_INDIAN","meal":["LUNCH","DINNER","BREAKFAST"]}') RETURNING id`, [partner.orgId, sp.id]));
  const meat = await S.db.system((sql) => sql.one<{ id: string }>(`INSERT INTO market.offerings (org_id, service_point_id, name, price_minor, attributes) VALUES ($1, $2, 'Mutton curry', 20000, '{"diet":"NON_VEG","meal":["LUNCH","DINNER"]}') RETURNING id`, [partner.orgId, sp.id]));
  return { partner, spId: sp.id, veg: veg.id, meat: meat.id };
}

describe('driver food', () => {
  it('saves the food profile, filters the menu by diet, and takes a hygiene review once', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const driver = await driverLogin(c.driverPhones[0]!);
    const o = await foodOutlet({ lat: 13.08, lon: 80.27 });
    expect((await driver.put('/api/v1/driver/food-profile', { diet: 'VEG', cuisines: ['SOUTH_INDIAN'], health: [] })).status).toBe(200);
    expect((await driver.put('/api/v1/driver/food-profile', { diet: 'MEAT_ONLY', cuisines: [], health: [] })).status).toBe(400);
    expect((await c.api.get('/api/v1/driver/food-profile')).status).toBe(403);
    const plan = await driver.get('/api/v1/driver/meal-plan?lat=13.08&lon=80.27');
    expect(plan.status).toBe(200);
    const outlet = plan.body.nearby.find((x: { id: string }) => x.id === o.spId);
    expect(outlet).toBeTruthy();
    expect(outlet.items.every((i: { diet: string }) => i.diet === 'VEG' || i.diet === 'JAIN')).toBe(true);
    expect(outlet.homeMatch).toBe(true);

    // Order, then the partner serves it; only then can the driver review hygiene, and only once.
    const ord = await driver.post('/api/v1/orders', { servicePointId: o.spId, lines: [{ offeringId: o.veg, qty: 1 }], paymentMethod: 'CASH' });
    expect(ord.status).toBe(201);
    expect((await driver.post(`/api/v1/orders/${ord.body.id}/hygiene`, { foodFresh: true, waterSafe: true, toiletClean: true })).status).toBe(409);
    await S.db.system((sql) => sql.query(`UPDATE market.orders SET status = 'COMPLETED' WHERE id = $1`, [ord.body.id]));
    const other = await carrierWithFleet({ trucks: 1 });
    const otherDriver = await driverLogin(other.driverPhones[0]!);
    expect((await otherDriver.post(`/api/v1/orders/${ord.body.id}/hygiene`, { foodFresh: false, waterSafe: false, toiletClean: false })).status).toBe(404);
    const r = await driver.post(`/api/v1/orders/${ord.body.id}/hygiene`, { foodFresh: true, waterSafe: true, toiletClean: false, feltUnwell: true });
    expect(r.status).toBe(201);
    expect(r.body.hygiene.unwell30).toBe(1);
    expect((await driver.post(`/api/v1/orders/${ord.body.id}/hygiene`, { foodFresh: true, waterSafe: true, toiletClean: true })).status).toBe(409);
    const n = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM core.notifications WHERE org_id = $1 AND template = 'hygiene.unwell'`, [o.partner.orgId]);
    expect(n[0]!.n).toBe(1);
  });
});

describe('fleet health', () => {
  it('creates default service plans, records service, and keeps them private to the fleet', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const h = await c.api.get('/api/v1/fleet/health');
    expect(h.status).toBe(200);
    const v = h.body.vehicles[0];
    expect(v.plans.length).toBeGreaterThanOrEqual(8);
    const brakes = v.plans.find((p: { item: string }) => p.item === 'BRAKES');
    expect(brakes.critical).toBe(true);
    // Make brakes overdue: the truck is blocked from dispatch until serviced.
    await S.db.system((sql) => sql.query(`UPDATE fleet.service_plans SET last_done_at = current_date - 120 WHERE id = $1`, [brakes.id]));
    const h2 = await c.api.get('/api/v1/fleet/health');
    expect(h2.body.vehicles[0].blockers.length).toBe(1);
    expect((await c.api.post(`/api/v1/fleet/service-plans/${brakes.id}/done`, { costMinor: 350000, vendor: 'Workshop' })).status).toBe(200);
    expect((await c.api.get('/api/v1/fleet/health')).body.vehicles[0].blockers.length).toBe(0);
    expect((await c.api.put(`/api/v1/fleet/service-plans/${brakes.id}`, { everyKm: null, everyDays: null })).status).toBe(400);
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.post(`/api/v1/fleet/service-plans/${brakes.id}/done`, {})).status).toBe(404);
    expect((await other.api.post('/api/v1/fleet/job-cards', { vehicleId: c.vehicles[0], title: 'Not mine' })).status).toBe(404);
  });

  it('turns a failed walk-around check into job cards and tells the fleet', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const driver = await driverLogin(c.driverPhones[0]!);
    // No trip yet → no truck assigned.
    const st = await driver.get('/api/v1/driver/inspection');
    expect(st.status).toBe(200);
    const items = st.body.items.map((i: { code: string }) => ({ code: i.code, ok: i.code !== 'BRAKES' && i.code !== 'MIRRORS' }));
    expect(st.body.vehicle).toBeNull();
    expect((await driver.post('/api/v1/driver/inspections', { items })).status).toBe(409);
    // Award a load: the driver's truck now comes from the trip.
    const { tenderId } = await bookOpenTender(await signup('SHIPPER'));
    expect((await c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[0], driverId: c.drivers[0] })).status).toBe(200);
    expect((await driver.post('/api/v1/driver/inspections', { items: items.slice(1) })).status).toBe(400);
    const r = await driver.post('/api/v1/driver/inspections', { items });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ defects: 2, critical: 1, safeToDrive: false });
    const h = await c.api.get('/api/v1/fleet/health');
    const jobs = h.body.vehicles[0].openJobs;
    expect(jobs.length).toBe(2);
    expect(h.body.vehicles[0].blockers.length).toBeGreaterThanOrEqual(1);
    const crit = jobs.find((j: { critical: boolean }) => j.critical);
    expect((await c.api.patch(`/api/v1/fleet/job-cards/${crit.id}`, { status: 'DONE', costMinor: 90000 })).status).toBe(200);
    expect((await c.api.patch(`/api/v1/fleet/job-cards/${crit.id}`, { status: 'DONE' })).status).toBe(409);
    expect((await driver.get('/api/v1/driver/inspection')).body.dueToday).toBe(false);
    const n = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM core.notifications WHERE org_id = $1 AND template = 'inspection.critical'`, [c.orgId]);
    expect(n[0]!.n).toBe(1);
    // Scorecards: fleet sees all its drivers; a driver sees only their own; another fleet sees none of them.
    const sc = await c.api.get('/api/v1/fleet/scorecards?days=30');
    expect(sc.status).toBe(200);
    expect(sc.body.length).toBe(c.drivers.length);
    const mine = await driver.get('/api/v1/driver/scorecard');
    expect(mine.body.driverId).toBe(c.drivers[0]);
    expect(mine.body.input.inspectionsDone).toBe(1);
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.get('/api/v1/fleet/scorecards')).body.some((x: { driverId: string }) => x.driverId === c.drivers[0])).toBe(false);
  });
});
