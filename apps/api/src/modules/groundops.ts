// Ground operations:
//  • city truck no-entry register and an honest ETA (legal breaks, overnight rest, no-entry waits);
//  • shipper dock calendars with bookable slots — appointments feed the detention clock;
//  • tyre register: fit / rotate / inspect / retread / scrap, cost per km by brand, tread and rotation alerts.

import { ACTIVE_TRIP_STATES, dockSlots, entryCheck, honestPlan, istDay, roadKm, tyreAlerts, tyrePositions, vehicleClass, TYRE_RULES, type CityRestriction } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';

type Row = Record<string, any>;

// ---------------------------------------------------------------- city no-entry windows
export async function cityRules(sql: Sql): Promise<CityRestriction[]> {
  return (await sql.query<Row>(`SELECT * FROM intel.city_restrictions ORDER BY city`)).map((r) => ({
    id: r.id, placeCode: r.place_code, city: r.city, minGvwKg: Number(r.min_gvw_kg), windows: r.windows, days: r.days ? r.days.map(Number) : null, exempt: r.exempt, scope: r.scope, status: r.status, source: r.source,
    verifiedOn: r.verified_on ? (r.verified_on instanceof Date ? r.verified_on.toISOString().slice(0, 10) : String(r.verified_on)) : null,
  }));
}

export function entryForLoad(rules: CityRestriction[], vehicleClassCode: string, origin: string | null, dest: string | null, pickupAt: Date, transitMin: number) {
  const gvw = vehicleClass(vehicleClassCode).gvwKg;
  return {
    pickup: origin ? entryCheck(rules, origin, gvw, pickupAt) : null,
    drop: dest ? entryCheck(rules, dest, gvw, new Date(pickupAt.getTime() + transitMin * 60_000)) : null,
  };
}

// Honest ETA for a trip: from now and the truck's last position when it is moving, otherwise from the plan.
export async function tripPlan(sql: Sql, tripId: string, drivers: 1 | 2 = 1) {
  const t = await sql.one<Row>(`SELECT t.*, s.dest_code, s.origin_code FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id WHERE t.id = $1`, [tripId]);
  const cls = vehicleClass(t.load?.vehicleClass ?? 'MCV_22FT');
  const rules = await cityRules(sql);
  const moving = t.state === 'IN_TRANSIT' && t.last_lat !== null;
  const from = moving ? { lat: Number(t.last_lat), lon: Number(t.last_lon) } : { lat: Number(t.origin_lat), lon: Number(t.origin_lon) };
  const distanceKm = moving ? Math.round(roadKm(from, { lat: Number(t.dest_lat), lon: Number(t.dest_lon) })) : Number(t.distance_km);
  const departAt = moving ? new Date() : new Date(t.departed_at ?? t.planned_pickup_at);
  const plan = honestPlan({ departAt, distanceKm, avgSpeedKmh: cls.avgSpeedKmh, drivers, destination: { placeCode: t.dest_code, gvwKg: cls.gvwKg, rules } });
  const promised = t.planned_delivery_at ? new Date(t.planned_delivery_at) : null;
  return {
    ...plan,
    remainingKm: distanceKm,
    fromNow: moving,
    promisedAt: promised?.toISOString() ?? null,
    lateByMin: promised ? Math.max(0, Math.round((new Date(plan.arriveAt).getTime() - promised.getTime()) / 60_000)) : null,
    pickupEntry: !moving ? entryCheck(rules, t.origin_code, cls.gvwKg, new Date(t.planned_pickup_at)) : null,
  };
}

export async function saveCityRule(sql: Sql, actor: Actor, id: string | null, b: { placeCode: string; city: string; minGvwKg: number; windows: Array<{ from: string; to: string }>; days?: number[] | null; exempt?: string; scope?: string; status: string; source?: string; verifiedOn?: string }) {
  const vals = [b.placeCode, b.city, b.minGvwKg, JSON.stringify(b.windows), b.days ?? null, b.exempt ?? null, b.scope ?? null, b.status, b.source ?? null, b.verifiedOn ?? null];
  const row = id
    ? await sql.maybe<{ id: string }>(`UPDATE intel.city_restrictions SET place_code = $2, city = $3, min_gvw_kg = $4, windows = $5, days = $6, exempt = $7, scope = $8, status = $9, source = $10, verified_on = $11, updated_at = now() WHERE id = $1 RETURNING id`, [id, ...vals])
    : await sql.one<{ id: string }>(`INSERT INTO intel.city_restrictions (place_code, city, min_gvw_kg, windows, days, exempt, scope, status, source, verified_on) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`, vals);
  if (!row) throw notFound('Restriction');
  await audit(sql, actor, { action: id ? 'city_rule.update' : 'city_rule.create', entityType: 'city_restriction', entityId: row.id, data: b as Record<string, unknown> });
  return row;
}

