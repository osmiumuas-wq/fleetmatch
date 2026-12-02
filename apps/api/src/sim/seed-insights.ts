// Demo data for truck economics, detention, fuel, checkpoints and fatigue. Idempotent; upgrades older databases.

import { vehicleClass, PLACES } from '@fleetmatch/shared';
import { S } from '../platform/services.ts';
import { scanDetention } from '../modules/insights.ts';

type Row = Record<string, any>;
const hash = (s: string) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };

// Indicative state diesel prices from public fuel-price pages (different dates; ops should refresh them).
const FUEL = [
  { state: 'HP', minor: 92_51, asOf: '2026-06-16', source: 'Business Today fuel price page, Himachal Pradesh, 16 Jun 2026' },
  { state: 'DL', minor: 95_20, asOf: '2026-07-01', source: 'Business Today fuel price page, Delhi, July 2026' },
  { state: 'UK', minor: 97_04, asOf: '2026-10-16', source: 'Aaj Tak fuel price page, Uttarakhand, 16 Oct 2026' },
  { state: 'KA', minor: 99_19, asOf: '2026-07-15', source: 'Aaj Tak fuel price page, Karnataka, 15 Jul 2026' },
  { state: 'BR', minor: 99_29, asOf: '2026-08-31', source: 'Aaj Tak fuel price page, Bihar, 31 Aug 2026' },
  { state: 'PB', minor: 99_29, asOf: '2026-08-31', source: 'Aaj Tak fuel price page, Punjab, 31 Aug 2026' },
  { state: 'TN', minor: 100_36, asOf: '2026-10-16', source: 'Aaj Tak fuel price page, Tamil Nadu, 16 Oct 2026' },
];

// How long trucks typically wait at each seeded shipper's docks (hours at loading, unloading).
const DWELL: Record<string, [number, number]> = { 'Bharat Steel Distributors': [10, 5], 'Sundaram Textiles': [4, 3], 'Kaveri Agro Foods': [3, 8], 'Swift Freight Brokers': [6, 4] };

const CHECKPOINTS: Array<{ place: string; state: string; kind: string; minutes: [number, number]; outcomes: string[] }> = [
  { place: 'near Hosur (TN–KA border)', state: 'TN', kind: 'STATE_BORDER', minutes: [35, 95], outcomes: ['CLEARED', 'CLEARED', 'UNOFFICIAL_DEMAND', 'CLEARED'] },
  { place: 'near Krishnagiri', state: 'TN', kind: 'RTO', minutes: [25, 70], outcomes: ['CLEARED', 'FINE_WITH_RECEIPT', 'CLEARED', 'UNOFFICIAL_DEMAND', 'CLEARED'] },
  { place: 'near Satara', state: 'MH', kind: 'POLICE', minutes: [15, 45], outcomes: ['CLEARED', 'UNOFFICIAL_DEMAND', 'CLEARED', 'CLEARED'] },
  { place: 'near Belagavi', state: 'KA', kind: 'GST_MOBILE_SQUAD', minutes: [90, 380], outcomes: ['CLEARED', 'CLEARED', 'GOODS_DETAINED', 'CLEARED'] },
  { place: 'near Panipat', state: 'HR', kind: 'POLICE', minutes: [20, 60], outcomes: ['CLEARED', 'CLEARED', 'UNOFFICIAL_DEMAND', 'FINE_WITH_RECEIPT'] },
];

