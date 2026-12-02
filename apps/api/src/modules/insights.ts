// Ground-level economics & safety:
//  • dock dwell → detention claims with shipper accept/dispute, and a facility wait-time scorecard;
//  • truck P&L from real money (payouts, tolls, fuel logs, expenses, driver pay, fines) and load profitability;
//  • state diesel prices, refuel planning and fuel-consumption anomaly checks;
//  • checkpoint / GST interception log with alerts and hotspot intelligence;
//  • driver fatigue guard from telemetry against Motor Transport Workers Act limits.

import { ACTIVE_TRIP_STATES, GST_INTERCEPTION_GUIDE, appointmentAdjust, costPerKm, defaultCostProfile, detentionCharge, detentionDayRateMinor, drivingFromPings, fatigueAssessment, fixedPerMonthMinor, haversineKm, loadProfit, nearestPlace, refuelPlan, roadKm, vehicleClass, DETENTION_DEFAULTS, type FuelPrice, type TruckCostProfile } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { enqueue } from '../platform/jobs.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { raiseException } from './exec.ts';
import { issueDifferentialNotes } from './settlement.ts';

type Row = Record<string, any>;
const day = 86_400_000;

// ---------------------------------------------------------------- truck cost profiles
export function rowToProfile(r: Row): TruckCostProfile {
  return { emiMinorMonth: Number(r.emi_minor_month), insuranceMinorYear: Number(r.insurance_minor_year), permitTaxMinorYear: Number(r.permit_tax_minor_year), driverSalaryMinorMonth: Number(r.driver_salary_minor_month), maintenancePerKmMinor: Number(r.maintenance_per_km_minor), tyrePerKmMinor: Number(r.tyre_per_km_minor), mileageKmpl: Number(r.mileage_kmpl), dieselPerLitreMinor: Number(r.diesel_per_litre_minor), targetKmMonth: Number(r.target_km_month) };
}

export async function profilesFor(sql: Sql, orgId: string): Promise<Map<string, { profile: TruckCostProfile; custom: boolean; cls: ReturnType<typeof vehicleClass>; regNo: string }>> {
  const vs = await sql.query<Row>(`SELECT v.id, v.registration_no, v.vehicle_class, c.* FROM fleet.vehicles v LEFT JOIN fleet.vehicle_costs c ON c.vehicle_id = v.id WHERE v.org_id = $1 AND v.status <> 'REMOVED'`, [orgId]);
  const m = new Map();
  for (const v of vs) {
    const cls = vehicleClass(v.vehicle_class);
    m.set(v.id, { profile: v.emi_minor_month !== null && v.emi_minor_month !== undefined ? rowToProfile(v) : defaultCostProfile(cls), custom: v.emi_minor_month !== null && v.emi_minor_month !== undefined, cls, regNo: v.registration_no });
  }
  return m;
}

export async function saveProfile(sql: Sql, actor: Actor, vehicleId: string, p: TruckCostProfile) {
  const v = await sql.maybe<{ org_id: string }>(`SELECT org_id FROM fleet.vehicles WHERE id = $1`, [vehicleId]);
  if (!v || v.org_id !== actor.orgId) throw notFound('Vehicle');
  await sql.query(
    `INSERT INTO fleet.vehicle_costs (vehicle_id, org_id, emi_minor_month, insurance_minor_year, permit_tax_minor_year, driver_salary_minor_month, maintenance_per_km_minor, tyre_per_km_minor, mileage_kmpl, diesel_per_litre_minor, target_km_month)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (vehicle_id) DO UPDATE SET emi_minor_month = EXCLUDED.emi_minor_month, insurance_minor_year = EXCLUDED.insurance_minor_year, permit_tax_minor_year = EXCLUDED.permit_tax_minor_year, driver_salary_minor_month = EXCLUDED.driver_salary_minor_month,
       maintenance_per_km_minor = EXCLUDED.maintenance_per_km_minor, tyre_per_km_minor = EXCLUDED.tyre_per_km_minor, mileage_kmpl = EXCLUDED.mileage_kmpl, diesel_per_litre_minor = EXCLUDED.diesel_per_litre_minor, target_km_month = EXCLUDED.target_km_month, updated_at = now()`,
    [vehicleId, actor.orgId, p.emiMinorMonth, p.insuranceMinorYear, p.permitTaxMinorYear, p.driverSalaryMinorMonth, p.maintenancePerKmMinor, p.tyrePerKmMinor, p.mileageKmpl, p.dieselPerLitreMinor, p.targetKmMonth],
  );
  await audit(sql, actor, { action: 'fleet.cost_profile', entityType: 'vehicle', entityId: vehicleId });
}

