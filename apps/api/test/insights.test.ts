// Truck economics, dock detention, diesel planning, checkpoint stops and driver fatigue.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultCostProfile, detentionCharge, drivingFromPings, fatigueAssessment, loadProfit, refuelPlan, statesAlong, vehicleClass } from '@fleetmatch/shared';
import { S } from '../src/platform/services.ts';
import { scanDetention } from '../src/modules/insights.ts';
import { bookOpenTender, carrierWithFleet, driverLogin, platformAdmin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

const H = 3_600_000;

describe('economics maths', () => {
  const cls = vehicleClass('MCV_22FT');
  const p = defaultCostProfile(cls);
  it('calls a load profitable, thin or loss-making against the truck’s full cost per km', () => {
    const good = loadProfit(60_000_00, 350, 0, p, cls);
    expect(good.verdict).toBe('GOOD');
    expect(good.profitMinor).toBe(good.payoutMinor - good.costMinor);
    // Same payout with a long empty run to pickup erodes the margin.
    const far = loadProfit(60_000_00, 350, 400, p, cls);
    expect(far.profitMinor).toBeLessThan(good.profitMinor);
    expect(loadProfit(5_000_00, 350, 200, p, cls).verdict).toBe('LOSS');
    expect(good.breakEvenPerKmMinor).toBeGreaterThan(0);
  });
  it('bills detention only beyond free time, by the hour, at a day rate', () => {
    const t0 = new Date('2026-11-01T06:00:00Z');
    expect(detentionCharge(t0, new Date(t0.getTime() + 5 * H), 6, 1_800_00).amountMinor).toBe(0);
    const c = detentionCharge(t0, new Date(t0.getTime() + 9.5 * H), 6, 2_400_00);
    expect(c.billableMin).toBe(210);
    expect(c.billableHours).toBe(4);
    expect(c.amountMinor).toBe(400_00);
  });
  it('flags rest by Motor Transport Workers Act limits', () => {
    expect(fatigueAssessment({ continuousMin: 60, last24hMin: 120, last7dMin: 600, nightMin24h: 0, minutesSinceBreak: 60 }).level).toBe('OK');
    expect(fatigueAssessment({ continuousMin: 270, last24hMin: 300, last7dMin: 900, nightMin24h: 0, minutesSinceBreak: 270 }).level).toBe('REST_SOON');
    const now = fatigueAssessment({ continuousMin: 310, last24hMin: 400, last7dMin: 1500, nightMin24h: 120, minutesSinceBreak: 310 });
    expect(now.level).toBe('REST_NOW');
    expect(now.reasons[0]).toMatch(/without a 30-minute break/);
  });
  it('turns GPS pings into driving time and resets on a 30-minute break', () => {
    const now = Date.now();
    const pings = [];
    for (let m = 0; m <= 240; m += 10) pings.push({ at: now - (400 - m) * 60_000, speedKmh: 50 });
    // 40-minute stop, then 2 hours of driving.
    for (let m = 280; m <= 400; m += 10) pings.push({ at: now - (400 - m) * 60_000, speedKmh: m === 280 ? 0 : 50 });
    const d = drivingFromPings(pings, now);
    expect(d.continuousMin).toBeLessThanOrEqual(130);
    expect(d.last24hMin).toBeGreaterThanOrEqual(340);
  });
  it('plans the fill in the cheapest state on the way', () => {
    const route = statesAlong({ lat: 13.08, lon: 80.27 }, { lat: 12.97, lon: 77.59 }).map((x) => x.state);
    expect(route.length).toBeGreaterThan(1);
    const cheap = route[route.length - 1]!;
    const plan = refuelPlan({ lat: 13.08, lon: 80.27 }, { lat: 12.97, lon: 77.59 }, 350, cls, route.map((st) => ({ state: st, perLitreMinor: st === cheap ? 91_00 : 99_00, asOf: '2026-11-01' })), 96_00);
    expect(plan.cheapest?.state).toBe(cheap);
    expect(plan.savingMinor).toBeGreaterThan(0);
    expect(plan.planCostMinor).toBeLessThanOrEqual(plan.naiveCostMinor);
  });
});

describe('truck P&L and cost profiles', () => {
  it('saves a per-truck cost profile and reports per-truck economics only to its fleet', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const body = { emiMinorMonth: 45_000_00, insuranceMinorYear: 60_000_00, permitTaxMinorYear: 40_000_00, driverSalaryMinorMonth: 22_000_00, maintenancePerKmMinor: 250, tyrePerKmMinor: 180, mileageKmpl: 4.2, dieselPerLitreMinor: 94_50, targetKmMonth: 9000 };
    expect((await c.api.put(`/api/v1/fleet/vehicles/${c.vehicles[0]}/costs`, body)).status).toBe(200);
    const e = await c.api.get('/api/v1/economics?days=30');
    expect(e.status).toBe(200);
    const prof = e.body.profiles.find((p: { vehicleId: string }) => p.vehicleId === c.vehicles[0]);
    expect(prof.custom).toBe(true);
    expect(prof.profile.mileageKmpl).toBe(4.2);
    // An idle truck still carries its fixed costs as a loss.
    expect(e.body.trucks[0].profitMinor).toBeLessThan(0);
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.put(`/api/v1/fleet/vehicles/${c.vehicles[0]}/costs`, body)).status).toBeGreaterThanOrEqual(400);
    expect((await other.api.get('/api/v1/economics')).body.profiles.some((p: { vehicleId: string }) => p.vehicleId === c.vehicles[0])).toBe(false);
  });
  it('only operations maintain diesel prices', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const body = { state: 'TN', perLitreMinor: 100_36, asOf: '2026-11-20', source: 'test' };
    expect((await c.api.put('/api/v1/fuel/prices', body)).status).toBe(403);
    const ops = await platformAdmin();
    expect((await ops.put('/api/v1/fuel/prices', body)).status).toBe(200);
    expect((await c.api.get('/api/v1/fuel/prices')).body.find((p: { state: string }) => p.state === 'TN').perLitreMinor).toBe(100_36);
  });
});