export async function seedInsights(): Promise<{ seeded: boolean }> {
  const done = await S.db.query(`SELECT 1 FROM intel.fuel_prices LIMIT 1`);
  if (done.length) return { seeded: false };
  await S.db.system(async (sql) => {
    for (const f of FUEL) await sql.query(`INSERT INTO intel.fuel_prices (state, per_litre_minor, as_of, source) VALUES ($1, $2, $3, $4) ON CONFLICT (state) DO NOTHING`, [f.state, f.minor, f.asOf, f.source]);

    // Owner-entered cost profiles for two Namakkal trucks (the rest use class defaults until the owner edits them).
    const nmk = await sql.query<Row>(`SELECT v.id, v.org_id, v.vehicle_class FROM fleet.vehicles v JOIN core.orgs o ON o.id = v.org_id WHERE o.name = 'Namakkal Roadways' ORDER BY v.registration_no LIMIT 2`);
    for (const [i, v] of nmk.entries()) {
      const cls = vehicleClass(v.vehicle_class);
      await sql.query(
        `INSERT INTO fleet.vehicle_costs (vehicle_id, org_id, emi_minor_month, insurance_minor_year, permit_tax_minor_year, driver_salary_minor_month, maintenance_per_km_minor, tyre_per_km_minor, mileage_kmpl, diesel_per_litre_minor, target_km_month) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (vehicle_id) DO NOTHING`,
        [v.id, v.org_id, i === 0 ? 58_000_00 : 0, 95_000_00, 48_000_00, 24_000_00, 130, 180, cls.mileageKmpl, 99_50, 8500],
      );
    }

    // Fuel logs for the last 30 days; one truck burns ~25% more than its benchmark (pilferage/leak pattern).
    const fleet = await sql.query<Row>(`SELECT v.id, v.org_id, v.vehicle_class, v.registration_no FROM fleet.vehicles v JOIN core.orgs o ON o.id = v.org_id WHERE o.type = 'CARRIER' AND v.status = 'ACTIVE' ORDER BY v.registration_no`);
    const seenPerOrg = new Map<string, number>();
    for (const v of fleet) {
      const i = seenPerOrg.get(v.org_id) ?? 0;
      seenPerOrg.set(v.org_id, i + 1);
      const cls = vehicleClass(v.vehicle_class);
      // The third truck of every fleet shows the pilferage pattern.
      const kmpl = cls.mileageKmpl * (i === 2 ? 0.76 : 0.97 + (hash(v.id) % 8) / 100);
      let odo = 120_000 + (hash(v.registration_no) % 60_000);
      for (let k = 0; k < 6; k++) {
        const km = 900 + (hash(`${v.id}:${k}`) % 500);
        const litres = Math.round((km / kmpl) * 10) / 10;
        odo += km;
        const price = 95_00 + (hash(`${v.id}p${k}`) % 500);
        await sql.query(`INSERT INTO fleet.fuel_logs (org_id, vehicle_id, litres, amount_minor, odometer_km, station, filled_at) VALUES ($1, $2, $3, $4, $5, $6, now() - make_interval(days => $7))`, [v.org_id, v.id, litres, Math.round(litres * price), odo, k % 2 ? 'Highway Fuels — Krishnagiri' : 'IOCL retail outlet', 29 - k * 5]);
      }
    }

    // Dock wait history on settled trips (recorded for the facility scorecard; settled before detention billing).
    const hist = await sql.query<Row>(`SELECT t.id, t.shipper_org_id, t.carrier_org_id, t.load, t.planned_pickup_at, t.delivered_at, s.origin_code, s.dest_code, o.name AS shipper FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id JOIN core.orgs o ON o.id = t.shipper_org_id WHERE t.state = 'SETTLED' AND t.delivered_at IS NOT NULL ORDER BY t.delivered_at DESC LIMIT 140`);
    for (const t of hist) {
      const base = DWELL[t.shipper] ?? [5, 4];
      for (const [stop, hrs, place, facility, at] of [['PICKUP', base[0], t.origin_code, t.load?.origin?.name, t.planned_pickup_at], ['DROP', base[1], t.dest_code, t.load?.destination?.name, t.delivered_at]] as const) {
        const dwell = Math.max(30, Math.round(hrs * 60 * (0.55 + (hash(`${t.id}${stop}`) % 100) / 100)));
        const arrived = new Date(new Date(at).getTime() - (stop === 'DROP' ? dwell * 60_000 : 0));
        await sql.query(
          `INSERT INTO freight.detention_claims (trip_id, shipper_org_id, carrier_org_id, stop, place_code, facility, arrived_at, released_at, dwell_min, free_min, billable_min, day_rate_minor, amount_minor, status, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 360, $10, 180000, 0, 'NO_CHARGE', 'Historical record — settled before detention billing') ON CONFLICT (trip_id, stop) DO NOTHING`,
          [t.id, t.shipper_org_id, t.carrier_org_id, stop, place, facility ?? null, arrived.toISOString(), new Date(arrived.getTime() + dwell * 60_000).toISOString(), dwell, Math.max(0, dwell - 360)],
        );
      }
    }

    // One live detention claim awaiting the shipper's decision (on the main demo fleet when it has a delivered trip).
    const live = await sql.maybe<Row>(`SELECT t.id, t.shipper_org_id, t.carrier_org_id, t.load, t.delivered_at, s.dest_code FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id JOIN core.orgs c ON c.id = t.carrier_org_id WHERE t.state IN ('DELIVERED_CLEAN','DELIVERED_EXCEPTION','AUDITED_3WAY','SETTLED') AND t.delivered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM freight.detention_claims d WHERE d.trip_id = t.id AND d.stop = 'DROP') ORDER BY (c.name ILIKE 'Namakkal%') DESC, t.delivered_at DESC NULLS LAST LIMIT 1`);
    if (live?.delivered_at) {
      const cls = vehicleClass(live.load?.vehicleClass ?? 'MCV_22FT');
      const rate = cls.capacityKg >= 15000 ? 2_800_00 : cls.capacityKg >= 6000 ? 1_800_00 : 1_000_00;
      const released = new Date(live.delivered_at);
      const arrived = new Date(released.getTime() - 14.5 * 3_600_000);
      await sql.query(
        `INSERT INTO freight.detention_claims (trip_id, shipper_org_id, carrier_org_id, stop, place_code, facility, arrived_at, released_at, dwell_min, free_min, billable_min, day_rate_minor, amount_minor, status) VALUES ($1, $2, $3, 'DROP', $4, $5, $6, $7, 870, 360, 510, $8, $9, 'PROPOSED') ON CONFLICT (trip_id, stop) DO NOTHING`,
        [live.id, live.shipper_org_id, live.carrier_org_id, live.dest_code, live.load?.destination?.name ?? null, arrived.toISOString(), released.toISOString(), rate, Math.round((9 * rate) / 24)],
      );
    }

    // Checkpoint history across fleets (3+ reports per place so hotspots appear).
    const carriers = await sql.query<Row>(`SELECT t.id, t.carrier_org_id, t.driver_id, t.vehicle_id, t.planned_pickup_at FROM exec.trips t WHERE t.state = 'SETTLED' ORDER BY t.planned_pickup_at DESC LIMIT 60`);
    let k = 0;
    for (const cp of CHECKPOINTS) {
      for (const [j, outcome] of cp.outcomes.entries()) {
        const t = carriers[k++ % Math.max(1, carriers.length)];
        if (!t) break;
        const mins = cp.minutes[0] + (hash(`${cp.place}${j}`) % (cp.minutes[1] - cp.minutes[0]));
        const start = new Date(new Date(t.planned_pickup_at).getTime() + 5 * 3_600_000);
        const pl = PLACES.find((p) => cp.place.includes(p.name.split(' ')[0]!));
        await sql.query(
          `INSERT INTO exec.checkpoint_stops (org_id, trip_id, driver_id, vehicle_id, kind, started_at, ended_at, lat, lon, place, state, docs_checked, outcome, amount_minor, receipt_ref, mov_refs) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, $12, $13, $14, $15)`,
          [t.carrier_org_id, t.id, t.driver_id, t.vehicle_id, cp.kind, start.toISOString(), new Date(start.getTime() + mins * 60_000).toISOString(), pl?.lat ?? null, pl?.lon ?? null, cp.place, cp.state, outcome, outcome === 'FINE_WITH_RECEIPT' ? 2_000_00 : null, outcome === 'FINE_WITH_RECEIPT' ? `RCPT-${hash(cp.place + j) % 100000}` : null, JSON.stringify(cp.kind === 'GST_MOBILE_SQUAD' ? { 'MOV-01': `MOV01-${hash(cp.place + j) % 9999}`, ...(outcome === 'GOODS_DETAINED' ? { 'MOV-02': `MOV02-${hash(cp.place + j + 'b') % 9999}` } : {}) } : {})],
        );
      }
    }
  });
  await scanDetention();
  S.log?.info('insights seed complete');
  return { seeded: true };
}