// ---------------------------------------------------------------- truck & trip P&L (carrier's real money)
export async function truckEconomics(sql: Sql, orgId: string, days = 30) {
  const profiles = await profilesFor(sql, orgId);
  const since = new Date(Date.now() - days * day).toISOString();
  const trips = await sql.query<Row>(
    `SELECT t.id, t.ref, t.vehicle_id, t.state, t.distance_km, t.origin_lat, t.origin_lon, t.dest_lat, t.dest_lon, coalesce(t.started_at, t.planned_pickup_at) AS started, coalesce(t.delivered_at, t.planned_delivery_at) AS ended,
            t.load->'origin'->>'name' AS origin_name, t.load->'destination'->>'name' AS dest_name,
            (SELECT e.amount_minor FROM freight.envelopes e WHERE e.trip_id = t.id AND e.leg = 'PLATFORM_CARRIER') AS freight,
            (SELECT coalesce(sum(a.amount_minor), 0) FROM freight.envelope_amendments a JOIN freight.envelopes e ON e.id = a.envelope_id WHERE a.trip_id = t.id AND e.leg = 'PLATFORM_CARRIER' AND a.status = 'APPROVED') AS amendments,
            (SELECT coalesce(sum(x.amount_minor), 0) FROM toll.transactions x WHERE x.trip_id = t.id AND x.status <> 'REFUNDED') AS tolls,
            (SELECT coalesce(sum(f.amount_minor), 0) FROM fleet.fuel_logs f WHERE f.trip_id = t.id) AS fuel_logged,
            (SELECT coalesce(sum(x.amount_minor), 0) FROM care.expenses x WHERE x.trip_id = t.id AND x.status <> 'REJECTED' AND x.category NOT IN ('FUEL','TOLL')) AS expenses,
            (SELECT coalesce(sum(x.amount_minor), 0) FROM care.earnings x WHERE x.trip_id = t.id AND x.kind IN ('BATA','INCENTIVE','TRIP_PAY')) AS driver_pay,
            (SELECT coalesce(sum(x.amount_minor), 0) FROM compliance.challans x WHERE x.trip_id = t.id AND NOT x.recover_from_driver) AS fines
       FROM exec.trips t WHERE t.carrier_org_id = $1 AND coalesce(t.started_at, t.planned_pickup_at) > $2 AND t.state NOT IN ('CANCELLED','CANCELLED_ABORTED','AWARDED_PENDING_COMPLIANCE')
      ORDER BY t.vehicle_id, coalesce(t.started_at, t.planned_pickup_at)`,
    [orgId, since],
  );
  const perTrip: Row[] = [];
  const perTruck = new Map<string, Row>();
  const prevByVehicle = new Map<string, Row>();
  for (const t of trips) {
    const pr = profiles.get(t.vehicle_id);
    if (!pr) continue;
    const c = costPerKm(pr.profile, pr.cls);
    const prev = prevByVehicle.get(t.vehicle_id);
    // Empty running is only inferred between back-to-back FleetMatch trips; a longer gap usually means the truck
    // carried a load found elsewhere, which this view cannot see.
    const gapDays = prev ? (new Date(t.started).getTime() - new Date(prev.ended).getTime()) / day : Infinity;
    const emptyKm = prev && gapDays <= 3 ? Math.round(roadKm({ lat: prev.dest_lat, lon: prev.dest_lon }, { lat: t.origin_lat, lon: t.origin_lon })) : 0;
    prevByVehicle.set(t.vehicle_id, t);
    const km = Number(t.distance_km) + emptyKm;
    const fuel = Number(t.fuel_logged) > 0 ? Number(t.fuel_logged) : c.fuel * km;
    const tolls = Number(t.tolls) > 0 ? Number(t.tolls) : c.tolls * Number(t.distance_km);
    const tripDays = Math.max(0.5, (new Date(t.ended).getTime() - new Date(t.started).getTime()) / day);
    const fixed = Math.round((fixedPerMonthMinor(pr.profile) / 30) * tripDays);
    const wear = (c.maintenance + c.tyres) * km;
    const revenue = Number(t.freight ?? 0) + Number(t.amendments);
    const cost = fuel + tolls + wear + fixed + Number(t.expenses) + Number(t.driver_pay) + Number(t.fines);
    const row = { tripId: t.id, ref: t.ref, vehicleId: t.vehicle_id, regNo: pr.regNo, lane: `${t.origin_name} → ${t.dest_name}`, state: t.state, loadedKm: Number(t.distance_km), emptyKm, revenueMinor: revenue, costs: { fuel, fuelActual: Number(t.fuel_logged) > 0, tolls, tollsActual: Number(t.tolls) > 0, wear, fixed, expenses: Number(t.expenses), driverPay: Number(t.driver_pay), fines: Number(t.fines) }, costMinor: cost, profitMinor: revenue - cost, perKmMinor: km ? Math.round(revenue / km) : 0, costPerKmMinor: km ? Math.round(cost / km) : 0 };
    perTrip.push(row);
    const agg = perTruck.get(t.vehicle_id) ?? { vehicleId: t.vehicle_id, regNo: pr.regNo, vehicleClass: pr.cls.label, customCosts: pr.custom, trips: 0, loadedKm: 0, emptyKm: 0, revenueMinor: 0, costMinor: 0, profitMinor: 0, breakEvenPerKmMinor: c.total };
    agg.trips++;
    agg.loadedKm += row.loadedKm;
    agg.emptyKm += emptyKm;
    agg.revenueMinor += revenue;
    agg.costMinor += cost;
    agg.profitMinor += revenue - cost;
    perTruck.set(t.vehicle_id, agg);
  }
  // Trucks with no trips still carry fixed costs.
  for (const [id, pr] of profiles) {
    if (!perTruck.has(id)) perTruck.set(id, { vehicleId: id, regNo: pr.regNo, vehicleClass: pr.cls.label, customCosts: pr.custom, trips: 0, loadedKm: 0, emptyKm: 0, revenueMinor: 0, costMinor: Math.round((fixedPerMonthMinor(pr.profile) / 30) * days), profitMinor: -Math.round((fixedPerMonthMinor(pr.profile) / 30) * days), breakEvenPerKmMinor: costPerKm(pr.profile, pr.cls).total });
  }
  const trucks: Row[] = [...perTruck.values()].map((t): Row => ({ ...t, utilisationPct: Math.round(((t.loadedKm + t.emptyKm) / ((profiles.get(t.vehicleId)?.profile.targetKmMonth ?? 8000) * (days / 30))) * 100), emptyPct: t.loadedKm + t.emptyKm ? Math.round((t.emptyKm / (t.loadedKm + t.emptyKm)) * 100) : 0, marginPct: t.revenueMinor ? Math.round((t.profitMinor / t.revenueMinor) * 1000) / 10 : null }));
  const totals = trucks.reduce((s, t) => ({ revenueMinor: s.revenueMinor + t.revenueMinor, costMinor: s.costMinor + t.costMinor, profitMinor: s.profitMinor + t.profitMinor, loadedKm: s.loadedKm + t.loadedKm, emptyKm: s.emptyKm + t.emptyKm }), { revenueMinor: 0, costMinor: 0, profitMinor: 0, loadedKm: 0, emptyKm: 0 });
  return { days, totals, trucks: trucks.sort((a, b) => a.profitMinor - b.profitMinor), trips: perTrip.reverse(), profiles: [...profiles.entries()].map(([id, p]) => ({ vehicleId: id, regNo: p.regNo, vehicleClass: p.cls.code, custom: p.custom, profile: p.profile, perKm: costPerKm(p.profile, p.cls) })) };
}

