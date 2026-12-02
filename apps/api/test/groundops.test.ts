// City no-entry windows, honest ETA, dock appointments and the tyre register.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appointmentAdjust, dockSlots, entryCheck, honestPlan, tyreAlerts, tyrePositions, type CityRestriction } from '@fleetmatch/shared';
import { S } from '../src/platform/services.ts';
import { scanDetention } from '../src/modules/insights.ts';
import { bookOpenTender, carrierWithFleet, driverLogin, platformAdmin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

const H = 3_600_000;
// 2026-11-10 is a Tuesday; IST = UTC + 5:30.
const ist = (hhmm: string, day = '2026-11-10') => new Date(new Date(`${day}T${hhmm}:00+05:30`).getTime());
const RULES: CityRestriction[] = [
  { placeCode: 'HYD', city: 'Hyderabad', minGvwKg: 10_000, windows: [{ from: '07:00', to: '23:00' }], days: null, status: 'IN_FORCE' },
  { placeCode: 'BLR', city: 'Bengaluru', minGvwKg: 16_000, windows: [{ from: '08:00', to: '11:00' }, { from: '11:00', to: '12:00' }], days: null, status: 'INDICATIVE' },
  { placeCode: 'BLR', city: 'Bengaluru (proposed)', minGvwKg: 16_000, windows: [{ from: '06:00', to: '22:00' }], days: null, status: 'PROPOSED' },
  { placeCode: 'DEL', city: 'Delhi', minGvwKg: 12_000, windows: [{ from: '22:00', to: '06:00' }], days: [0], status: 'IN_FORCE' },
];

describe('city no-entry windows', () => {
  it('blocks heavy trucks inside the window and says when the city opens', () => {
    const e = entryCheck(RULES, 'HYD', 18_500, ist('09:15'))!;
    expect(e.blocked).toBe(true);
    expect(e.opensAt).toBe('23:00');
    expect(e.waitMin).toBe(13 * 60 + 45);
    expect(entryCheck(RULES, 'HYD', 18_500, ist('23:30'))!.blocked).toBe(false);
    // Below the weight limit, or a city with no rule, nothing applies.
    expect(entryCheck(RULES, 'HYD', 7_500, ist('09:15'))).toBeNull();
    expect(entryCheck(RULES, 'MAA', 18_500, ist('09:15'))).toBeNull();
  });
  it('chains back-to-back windows and ignores proposed rules', () => {
    const e = entryCheck(RULES, 'BLR', 25_000, ist('09:00'))!;
    expect(e.opensAt).toBe('12:00');
    expect(e.waitMin).toBe(180);
    expect(e.city).toBe('Bengaluru');
    expect(entryCheck(RULES, 'BLR', 25_000, ist('13:00'))!.blocked).toBe(false);
  });
  it('handles windows across midnight and day-of-week rules', () => {
    const sunday = entryCheck(RULES, 'DEL', 20_000, ist('23:00', '2026-11-08'))!;
    expect(sunday.blocked).toBe(true);
    expect(sunday.opensAt).toBe('06:00');
    expect(entryCheck(RULES, 'DEL', 20_000, ist('23:00'))!.blocked).toBe(false); // Tuesday
  });
});

describe('honest ETA', () => {
  it('adds legal breaks and an overnight rest for one driver', () => {
    const p = honestPlan({ departAt: ist('06:00'), distanceKm: 900, avgSpeedKmh: 45 });
    expect(p.driveMin).toBe(1200);
    expect(p.restMin).toBe(960); // two overnight stops: 8 h at the wheel a day
    expect(p.breakMin).toBeGreaterThanOrEqual(30);
    expect(p.segments.filter((s) => s.kind === 'DRIVE').every((s) => s.minutes <= 300)).toBe(true);
    expect(new Date(p.arriveAt).getTime() - new Date(p.naiveArriveAt).getTime()).toBe(p.extraMin * 60_000);
    // Segments are contiguous.
    for (let i = 1; i < p.segments.length; i++) expect(p.segments[i]!.startAt).toBe(p.segments[i - 1]!.endAt);
  });
  it('is faster with two drivers and waits out a no-entry window at the destination', () => {
    const one = honestPlan({ departAt: ist('06:00'), distanceKm: 900, avgSpeedKmh: 45 });
    const two = honestPlan({ departAt: ist('06:00'), distanceKm: 900, avgSpeedKmh: 45, drivers: 2 });
    expect(new Date(two.arriveAt).getTime()).toBeLessThan(new Date(one.arriveAt).getTime());
    const hyd = honestPlan({ departAt: ist('06:00'), distanceKm: 200, avgSpeedKmh: 50, destination: { placeCode: 'HYD', gvwKg: 18_500, rules: RULES } });
    expect(hyd.waitMin).toBeGreaterThan(0);
    expect(hyd.segments.at(-1)!.kind).toBe('WAIT_NO_ENTRY');
    expect(new Date(hyd.arriveAt).toISOString()).toBe(ist('23:00').toISOString());
  });
});

describe('dock slots and tyre rules', () => {
  it('cuts the day into slots and forfeits detention beyond the grace hour', () => {
    const slots = dockSlots({ openFrom: '08:00', openTo: '12:00', slotMin: 60, bays: 2 }, '2026-11-10');
    expect(slots.length).toBe(4);
    expect(slots[0]!.start.toISOString()).toBe(ist('08:00').toISOString());
    const s = slots[1]!;
    const early = appointmentAdjust(new Date(s.start.getTime() - 40 * 60_000), s.start, s.end);
    expect(early.clockFrom.toISOString()).toBe(s.start.toISOString()); // early trucks wait on their own time
    expect(early.missed).toBe(false);
    expect(appointmentAdjust(new Date(s.end.getTime() + 50 * 60_000), s.start, s.end).missed).toBe(false);
    const late = appointmentAdjust(new Date(s.end.getTime() + 90 * 60_000), s.start, s.end);
    expect(late.missed).toBe(true);
    expect(late.lateMin).toBe(90);
  });
  it('lays out wheel positions and raises tyre alerts', () => {
    expect(tyrePositions(2)).toEqual(['A1-L', 'A1-R', 'A2-LO', 'A2-LI', 'A2-RI', 'A2-RO']);
    expect(tyrePositions(3).length).toBe(10);
    const codes = (x: Parameters<typeof tyreAlerts>[0]) => tyreAlerts(x).map((a) => a.code);
    expect(codes({ tread_mm: 1.4, km_on_tyre: 1000, km_since_rotation: 100, last_inspected_at: new Date(), position: 'A1-L', retreads: 0 })).toContain('BELOW_LEGAL');
    expect(codes({ tread_mm: 8, km_on_tyre: 20000, km_since_rotation: 15000, last_inspected_at: new Date(Date.now() - 45 * 86_400_000), position: 'A2-LO', retreads: 0 })).toEqual(expect.arrayContaining(['ROTATE', 'INSPECT']));
    expect(codes({ tread_mm: 9, km_on_tyre: 2000, km_since_rotation: 2000, last_inspected_at: new Date(), position: 'A2-LO', retreads: 0 })).toEqual([]);
  });
});

async function awardedTrip(shipper: Awaited<ReturnType<typeof signup>>, c: Awaited<ReturnType<typeof carrierWithFleet>>, i = 0) {
  const { tenderId } = await bookOpenTender(shipper);
  const acc = await c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[i], driverId: c.drivers[i] });
  expect(acc.status).toBe(200);
  return (await S.db.query<{ id: string }>(`SELECT t.id FROM exec.trips t JOIN freight.tenders d ON d.shipment_id = t.shipment_id WHERE d.id = $1`, [tenderId]))[0]!.id;
}