describe('dock detention', () => {
  it('raises a claim from dock times; only the shipper accepts it, once, and it posts on both legs', async () => {
    const shipper = await signup('SHIPPER');
    const c = await carrierWithFleet({ trucks: 1 });
    const { tenderId } = await bookOpenTender(shipper);
    const acc = await c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[0], driverId: c.drivers[0] });
    expect(acc.status).toBe(200);
    const tripId = (await S.db.query<{ id: string }>(`SELECT id FROM exec.trips WHERE shipper_org_id = $1`, [shipper.orgId]))[0]!.id;
    const now = Date.now();
    await S.db.system((sql) => sql.query(
      `UPDATE exec.trips SET state = 'DELIVERED_CLEAN', arrived_pickup_at = $2, departed_at = $3, arrived_delivery_at = $4, delivered_at = $5 WHERE id = $1`,
      [tripId, new Date(now - 30 * H).toISOString(), new Date(now - 27 * H).toISOString(), new Date(now - 12 * H).toISOString(), new Date(now - 1 * H).toISOString()],
    ));
    await scanDetention();
    const list = await shipper.api.get('/api/v1/detention');
    const claims = list.body.claims.filter((x: { trip_id: string }) => x.trip_id === tripId);
    expect(claims.find((x: { stop: string }) => x.stop === 'PICKUP').status).toBe('NO_CHARGE'); // 3 h < 6 h free
    const drop = claims.find((x: { stop: string }) => x.stop === 'DROP');
    expect(drop.status).toBe('PROPOSED');
    expect(drop.billable_min).toBe(300);
    // Rescan is idempotent.
    await scanDetention();
    expect((await shipper.api.get('/api/v1/detention')).body.claims.filter((x: { trip_id: string }) => x.trip_id === tripId).length).toBe(2);

    const outsider = await signup('SHIPPER');
    expect((await outsider.api.post(`/api/v1/detention/${drop.id}`, { action: 'ACCEPT' })).status).toBe(404);
    expect((await c.api.post(`/api/v1/detention/${drop.id}`, { action: 'ACCEPT' })).status).toBe(403);
    expect((await shipper.api.post(`/api/v1/detention/${drop.id}`, { action: 'DISPUTE' })).status).toBe(400);
    expect((await shipper.api.post(`/api/v1/detention/${drop.id}`, { action: 'ACCEPT' })).status).toBe(200);
    expect((await shipper.api.post(`/api/v1/detention/${drop.id}`, { action: 'ACCEPT' })).status).toBe(409);
    const amends = await S.db.query<{ n: number; total: string }>(`SELECT count(*)::int AS n, sum(amount_minor)::text AS total FROM freight.envelope_amendments WHERE trip_id = $1 AND kind = 'DETENTION' AND status = 'APPROVED'`, [tripId]);
    expect(amends[0]!.n).toBe(2);
    expect(Number(amends[0]!.total)).toBe(2 * Number(drop.amount_minor));
    // The carrier sees its own claim; another carrier does not.
    expect((await c.api.get('/api/v1/detention')).body.claims.some((x: { id: string }) => x.id === drop.id)).toBe(true);
    const c2 = await carrierWithFleet({ trucks: 1 });
    expect((await c2.api.get('/api/v1/detention')).body.claims.some((x: { id: string }) => x.id === drop.id)).toBe(false);
  });
});