export function profitForLoad(profiles: Awaited<ReturnType<typeof profilesFor>>, vehicleId: string | null | undefined, payoutMinor: number, distanceKm: number, emptyKm: number | null) {
  if (!vehicleId) return null;
  const p = profiles.get(vehicleId);
  if (!p) return null;
  return { vehicleId, regNo: p.regNo, customCosts: p.custom, ...loadProfit(payoutMinor, distanceKm, emptyKm ?? 0, p.profile, p.cls) };
}

// ---------------------------------------------------------------- dock dwell & detention
async function stopTimes(sql: Sql, tripId: string) {
  const ev = await sql.query<{ at: Date; to_state: string }>(`SELECT at, to_state FROM exec.trip_events WHERE trip_id = $1 AND kind = 'STATE_CHANGE' ORDER BY at`, [tripId]);
  const first = (s: string[]) => ev.find((e) => s.includes(e.to_state))?.at ?? null;
  // Trip timestamps are authoritative; the event log fills gaps (e.g. trips migrated without them).
  const t = await sql.one<{ arrived_pickup_at: Date | null; departed_at: Date | null; arrived_delivery_at: Date | null; delivered_at: Date | null }>(`SELECT arrived_pickup_at, departed_at, arrived_delivery_at, delivered_at FROM exec.trips WHERE id = $1`, [tripId]);
  return { pickupIn: t.arrived_pickup_at ?? first(['AT_PICKUP_LOADING']), pickupOut: t.departed_at ?? first(['IN_TRANSIT']), dropIn: t.arrived_delivery_at ?? first(['UNLOADING_DOCK']), dropOut: t.delivered_at ?? first(['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION']) };
}