describe('city rules register', () => {
  it('only operations edit rules; everyone signed in can read them', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const body = { placeCode: 'PNQ', city: 'Pune', minGvwKg: 12_000, windows: [{ from: '08:00', to: '20:00' }], status: 'INDICATIVE' };
    expect((await c.api.post('/api/v1/city-restrictions', body)).status).toBe(403);
    const ops = await platformAdmin();
    const r = await ops.post('/api/v1/city-restrictions', body);
    expect(r.status).toBe(201);
    expect((await ops.put(`/api/v1/city-restrictions/${r.body.id}`, { ...body, status: 'IN_FORCE', verifiedOn: '2026-11-20' })).status).toBe(200);
    const list = await c.api.get('/api/v1/city-restrictions');
    expect(list.body.find((x: { id: string }) => x.id === r.body.id).status).toBe('IN_FORCE');
    expect((await ops.post('/api/v1/city-restrictions', { ...body, windows: [{ from: '25:00', to: '20:00' }] })).status).toBe(400);
  });
});

describe('dock appointments', () => {
  it('lets the carrier book a slot at the shipper dock, enforces bays, and hides it from outsiders', async () => {
    const shipper = await signup('SHIPPER');
    const c = await carrierWithFleet({ trucks: 2 });
    const dock = await shipper.api.post('/api/v1/docks', { placeCode: 'MAA', name: 'Plant gate A', openFrom: '00:00', openTo: '23:59', slotMin: 60, bays: 1 });
    expect(dock.status).toBe(201);
    const t1 = await awardedTrip(shipper, c, 0);
    const t2 = await awardedTrip(shipper, c, 1);
    const slots = await c.api.get(`/api/v1/trips/${t1}/dock-slots?stop=PICKUP`);
    expect(slots.status).toBe(200);
    expect(slots.body.dock.name).toBe('Plant gate A');
    const slot = slots.body.days.flatMap((d: { slots: Array<{ start: string; free: number }> }) => d.slots).find((s: { free: number }) => s.free > 0);
    expect(slot).toBeTruthy();
    const b1 = await c.api.post(`/api/v1/trips/${t1}/dock-slots`, { stop: 'PICKUP', slotStart: slot.start });
    expect(b1.status).toBe(201);
    // One bay: the second truck cannot take the same slot.
    const b2 = await c.api.post(`/api/v1/trips/${t2}/dock-slots`, { stop: 'PICKUP', slotStart: slot.start });
    expect(b2.status).toBe(409);
    expect(b2.body.error?.code ?? b2.body.code).toBe('SLOT_FULL');
    // A time that is not a slot boundary is refused.
    expect((await c.api.post(`/api/v1/trips/${t2}/dock-slots`, { stop: 'PICKUP', slotStart: new Date(new Date(slot.start).getTime() + 7 * 60_000).toISOString() })).status).toBe(400);
    // The shipper sees it on the dock calendar.
    const day = new Date(new Date(slot.start).getTime() + 330 * 60_000).toISOString().slice(0, 10);
    const cal = await shipper.api.get(`/api/v1/docks?day=${day}`);
    expect(cal.body.docks[0].schedule.some((s: { appointments: unknown[] }) => s.appointments.length === 1)).toBe(true);
    // Outsiders see nothing.
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.get(`/api/v1/trips/${t1}/dock-slots?stop=PICKUP`)).status).toBe(404);
    expect((await other.api.del(`/api/v1/dock-appointments/${b1.body.id}`)).status).toBe(404);
    expect((await other.api.get(`/api/v1/trips/${t1}/plan`)).status).toBe(404);
    const otherShipper = await signup('SHIPPER');
    expect((await otherShipper.api.get(`/api/v1/docks?day=${day}`)).body.docks.length).toBe(0);
    // Cancel frees the bay.
    expect((await c.api.del(`/api/v1/dock-appointments/${b1.body.id}`)).status).toBe(200);
    expect((await c.api.post(`/api/v1/trips/${t2}/dock-slots`, { stop: 'PICKUP', slotStart: slot.start })).status).toBe(201);
    // The trip's driver can read the plan; the honest ETA is never earlier than distance ÷ speed.
    const driver = await driverLogin(c.driverPhones[0]!);
    const plan = await driver.get(`/api/v1/trips/${t1}/plan`);
    expect(plan.status).toBe(200);
    expect(new Date(plan.body.arriveAt).getTime()).toBeGreaterThanOrEqual(new Date(plan.body.naiveArriveAt).getTime());
    const driver2 = await driverLogin(c.driverPhones[1]!);
    expect((await driver2.get(`/api/v1/trips/${t1}/plan`)).status).toBe(404);
  });

  it('starts the detention clock at the slot and forfeits it when the truck misses the slot', async () => {
    const shipper = await signup('SHIPPER');
    const c = await carrierWithFleet({ trucks: 1 });
    const dock = await shipper.api.post('/api/v1/docks', { placeCode: 'BLR', name: 'DC unloading', openFrom: '00:00', openTo: '23:59', slotMin: 60, bays: 2 });
    const tripId = await awardedTrip(shipper, c, 0);
    const now = Date.now();
    await S.db.system(async (sql) => {
      await sql.query(
        `INSERT INTO freight.dock_appointments (dock_id, shipper_org_id, carrier_org_id, trip_id, stop, slot_start, slot_end, booked_by_org_id) VALUES ($1, $2, $3, $4, 'DROP', $5, $6, $3)`,
        [dock.body.id, shipper.orgId, c.orgId, tripId, new Date(now - 16 * H).toISOString(), new Date(now - 15 * H).toISOString()],
      );
      await sql.query(
        `UPDATE exec.trips SET state = 'DELIVERED_CLEAN', arrived_pickup_at = $2, departed_at = $3, arrived_delivery_at = $4, delivered_at = $5 WHERE id = $1`,
        [tripId, new Date(now - 30 * H).toISOString(), new Date(now - 27 * H).toISOString(), new Date(now - 12 * H).toISOString(), new Date(now - 1 * H).toISOString()],
      );
    });
    await scanDetention();
    const drop = (await shipper.api.get('/api/v1/detention')).body.claims.find((x: { trip_id: string; stop: string }) => x.trip_id === tripId && x.stop === 'DROP');
    expect(drop.status).toBe('NO_CHARGE');
    expect(Number(drop.amount_minor)).toBe(0);
    expect(drop.note).toMatch(/forfeited/);
    const appt = await S.db.query<{ status: string; late_min: number }>(`SELECT status, late_min FROM freight.dock_appointments WHERE trip_id = $1`, [tripId]);
    expect(appt[0]!.status).toBe('MISSED');
    expect(Number(appt[0]!.late_min)).toBe(180);
  });
});