describe('checkpoint stops', () => {
  it('logs a GST stop with the MOV guide, blocks a second open stop, and needs a receipt for a fine', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const driver = await driverLogin(c.driverPhones[0]!);
    const start = await driver.post('/api/v1/checkpoints', { kind: 'GST_MOBILE_SQUAD', lat: 12.97, lon: 79.16 });
    expect(start.status).toBe(201);
    expect(start.body.guide.join(' ')).toMatch(/MOV-02/);
    expect((await driver.post('/api/v1/checkpoints', { kind: 'POLICE' })).status).toBe(409);
    expect((await driver.post(`/api/v1/checkpoints/${start.body.id}/end`, { outcome: 'FINE_WITH_RECEIPT', amountMinor: 500_00 })).status).toBe(400);
    expect((await driver.post(`/api/v1/checkpoints/${start.body.id}/end`, { outcome: 'FINE_WITH_RECEIPT', amountMinor: 500_00, receiptRef: 'CH-123' })).status).toBe(200);
    expect((await driver.post(`/api/v1/checkpoints/${start.body.id}/end`, { outcome: 'CLEARED' })).status).toBe(409);
    const mine = await c.api.get('/api/v1/checkpoints');
    expect(mine.body.stops.some((s: { id: string }) => s.id === start.body.id)).toBe(true);
    expect(mine.body.stats.fines_minor).toBe(500_00);
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.get('/api/v1/checkpoints')).body.stops.some((s: { id: string }) => s.id === start.body.id)).toBe(false);
    expect((await other.api.post(`/api/v1/checkpoints/${start.body.id}/end`, { outcome: 'CLEARED' })).status).toBe(404);
  });
  it('gives a driver a fatigue reading and the fleet a fatigue board', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const driver = await driverLogin(c.driverPhones[0]!);
    const f = await driver.get('/api/v1/driver/fatigue');
    expect(f.status).toBe(200);
    expect(f.body.level).toBe('OK');
    expect(f.body.rules.maxContinuousMin).toBe(300);
    expect((await c.api.get('/api/v1/fleet/fatigue')).status).toBe(200);
    expect((await c.api.get('/api/v1/driver/fatigue')).status).toBe(403);
  });
});