export async function scanDetention(): Promise<number> {
  return S.db.system(async (sql) => {
    const trips = await sql.query<Row>(
      `SELECT t.id, t.ref, t.shipper_org_id, t.carrier_org_id, t.load, s.origin_code, s.dest_code, o.settings AS shipper_settings
         FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id JOIN core.orgs o ON o.id = t.shipper_org_id
        WHERE t.state IN ('DELIVERED_CLEAN','DELIVERED_EXCEPTION','AUDITED_3WAY','SETTLED','DISPUTED_HOLD') AND t.delivered_at > now() - interval '60 days'
          AND NOT EXISTS (SELECT 1 FROM freight.detention_claims d WHERE d.trip_id = t.id AND d.stop = 'DROP') LIMIT 300`,
    );
    let n = 0;
    for (const t of trips) {
      const st = await stopTimes(sql, t.id);
      const cls = vehicleClass(t.load?.vehicleClass ?? 'MCV_22FT');
      const free = Number(t.shipper_settings?.detentionFreeHours ?? DETENTION_DEFAULTS.freeHours);
      const rate = detentionDayRateMinor(cls);
      for (const [stop, a, b, place, facility] of [['PICKUP', st.pickupIn, st.pickupOut, t.origin_code, t.load?.origin?.name], ['DROP', st.dropIn, st.dropOut, t.dest_code, t.load?.destination?.name]] as const) {
        if (!a || !b) continue;
        // With a dock appointment, the clock starts at the slot (early arrival is the carrier's choice) and a
        // truck that misses its slot by more than the grace period forfeits detention for that stop.
        const appt = await sql.maybe<Row>(`SELECT * FROM freight.dock_appointments WHERE trip_id = $1 AND stop = $2 AND status <> 'CANCELLED'`, [t.id, stop]);
        const adj = appt ? appointmentAdjust(new Date(a), new Date(appt.slot_start), new Date(appt.slot_end)) : null;
        if (appt) await sql.query(`UPDATE freight.dock_appointments SET status = $2, arrived_at = $3, late_min = $4 WHERE id = $1`, [appt.id, adj!.missed ? 'MISSED' : 'COMPLETED', a, adj!.lateMin]);
        const c = detentionCharge(adj ? adj.clockFrom : a, b, free, rate);
        const forfeited = !!adj?.missed && c.amountMinor > 0;
        const status = c.amountMinor === 0 || forfeited ? 'NO_CHARGE' : t.shipper_settings?.autoAcceptDetention ? 'ACCEPTED' : 'PROPOSED';
        const note = forfeited ? `Truck arrived ${Math.round(adj!.lateMin / 6) / 10} h after its dock slot — detention forfeited` : adj ? 'Clock started at the booked dock slot' : null;
        const ins = await sql.maybe<{ id: string }>(
          `INSERT INTO freight.detention_claims (trip_id, shipper_org_id, carrier_org_id, stop, place_code, facility, arrived_at, released_at, dwell_min, free_min, billable_min, day_rate_minor, amount_minor, status, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT (trip_id, stop) DO NOTHING RETURNING id`,
          [t.id, t.shipper_org_id, t.carrier_org_id, stop, place, facility ?? null, a, b, c.dwellMin, c.freeMin, c.billableMin, rate, forfeited ? 0 : c.amountMinor, status, note],
        );
        if (!ins) continue;
        n++;
        if (status === 'ACCEPTED') await applyDetention(sql, ins.id, null);
        if (status === 'PROPOSED') {
          await notifyOrg(sql, t.shipper_org_id, { template: 'detention.proposed', title: `Detention ₹${Math.round(c.amountMinor / 100).toLocaleString('en-IN')} on ${t.ref}`, body: `Truck waited ${Math.round(c.dwellMin / 6) / 10} h at ${stop === 'PICKUP' ? 'loading' : 'unloading'} (${free} h free). Accept or dispute.`, severity: 'WARNING', link: '/detention' }, ['OWNER', 'ADMIN', 'FINANCE', 'DISPATCHER']);
          await notifyOrg(sql, t.carrier_org_id, { template: 'detention.raised', title: `Detention claim raised on ${t.ref}`, body: `${Math.round(c.billableMin / 6) / 10} billable hours · ₹${Math.round(c.amountMinor / 100).toLocaleString('en-IN')}`, severity: 'INFO', link: '/detention' });
        }
      }
    }
    return n;
  });
}