describe('tyre register', () => {
  it('fits, guards positions, inspects, and keeps tyres private to the fleet', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const add = (serial: string) => c.api.post('/api/v1/fleet/tyres', { serial, brand: 'MRF', size: '10.00 R20', costMinor: 28_000_00 });
    const a = await add('TST000001');
    expect(a.status).toBe(201);
    expect((await add('TST000001')).status).toBe(409);
    const b = await add('TST000002');
    const fit = (id: string, position: string) => c.api.post(`/api/v1/fleet/tyres/${id}/action`, { action: 'FIT', vehicleId: c.vehicles[0], position, odometerKm: 50_000 });
    expect((await fit(a.body.id, 'A1-L')).status).toBe(200);
    expect((await fit(b.body.id, 'A1-L')).status).toBe(409);
    expect((await fit(b.body.id, 'A7-LO')).status).toBe(400);
    expect((await c.api.post(`/api/v1/fleet/tyres/${a.body.id}/action`, { action: 'INSPECT', treadMm: 1.2 })).status).toBe(200);
    const board = await c.api.get('/api/v1/fleet/tyres');
    expect(board.status).toBe(200);
    expect(board.body.alerts.some((x: { code: string }) => x.code === 'BELOW_LEGAL')).toBe(true);
    expect(board.body.vehicles[0].positions.find((p: { position: string }) => p.position === 'A1-L').tyre.serial).toBe('TST000001');
    expect((await c.api.post(`/api/v1/fleet/tyres/${a.body.id}/action`, { action: 'REMOVE', odometerKm: 58_000 })).status).toBe(200);
    const hist = await c.api.get(`/api/v1/fleet/tyres/${a.body.id}/history`);
    expect(hist.body.length).toBeGreaterThanOrEqual(3);

    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.post(`/api/v1/fleet/tyres/${b.body.id}/action`, { action: 'INSPECT', treadMm: 9 })).status).toBe(404);
    expect((await other.api.get('/api/v1/fleet/tyres')).body.stock.some((t: { id: string }) => t.id === b.body.id)).toBe(false);
    // Someone else's truck cannot be used either.
    expect((await other.api.post('/api/v1/fleet/tyres', { serial: 'OTH000001', brand: 'CEAT', size: '10.00 R20', costMinor: 1 })).status).toBe(201);
    const ot = (await other.api.get('/api/v1/fleet/tyres')).body.stock[0];
    expect((await other.api.post(`/api/v1/fleet/tyres/${ot.id}/action`, { action: 'FIT', vehicleId: c.vehicles[0], position: 'A1-R' })).status).toBe(404);
  });
});