// ---------------------------------------------------------------- docks & appointments
export async function createDock(sql: Sql, actor: Actor, b: { placeCode: string; name: string; address?: string; openFrom: string; openTo: string; slotMin?: number; bays?: number; handles?: string }) {
  const r = await sql.one<{ id: string }>(
    `INSERT INTO freight.docks (org_id, place_code, name, address, open_from, open_to, slot_min, bays, handles) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [actor.orgId, b.placeCode, b.name, b.address ?? null, b.openFrom, b.openTo, b.slotMin ?? 60, b.bays ?? 2, b.handles ?? 'BOTH'],
  );
  await audit(sql, actor, { action: 'dock.create', entityType: 'dock', entityId: r.id, data: b as Record<string, unknown> });
  return r;
}

const spec = (d: Row) => ({ openFrom: d.open_from, openTo: d.open_to, slotMin: Number(d.slot_min), bays: Number(d.bays) });

export async function dockDay(sql: Sql, dock: Row, day: string) {
  const slots = dockSlots(spec(dock), day);
  if (!slots.length) return [];
  const appts = await sql.query<Row>(
    `SELECT a.*, t.ref AS trip_ref, t.load->>'registrationNo' AS reg, c.name AS carrier FROM freight.dock_appointments a JOIN exec.trips t ON t.id = a.trip_id JOIN core.orgs c ON c.id = a.carrier_org_id
      WHERE a.dock_id = $1 AND a.status <> 'CANCELLED' AND a.slot_start >= $2 AND a.slot_start < $3 ORDER BY a.slot_start`,
    [dock.id, slots[0]!.start.toISOString(), slots[slots.length - 1]!.end.toISOString()],
  );
  return slots.map((s) => {
    const here = appts.filter((a) => new Date(a.slot_start).getTime() === s.start.getTime());
    return { start: s.start.toISOString(), end: s.end.toISOString(), bays: Number(dock.bays), free: Math.max(0, Number(dock.bays) - here.length), appointments: here };
  });
}

async function tripStopDock(sql: Sql, tripId: string, stop: 'PICKUP' | 'DROP') {
  const t = await sql.maybe<Row>(`SELECT t.*, s.origin_code, s.dest_code FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id WHERE t.id = $1`, [tripId]);
  if (!t) throw notFound('Trip');
  const place = stop === 'PICKUP' ? t.origin_code : t.dest_code;
  const dock = await sql.maybe<Row>(
    `SELECT * FROM freight.docks WHERE org_id = $1 AND place_code = $2 AND active AND handles IN ('BOTH', $3) ORDER BY created_at LIMIT 1`,
    [t.shipper_org_id, place, stop === 'PICKUP' ? 'LOADING' : 'UNLOADING'],
  );
  return { t, dock, place };
}

function assertParty(actor: Actor, t: Row) {
  if (actor.isPlatform) return;
  if (actor.orgId === t.carrier_org_id) {
    if (!actor.permissions.has('trip:dispatch') && actor.driverId !== t.driver_id) throw forbidden('Only dispatchers can book dock slots');
    return;
  }
  if (actor.orgId === t.shipper_org_id) return;
  throw notFound('Trip');
}

export async function tripSlots(sql: Sql, actor: Actor, tripId: string, stop: 'PICKUP' | 'DROP') {
  const { t, dock } = await tripStopDock(sql, tripId, stop);
  assertParty(actor, t);
  const current = await sql.maybe<Row>(`SELECT * FROM freight.dock_appointments WHERE trip_id = $1 AND stop = $2 AND status <> 'CANCELLED'`, [tripId, stop]);
  if (!dock) return { dock: null, appointment: current, days: [] };
  const anchor = new Date(stop === 'PICKUP' ? t.planned_pickup_at : t.eta_at ?? t.planned_delivery_at);
  const start = new Date(Math.max(Date.now(), anchor.getTime() - 12 * 3_600_000));
  const days = [];
  for (let i = 0; i < 3; i++) {
    const day = istDay(new Date(start.getTime() + i * 86_400_000));
    days.push({ day, slots: (await dockDay(sql, dock, day)).filter((s) => new Date(s.end).getTime() > Date.now()).map((s) => ({ start: s.start, end: s.end, free: s.free, bays: s.bays })) });
  }
  return { dock: { id: dock.id, name: dock.name, address: dock.address, openFrom: dock.open_from, openTo: dock.open_to, slotMin: dock.slot_min }, appointment: current, anchor: anchor.toISOString(), days };
}

export async function bookSlot(sql: Sql, actor: Actor, tripId: string, b: { stop: 'PICKUP' | 'DROP'; slotStart: string }) {
  const { t, dock } = await tripStopDock(sql, tripId, b.stop);
  assertParty(actor, t);
  if (!dock) throw badRequest('NO_DOCK', 'The shipper has not published a dock calendar for this stop');
  if (!ACTIVE_TRIP_STATES.includes(t.state) && t.state !== 'AWARDED_PENDING_COMPLIANCE' && t.state !== 'COMPLIANCE_HOLD') throw conflict('TRIP_CLOSED', 'Dock slots can only be booked for trips that have not been delivered');
  // Serialise bookings per dock so two carriers cannot take the last bay at once.
  await sql.query(`SELECT id FROM freight.docks WHERE id = $1 FOR UPDATE`, [dock.id]);
  const start = new Date(b.slotStart);
  const slot = dockSlots(spec(dock), istDay(start)).find((s) => s.start.getTime() === start.getTime());
  if (!slot) throw badRequest('BAD_SLOT', 'That time is not a slot at this dock');
  if (slot.end.getTime() <= Date.now()) throw badRequest('SLOT_PAST', 'That slot has already passed');
  const taken = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM freight.dock_appointments WHERE dock_id = $1 AND slot_start = $2 AND status <> 'CANCELLED' AND NOT (trip_id = $3 AND stop = $4)`, [dock.id, slot.start.toISOString(), tripId, b.stop]);
  if (taken.n >= Number(dock.bays)) throw conflict('SLOT_FULL', 'All bays are booked for that slot — pick another');
  await sql.query(`UPDATE freight.dock_appointments SET status = 'CANCELLED' WHERE trip_id = $1 AND stop = $2 AND status = 'BOOKED'`, [tripId, b.stop]);
  const row = await sql.one<{ id: string }>(
    `INSERT INTO freight.dock_appointments (dock_id, shipper_org_id, carrier_org_id, trip_id, stop, slot_start, slot_end, booked_by, booked_by_org_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [dock.id, t.shipper_org_id, t.carrier_org_id, tripId, b.stop, slot.start.toISOString(), slot.end.toISOString(), actor.userId, actor.orgId],
  );
  const other = actor.orgId === t.shipper_org_id ? t.carrier_org_id : t.shipper_org_id;
  await notifyOrg(sql, other, { template: 'dock.booked', title: `Dock slot booked · ${t.ref}`, body: `${dock.name}: ${slot.start.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} (${b.stop === 'PICKUP' ? 'loading' : 'unloading'})`, severity: 'INFO', link: `/trips/${tripId}` });
  await audit(sql, actor, { action: 'dock.book', entityType: 'dock_appointment', entityId: row.id, data: { tripId, stop: b.stop, slotStart: slot.start.toISOString() } });
  return { id: row.id, slotStart: slot.start.toISOString(), slotEnd: slot.end.toISOString(), dock: dock.name };
}

export async function cancelSlot(sql: Sql, actor: Actor, apptId: string) {
  const a = await sql.maybe<Row>(`SELECT a.*, t.driver_id FROM freight.dock_appointments a JOIN exec.trips t ON t.id = a.trip_id WHERE a.id = $1 FOR UPDATE`, [apptId]);
  if (!a) throw notFound('Appointment');
  assertParty(actor, a);
  if (a.status !== 'BOOKED') throw conflict('APPT_CLOSED', `This appointment is ${String(a.status).toLowerCase()}`);
  await sql.query(`UPDATE freight.dock_appointments SET status = 'CANCELLED' WHERE id = $1`, [apptId]);
  await audit(sql, actor, { action: 'dock.cancel', entityType: 'dock_appointment', entityId: apptId, data: {} });
  return { ok: true };
}

// Dock adherence per facility: how often carriers keep their slots.
export async function dockStats(sql: Sql, orgId: string) {
  return sql.one<Row>(
    `SELECT count(*) FILTER (WHERE status = 'COMPLETED')::int AS kept, count(*) FILTER (WHERE status = 'MISSED')::int AS missed, count(*) FILTER (WHERE status = 'BOOKED' AND slot_start > now())::int AS upcoming
       FROM freight.dock_appointments WHERE shipper_org_id = $1 OR carrier_org_id = $1`,
    [orgId],
  );
}

// ---------------------------------------------------------------- tyres
export async function tyreBoard(sql: Sql, orgId: string) {
  const vehicles = await sql.query<Row>(`SELECT id, registration_no, vehicle_class, odometer_km FROM fleet.vehicles WHERE org_id = $1 AND status <> 'REMOVED' ORDER BY registration_no`, [orgId]);
  const tyres = await sql.query<Row>(`SELECT t.*, v.odometer_km AS vehicle_odo FROM fleet.tyres t LEFT JOIN fleet.vehicles v ON v.id = t.vehicle_id WHERE t.org_id = $1 ORDER BY t.serial`, [orgId]);
  const enriched = tyres.map((t) => {
    const kmNow = t.status === 'FITTED' ? Math.max(0, Number(t.vehicle_odo) - Number(t.fitted_odo_km ?? t.vehicle_odo)) : 0;
    const kmOnTyre = Number(t.km_run) + kmNow;
    const kmSinceRotation = t.status === 'FITTED' ? Math.max(0, Number(t.vehicle_odo) - Number(t.rotated_odo_km ?? t.fitted_odo_km ?? t.vehicle_odo)) : 0;
    const spend = Number(t.cost_minor) + Number(t.retread_cost_minor);
    return {
      id: t.id, serial: t.serial, brand: t.brand, model: t.model, size: t.size, kind: t.kind, status: t.status, vehicleId: t.vehicle_id, position: t.position, treadMm: t.tread_mm === null ? null : Number(t.tread_mm), retreads: t.retreads,
      costMinor: spend, kmOnTyre, costPer1000KmMinor: kmOnTyre >= 500 ? Math.round((spend / kmOnTyre) * 1000) : null, lastInspectedAt: t.last_inspected_at, purchasedOn: t.purchased_on,
      alerts: t.status === 'FITTED' ? tyreAlerts({ tread_mm: t.tread_mm, km_on_tyre: kmOnTyre, km_since_rotation: kmSinceRotation, last_inspected_at: t.last_inspected_at, position: t.position, retreads: t.retreads }) : [],
    };
  });
  const byBrand = new Map<string, { brand: string; tyres: number; km: number; spend: number; scrapped: number }>();
  for (const t of enriched) {
    const b = byBrand.get(t.brand) ?? { brand: t.brand, tyres: 0, km: 0, spend: 0, scrapped: 0 };
    b.tyres++;
    b.km += t.kmOnTyre;
    b.spend += t.costMinor;
    if (t.status === 'SCRAPPED') b.scrapped++;
    byBrand.set(t.brand, b);
  }
  return {
    vehicles: vehicles.map((v) => {
      const cls = vehicleClass(v.vehicle_class);
      const positions = tyrePositions(cls.axles);
      return { id: v.id, regNo: v.registration_no, vehicleClass: cls.label, odometerKm: Number(v.odometer_km), positions: positions.map((p) => ({ position: p, tyre: enriched.find((t) => t.vehicleId === v.id && t.position === p && t.status === 'FITTED') ?? null })) };
    }),
    stock: enriched.filter((t) => t.status === 'IN_STOCK' || t.status === 'AT_RETREAD'),
    scrapped: enriched.filter((t) => t.status === 'SCRAPPED'),
    alerts: enriched.flatMap((t) => t.alerts.map((a) => ({ ...a, tyreId: t.id, serial: t.serial, vehicleId: t.vehicleId, position: t.position }))),
    brands: [...byBrand.values()].map((b) => ({ ...b, costPer1000KmMinor: b.km >= 1000 ? Math.round((b.spend / b.km) * 1000) : null })).sort((a, b) => (a.costPer1000KmMinor ?? 1e12) - (b.costPer1000KmMinor ?? 1e12)),
    rules: TYRE_RULES,
  };
}

export async function addTyre(sql: Sql, actor: Actor, b: { serial: string; brand: string; model?: string; size: string; kind?: 'NEW' | 'RETREAD'; costMinor: number; vendor?: string; purchasedOn?: string; treadMm?: number }) {
  const dup = await sql.maybe(`SELECT 1 FROM fleet.tyres WHERE org_id = $1 AND serial = $2`, [actor.orgId, b.serial.toUpperCase()]);
  if (dup) throw conflict('DUPLICATE_SERIAL', 'A tyre with this serial number is already registered');
  const r = await sql.one<{ id: string }>(
    `INSERT INTO fleet.tyres (org_id, serial, brand, model, size, kind, cost_minor, vendor, purchased_on, tread_mm) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::date, current_date), $10) RETURNING id`,
    [actor.orgId, b.serial.toUpperCase(), b.brand, b.model ?? null, b.size, b.kind ?? 'NEW', b.costMinor, b.vendor ?? null, b.purchasedOn ?? null, b.treadMm ?? TYRE_RULES.newTreadMm],
  );
  await sql.query(`INSERT INTO fleet.tyre_events (org_id, tyre_id, kind, cost_minor, tread_mm, by_user) VALUES ($1, $2, 'PURCHASE', $3, $4, $5)`, [actor.orgId, r.id, b.costMinor, b.treadMm ?? TYRE_RULES.newTreadMm, actor.userId]);
  return r;
}

type TyreAction = { action: 'FIT' | 'REMOVE' | 'ROTATE' | 'INSPECT' | 'RETREAD_OUT' | 'RETREAD_BACK' | 'SCRAP'; vehicleId?: string; position?: string; odometerKm?: number; treadMm?: number; pressurePsi?: number; costMinor?: number; note?: string };

export async function tyreAction(sql: Sql, actor: Actor, tyreId: string, b: TyreAction) {
  const t = await sql.maybe<Row>(`SELECT * FROM fleet.tyres WHERE id = $1 AND org_id = $2 FOR UPDATE`, [tyreId, actor.orgId]);
  if (!t) throw notFound('Tyre');
  const veh = async (id: string) => {
    const v = await sql.maybe<Row>(`SELECT id, vehicle_class, odometer_km FROM fleet.vehicles WHERE id = $1 AND org_id = $2`, [id, actor.orgId]);
    if (!v) throw notFound('Vehicle');
    return v;
  };
  const odoOf = (v: Row) => (b.odometerKm !== undefined ? Math.max(b.odometerKm, Number(v.odometer_km)) : Number(v.odometer_km));
  const runSoFar = async () => {
    if (t.status !== 'FITTED') return 0;
    const v = await veh(t.vehicle_id);
    return Math.max(0, odoOf(v) - Number(t.fitted_odo_km ?? v.odometer_km));
  };
  const freePos = async (vehicleId: string, position: string) => {
    const v = await veh(vehicleId);
    if (!tyrePositions(vehicleClass(v.vehicle_class).axles).includes(position)) throw badRequest('BAD_POSITION', `Position ${position} does not exist on this truck`);
    const taken = await sql.maybe(`SELECT serial FROM fleet.tyres WHERE vehicle_id = $1 AND position = $2 AND status = 'FITTED' AND id <> $3`, [vehicleId, position, tyreId]);
    if (taken) throw conflict('POSITION_TAKEN', 'Another tyre is fitted at that position — remove it first');
    return v;
  };
  if (b.odometerKm !== undefined && (b.vehicleId || t.vehicle_id)) await sql.query(`UPDATE fleet.vehicles SET odometer_km = greatest(odometer_km, $2) WHERE id = $1`, [b.vehicleId ?? t.vehicle_id, b.odometerKm]);
  switch (b.action) {
    case 'FIT': {
      if (t.status !== 'IN_STOCK') throw conflict('TYRE_NOT_IN_STOCK', 'Only tyres in stock can be fitted');
      if (!b.vehicleId || !b.position) throw badRequest('POSITION_REQUIRED', 'Choose the truck and wheel position');
      const v = await freePos(b.vehicleId, b.position);
      await sql.query(`UPDATE fleet.tyres SET status = 'FITTED', vehicle_id = $2, position = $3, fitted_odo_km = $4, rotated_odo_km = $4 WHERE id = $1`, [tyreId, b.vehicleId, b.position, odoOf(v)]);
      break;
    }
    case 'ROTATE': {
      if (t.status !== 'FITTED' || !b.position) throw badRequest('POSITION_REQUIRED', 'A fitted tyre and its new position are needed');
      const v = await freePos(t.vehicle_id, b.position);
      await sql.query(`UPDATE fleet.tyres SET position = $2, rotated_odo_km = $3 WHERE id = $1`, [tyreId, b.position, odoOf(v)]);
      break;
    }
    case 'REMOVE': {
      if (t.status !== 'FITTED') throw conflict('TYRE_NOT_FITTED', 'This tyre is not fitted');
      await sql.query(`UPDATE fleet.tyres SET status = 'IN_STOCK', km_run = km_run + $2, vehicle_id = NULL, position = NULL, fitted_odo_km = NULL, rotated_odo_km = NULL WHERE id = $1`, [tyreId, await runSoFar()]);
      break;
    }
    case 'INSPECT': {
      if (b.treadMm === undefined) throw badRequest('TREAD_REQUIRED', 'Enter the measured tread depth');
      break;
    }
    case 'RETREAD_OUT': {
      if (t.status === 'FITTED' || t.status === 'SCRAPPED') throw conflict('REMOVE_FIRST', 'Remove the tyre from the truck before sending it for retreading');
      if (Number(t.retreads) >= TYRE_RULES.maxRetreads) throw conflict('RETREAD_LIMIT', `This casing has been retreaded ${t.retreads} times — scrap it`);
      await sql.query(`UPDATE fleet.tyres SET status = 'AT_RETREAD' WHERE id = $1`, [tyreId]);
      break;
    }
    case 'RETREAD_BACK': {
      if (t.status !== 'AT_RETREAD') throw conflict('NOT_AT_RETREAD', 'This tyre is not at the retreader');
      await sql.query(`UPDATE fleet.tyres SET status = 'IN_STOCK', retreads = retreads + 1, retread_cost_minor = retread_cost_minor + $2, tread_mm = $3 WHERE id = $1`, [tyreId, b.costMinor ?? 0, b.treadMm ?? 12]);
      break;
    }
    case 'SCRAP': {
      const run = await runSoFar();
      await sql.query(`UPDATE fleet.tyres SET status = 'SCRAPPED', km_run = km_run + $2, vehicle_id = NULL, position = NULL, fitted_odo_km = NULL, rotated_odo_km = NULL, scrap_reason = $3 WHERE id = $1`, [tyreId, run, b.note ?? null]);
      break;
    }
  }
  if (b.treadMm !== undefined && b.action !== 'RETREAD_BACK') await sql.query(`UPDATE fleet.tyres SET tread_mm = $2, last_inspected_at = now() WHERE id = $1`, [tyreId, b.treadMm]);
  else if (b.action === 'INSPECT') await sql.query(`UPDATE fleet.tyres SET last_inspected_at = now() WHERE id = $1`, [tyreId]);
  await sql.query(
    `INSERT INTO fleet.tyre_events (org_id, tyre_id, kind, vehicle_id, position, odometer_km, tread_mm, pressure_psi, cost_minor, note, by_user) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [actor.orgId, tyreId, b.action, b.vehicleId ?? t.vehicle_id ?? null, b.position ?? t.position ?? null, b.odometerKm ?? null, b.treadMm ?? null, b.pressurePsi ?? null, b.costMinor ?? null, b.note ?? null, actor.userId],
  );
  return { ok: true };
}

export async function tyreHistory(sql: Sql, orgId: string, tyreId: string) {
  return sql.query<Row>(`SELECT e.*, v.registration_no FROM fleet.tyre_events e LEFT JOIN fleet.vehicles v ON v.id = e.vehicle_id WHERE e.tyre_id = $1 AND e.org_id = $2 ORDER BY e.at DESC`, [tyreId, orgId]);
}