async function applyDetention(sql: Sql, claimId: string, userId: string | null) {
  const d = await sql.one<Row>(`SELECT * FROM freight.detention_claims WHERE id = $1`, [claimId]);
  for (const leg of ['SHIPPER_PLATFORM', 'PLATFORM_CARRIER'] as const) {
    const env = await sql.one<Row>(`SELECT id, payer_org_id, payee_org_id FROM freight.envelopes WHERE trip_id = $1 AND leg = $2`, [d.trip_id, leg]);
    await sql.query(`INSERT INTO freight.envelope_amendments (envelope_id, trip_id, payer_org_id, payee_org_id, kind, amount_minor, reason, status, proposed_by_org_id, decided_by, decided_at) VALUES ($1, $2, $3, $4, 'DETENTION', $5, $6, 'APPROVED', $7, $8, now())`, [env.id, d.trip_id, env.payer_org_id, env.payee_org_id, Number(d.amount_minor), `Detention at ${d.stop === 'PICKUP' ? 'loading' : 'unloading'}: ${Math.round(d.billable_min / 6) / 10} h beyond ${Math.round(d.free_min / 60)} h free`, d.carrier_org_id, userId]);
  }
  const settled = await sql.maybe(`SELECT 1 FROM ledger.entries WHERE idempotency_key = $1`, [`settle:${d.trip_id}`]);
  if (settled) {
    // Settled trips get debit notes on both legs; paid invoices are never edited.
    const t = await sql.one<{ id: string; shipment_id: string }>(`SELECT id, shipment_id FROM exec.trips WHERE id = $1`, [d.trip_id]);
    await issueDifferentialNotes(sql, t, Number(d.amount_minor), `Detention at ${d.stop === 'PICKUP' ? 'loading' : 'unloading'} (${d.facility ?? d.place_code ?? 'facility'}): ${Math.round(d.billable_min / 6) / 10} h beyond free time`);
    return;
  }
  // Unpaid invoices are re-issued with the detention line; nothing already paid is edited.
  await sql.query(`UPDATE ledger.invoices SET status = 'CANCELLED' WHERE trip_id = $1 AND kind IN ('FREIGHT','CARRIER_BILL') AND status <> 'PAID'`, [d.trip_id]);
  await enqueue(sql, 'settlement.reissue', { tripId: d.trip_id }, { dedupeKey: `reissue:${d.trip_id}` });
}

export async function decideDetention(sql: Sql, actor: Actor, claimId: string, b: { action: 'ACCEPT' | 'DISPUTE' | 'WAIVE'; note?: string }) {
  const d = await sql.maybe<Row>(`SELECT * FROM freight.detention_claims WHERE id = $1 FOR UPDATE`, [claimId]);
  if (!d) throw notFound('Detention claim');
  if (d.status !== 'PROPOSED') throw conflict('CLAIM_DECIDED', `This claim is already ${String(d.status).toLowerCase().replace('_', ' ')}`);
  const isShipper = actor.orgId === d.shipper_org_id || actor.isPlatform;
  const isCarrier = actor.orgId === d.carrier_org_id;
  if ((b.action === 'ACCEPT' || b.action === 'DISPUTE') && !isShipper) throw forbidden('Only the shipper can accept or dispute detention');
  if (b.action === 'WAIVE' && !isCarrier && !actor.isPlatform) throw forbidden('Only the carrier can waive its detention claim');
  if (b.action === 'DISPUTE' && (!b.note || b.note.length < 5)) throw badRequest('REASON_REQUIRED', 'Say why you dispute the waiting time');
  if (b.action === 'ACCEPT') await applyDetention(sql, claimId, actor.userId);
  const status = b.action === 'ACCEPT' ? 'ACCEPTED' : b.action === 'DISPUTE' ? 'DISPUTED' : 'WAIVED';
  await sql.query(`UPDATE freight.detention_claims SET status = $2, decided_by = $3, decided_at = now(), note = coalesce($4, note) WHERE id = $1`, [claimId, status, actor.userId, b.note ?? null]);
  await notifyOrg(sql, isCarrier ? d.shipper_org_id : d.carrier_org_id, { template: 'detention.decided', title: `Detention claim ${status.toLowerCase()}`, body: b.note ?? `₹${Math.round(Number(d.amount_minor) / 100).toLocaleString('en-IN')}`, severity: status === 'DISPUTED' ? 'WARNING' : 'INFO', link: '/detention' });
  await audit(sql, actor, { action: `detention.${status.toLowerCase()}`, entityType: 'detention_claim', entityId: claimId, data: { amountMinor: Number(d.amount_minor) } });
  return { status };
}

// Facility scorecard: how long trucks wait at each shipper's loading/unloading point (network-wide, factual).
export async function facilityScores(sql: Sql, filter: { shipperOrgId?: string | null } = {}) {
  return sql.query<Row>(
    `SELECT d.shipper_org_id, o.name AS shipper, d.stop, d.place_code, max(d.facility) AS facility, count(*)::int AS visits,
            round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d.dwell_min))::int AS median_dwell_min, round(avg(d.dwell_min))::int AS avg_dwell_min,
            round(100.0 * count(*) FILTER (WHERE d.billable_min > 0) / count(*))::int AS over_free_pct, coalesce(sum(d.amount_minor) FILTER (WHERE d.status = 'ACCEPTED'), 0)::bigint AS detention_paid
       FROM freight.detention_claims d JOIN core.orgs o ON o.id = d.shipper_org_id
      WHERE ($1::uuid IS NULL OR d.shipper_org_id = $1) AND d.created_at > now() - interval '180 days'
      GROUP BY d.shipper_org_id, o.name, d.stop, d.place_code HAVING count(*) >= 2 ORDER BY median_dwell_min DESC`,
    [filter.shipperOrgId ?? null],
  );
}

// ---------------------------------------------------------------- fuel
export async function fuelPrices(sql: Sql): Promise<FuelPrice[]> {
  return (await sql.query<Row>(`SELECT state, per_litre_minor, as_of, source FROM intel.fuel_prices ORDER BY per_litre_minor`)).map((r) => ({ state: r.state, perLitreMinor: Number(r.per_litre_minor), asOf: String(r.as_of instanceof Date ? r.as_of.toISOString().slice(0, 10) : r.as_of), source: r.source }));
}

export async function refuelForTrip(sql: Sql, trip: Row) {
  const prices = await fuelPrices(sql);
  const cls = vehicleClass(trip.load?.vehicleClass ?? 'MCV_22FT');
  const fallback = prices.length ? Math.round(prices.reduce((s, p) => s + p.perLitreMinor, 0) / prices.length) : 96_00;
  return refuelPlan({ lat: trip.origin_lat, lon: trip.origin_lon }, { lat: trip.dest_lat, lon: trip.dest_lon }, Number(trip.distance_km), cls, prices, fallback);
}

// Achieved mileage from fuel logs (odometer span ÷ litres) against the class benchmark.
export async function fuelAnomalies(sql: Sql, orgId: string) {
  const rows = await sql.query<Row>(
    `SELECT v.id, v.registration_no, v.vehicle_class, count(f.id)::int AS fills, coalesce(sum(f.litres), 0)::float AS litres, coalesce(sum(f.amount_minor), 0)::bigint AS spend, max(f.odometer_km) - min(f.odometer_km) AS km_span,
            (SELECT f2.litres FROM fleet.fuel_logs f2 WHERE f2.vehicle_id = v.id AND f2.filled_at > now() - interval '30 days' ORDER BY f2.odometer_km ASC LIMIT 1)::float AS first_fill
       FROM fleet.vehicles v JOIN fleet.fuel_logs f ON f.vehicle_id = v.id AND f.filled_at > now() - interval '30 days'
      WHERE v.org_id = $1 GROUP BY v.id`,
    [orgId],
  );
  const profiles = await profilesFor(sql, orgId);
  return rows.map((r) => {
    const cls = vehicleClass(r.vehicle_class);
    const benchmark = profiles.get(r.id)?.profile.mileageKmpl ?? cls.mileageKmpl;
    // The first fill's litres were burned before the window started.
    const litresUsed = Math.max(0, Number(r.litres) - Number(r.first_fill ?? 0));
    const achieved = litresUsed > 0 && r.km_span > 0 ? Math.round((Number(r.km_span) / litresUsed) * 100) / 100 : null;
    const deviation = achieved ? Math.round(((achieved - benchmark) / benchmark) * 1000) / 10 : null;
    const excessLitres = achieved && deviation !== null && deviation < 0 ? Math.round(litresUsed - Number(r.km_span) / benchmark) : 0;
    return { vehicleId: r.id, regNo: r.registration_no, fills: r.fills, litres: Math.round(Number(r.litres)), spendMinor: Number(r.spend), kmSpan: Number(r.km_span), achievedKmpl: achieved, benchmarkKmpl: benchmark, deviationPct: deviation, excessLitres, flag: deviation !== null && deviation < -15 ? 'CHECK_PILFERAGE_OR_LEAK' : deviation !== null && deviation < -8 ? 'WATCH' : r.fills < 2 ? 'NOT_ENOUGH_DATA' : 'OK' };
  });
}

// ---------------------------------------------------------------- checkpoints & GST interceptions
export async function startCheckpoint(sql: Sql, actor: Actor, b: { kind: string; lat?: number; lon?: number; note?: string }) {
  if (!actor.driverId && !actor.permissions.has('trip:dispatch')) throw forbidden('Only drivers and dispatchers record checkpoint stops');
  const trip = actor.driverId ? await sql.maybe<Row>(`SELECT * FROM exec.trips WHERE driver_id = $1 AND state = ANY($2) ORDER BY planned_pickup_at LIMIT 1`, [actor.driverId, ACTIVE_TRIP_STATES]) : null;
  const pos = b.lat !== undefined && b.lon !== undefined ? { lat: b.lat, lon: b.lon } : trip?.last_lat ? { lat: trip.last_lat, lon: trip.last_lon } : null;
  const place = pos ? nearestPlace(pos) : null;
  const open = await sql.maybe(`SELECT 1 FROM exec.checkpoint_stops WHERE org_id = $1 AND ended_at IS NULL AND ($2::uuid IS NULL OR driver_id = $2)`, [actor.orgId, actor.driverId]);
  if (open) throw conflict('STOP_OPEN', 'Finish the current stop first');
  const row = await sql.one<{ id: string }>(
    `INSERT INTO exec.checkpoint_stops (org_id, trip_id, driver_id, vehicle_id, kind, started_at, lat, lon, place, state, note) VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8, $9, $10) RETURNING id`,
    [actor.orgId, trip?.id ?? null, actor.driverId, trip?.vehicle_id ?? null, b.kind, pos?.lat ?? null, pos?.lon ?? null, place && place.km < 60 ? `near ${place.place.name}` : null, place?.place.state ?? null, b.note ?? null],
  );
  if (b.kind === 'GST_MOBILE_SQUAD' && trip) {
    await raiseException(sql, trip.id, { kind: 'GST_INTERCEPTION', severity: 'HIGH', title: 'GST mobile squad stopped the truck — keep e-way bill and invoice ready', lat: pos?.lat, lon: pos?.lon, detail: { stopId: row.id, guide: GST_INTERCEPTION_GUIDE } });
    await notifyOrg(sql, trip.shipper_org_id, { template: 'gst.interception', title: `GST check on ${trip.ref}`, body: 'A GST officer has stopped the truck. Make sure the invoice and e-way bill match the goods; the officer may issue MOV-01/MOV-02.', severity: 'CRITICAL', link: `/trips/${trip.id}` });
    await notifyOrg(sql, S.platformOrgId, { template: 'gst.interception', title: `GST interception: ${trip.ref}`, body: `${place?.place.name ?? 'unknown location'}`, severity: 'WARNING', link: '/ops' }, ['ADMIN', 'OPS', 'SUPPORT']);
  }
  if (trip) await notifyOrg(sql, trip.carrier_org_id, { template: 'checkpoint', title: `${b.kind.replace(/_/g, ' ').toLowerCase()} stop · ${trip.ref}`, body: place ? `Near ${place.place.name}` : 'Location unavailable', severity: b.kind === 'GST_MOBILE_SQUAD' ? 'WARNING' : 'INFO', link: `/trips/${trip.id}` }, ['OWNER', 'ADMIN', 'DISPATCHER']);
  return { id: row.id, guide: b.kind === 'GST_MOBILE_SQUAD' ? GST_INTERCEPTION_GUIDE : null };
}

export async function endCheckpoint(sql: Sql, actor: Actor, id: string, b: { outcome: string; docsChecked?: boolean; amountMinor?: number; receiptRef?: string; movRefs?: Record<string, string>; note?: string }) {
  const s = await sql.maybe<Row>(`SELECT * FROM exec.checkpoint_stops WHERE id = $1 FOR UPDATE`, [id]);
  if (!s || (s.org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Checkpoint stop');
  if (s.ended_at) throw conflict('STOP_CLOSED', 'This stop is already closed');
  if (b.outcome === 'FINE_WITH_RECEIPT' && !b.receiptRef) throw badRequest('RECEIPT_REQUIRED', 'Enter the challan or receipt number for the fine');
  await sql.query(`UPDATE exec.checkpoint_stops SET ended_at = now(), outcome = $2, docs_checked = $3, amount_minor = $4, receipt_ref = $5, mov_refs = $6, note = coalesce($7, note) WHERE id = $1`, [id, b.outcome, b.docsChecked ?? null, b.amountMinor ?? null, b.receiptRef ?? null, JSON.stringify(b.movRefs ?? {}), b.note ?? null]);
  const mins = Math.round((Date.now() - new Date(s.started_at).getTime()) / 60_000);
  if (s.trip_id && ['GOODS_DETAINED', 'VEHICLE_DETAINED'].includes(b.outcome)) {
    await raiseException(sql, s.trip_id, { kind: 'DETAINED_BY_AUTHORITY', severity: 'CRITICAL', title: `${b.outcome === 'GOODS_DETAINED' ? 'Goods' : 'Vehicle'} detained at a ${String(s.kind).replace(/_/g, ' ').toLowerCase()} check`, detail: { stopId: id, movRefs: b.movRefs ?? {} } });
  }
  if (s.trip_id && mins >= 30) {
    // Time lost at official checks is not the driver's fault: record it as a penalty-exempt halt.
    await raiseException(sql, s.trip_id, { kind: 'HALT', severity: 'LOW', title: `Held ${mins} min at a ${String(s.kind).replace(/_/g, ' ').toLowerCase()} check`, reason: 'POLICE_DIVERSION', detail: { stopId: id } });
  }
  return { minutes: mins };
}

// Network intelligence: where trucks lose time at checks. Places need at least 3 reports (no single report is exposed).
export async function checkpointHotspots(sql: Sql) {
  return sql.query<Row>(
    `SELECT coalesce(place, state, 'unknown') AS place, state, kind, count(*)::int AS stops, round(avg(extract(epoch FROM (ended_at - started_at)) / 60))::int AS avg_min,
            round(100.0 * count(*) FILTER (WHERE outcome = 'UNOFFICIAL_DEMAND') / count(*))::int AS unofficial_pct,
            round(100.0 * count(*) FILTER (WHERE outcome IN ('GOODS_DETAINED','VEHICLE_DETAINED')) / count(*))::int AS detained_pct
       FROM exec.checkpoint_stops WHERE ended_at IS NOT NULL AND started_at > now() - interval '90 days'
      GROUP BY 1, 2, 3 HAVING count(*) >= 3 ORDER BY avg_min DESC LIMIT 50`,
  );
}

// ---------------------------------------------------------------- driver fatigue guard
export async function driverFatigue(sql: Sql, driverId: string) {
  const trips = await sql.query<{ id: string; vehicle_id: string; last_lat: number | null; last_lon: number | null; state: string }>(`SELECT id, vehicle_id, last_lat, last_lon, state FROM exec.trips WHERE driver_id = $1 AND coalesce(started_at, planned_pickup_at) > now() - interval '8 days' ORDER BY planned_pickup_at DESC`, [driverId]);
  if (!trips.length) return { ...fatigueAssessment({ continuousMin: 0, last24hMin: 0, last7dMin: 0, nightMin24h: 0, minutesSinceBreak: 0 }), stats: null, restStops: [] };
  const pings = await sql.query<{ recorded_at: Date; speed_kmh: number | null }>(`SELECT recorded_at, speed_kmh FROM exec.telemetry WHERE trip_id = ANY($1) AND recorded_at > now() - interval '7 days' AND source <> 'FASTAG' ORDER BY recorded_at`, [trips.map((t) => t.id)]);
  const stats = drivingFromPings(pings.map((p) => ({ at: new Date(p.recorded_at).getTime(), speedKmh: p.speed_kmh === null ? null : Number(p.speed_kmh) })), Date.now());
  const a = fatigueAssessment(stats);
  const active = trips.find((t) => ACTIVE_TRIP_STATES.includes(t.state as never) && t.last_lat !== null);
  let restStops: Row[] = [];
  if (active && a.level !== 'OK') {
    const pos = { lat: active.last_lat!, lon: active.last_lon! };
    const sp = await sql.query<Row>(`SELECT id, name, category, lat, lon, verified, open_24x7, rating_avg, available, capacity FROM market.service_points WHERE status = 'ACTIVE' AND category IN ('PARKING','REST_STAY','FOOD') AND abs(lat - $1) < 1 AND abs(lon - $2) < 1`, [pos.lat, pos.lon]);
    restStops = sp.map((s): Row => ({ ...s, km: Math.round(haversineKm(pos, s as { lat: number; lon: number }) * 10) / 10 })).sort((x, y) => Number(y.verified) - Number(x.verified) || x.km - y.km).slice(0, 4);
  }
  return { ...a, stats, restStops };
}

export async function fleetFatigue(sql: Sql, orgId: string) {
  const drivers = await sql.query<Row>(`SELECT DISTINCT d.id, d.name, t.ref AS trip_ref, t.id AS trip_id FROM fleet.drivers d JOIN exec.trips t ON t.driver_id = d.id AND t.state = ANY($2) WHERE d.org_id = $1`, [orgId, ACTIVE_TRIP_STATES]);
  const out = [];
  for (const d of drivers) out.push({ driverId: d.id, name: d.name, tripRef: d.trip_ref, tripId: d.trip_id, ...(await driverFatigue(sql, d.id)) });
  return out.sort((a, b) => b.score - a.score);
}

export async function fatigueWatch(): Promise<number> {
  return S.db.system(async (sql) => {
    const trips = await sql.query<Row>(`SELECT id, ref, driver_id, carrier_org_id FROM exec.trips WHERE state IN ('EN_ROUTE_PICKUP','IN_TRANSIT')`);
    let n = 0;
    for (const t of trips) {
      const f = await driverFatigue(sql, t.driver_id);
      if (f.level === 'REST_NOW') {
        await raiseException(sql, t.id, { kind: 'FATIGUE_RISK', severity: 'HIGH', title: `Driver rest overdue: ${f.reasons[0] ?? 'fatigue risk high'}`, dedupe: true, detail: { score: f.score, reasons: f.reasons } });
        n++;
      }
    }
    return n;
  });
}

export { costPerKm };
