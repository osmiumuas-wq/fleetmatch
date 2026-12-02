// Demo data for city no-entry windows, shipper docks and appointments, and the tyre register. Idempotent.

import { dockSlots, istDay, tyrePositions, vehicleClass } from '@fleetmatch/shared';
import { S } from '../platform/services.ts';

type Row = Record<string, any>;
const hash = (s: string) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };

// Indicative windows from news reports and traffic-police notices. Each must be checked against the current
// notification before go-live; ops can edit them in the Routing register.
const VERIFY = 'Indicative — confirm against the current traffic police notification.';
const CITY_RULES = [
  { place: 'HYD', city: 'Hyderabad', gvw: 10_000, windows: [{ from: '07:00', to: '23:00' }], scope: 'Arterial roads inside city limits; inter-district and national-permit lorries over 10 t.', status: 'INDICATIVE', source: 'Hyderabad traffic police notice reported by Siasat (siasat.com). ' + VERIFY },
  { place: 'DEL', city: 'Delhi', gvw: 12_000, windows: [{ from: '07:00', to: '23:00' }], scope: 'Goods vehicles inside Delhi; several roads have their own windows. Environment Compensation Charge applies on entry.', status: 'INDICATIVE', source: 'Delhi Traffic Police goods-vehicle restriction notifications (traffic.delhipolice.gov.in). ' + VERIFY },
  { place: 'MAA', city: 'Chennai', gvw: 12_000, windows: [{ from: '08:00', to: '22:00' }], scope: 'Arterial and congested city roads.', exempt: 'Essential goods such as water, milk, medicines and perishable food', status: 'INDICATIVE', source: 'Greater Chennai Traffic Police restrictions reported by DT Next (dtnext.in). ' + VERIFY },
  { place: 'BLR', city: 'Bengaluru', gvw: 16_000, windows: [{ from: '08:00', to: '11:00' }, { from: '16:00', to: '21:00' }], scope: 'City limits during peak hours; some flyovers bar goods vehicles at all times.', status: 'INDICATIVE', source: 'Bengaluru Traffic Police peak-hour curbs reported by Deccan Herald (deccanherald.com). ' + VERIFY },
  { place: 'BLR', city: 'Bengaluru (proposed)', gvw: 16_000, windows: [{ from: '07:00', to: '21:00' }], scope: 'Draft plan for a 14-hour daytime ban — not in force.', status: 'PROPOSED', source: 'Bengaluru traffic plan proposal reported by Asianet Newsable. Not applied to routing until notified.' },
  { place: 'MUM', city: 'Mumbai', gvw: 12_000, windows: [{ from: '07:00', to: '11:00' }, { from: '17:00', to: '21:00' }], scope: 'Island city and main arterial roads; port traffic follows separate JNPA rules.', status: 'INDICATIVE', source: 'Mumbai Traffic Police heavy-vehicle timings. ' + VERIFY },
];

const BRANDS = [['MRF', 'Steel Muscle'], ['Apollo', 'EnduRace'], ['JK Tyre', 'Jet Steel'], ['CEAT', 'Winmile'], ['Bridgestone', 'R156']] as const;

export async function seedGroundOps(): Promise<{ seeded: boolean }> {
  const done = await S.db.query(`SELECT 1 FROM intel.city_restrictions LIMIT 1`);
  if (done.length) return { seeded: false };
  await S.db.system(async (sql) => {
    for (const r of CITY_RULES) {
      await sql.query(`INSERT INTO intel.city_restrictions (place_code, city, min_gvw_kg, windows, exempt, scope, status, source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [r.place, r.city, r.gvw, JSON.stringify(r.windows), (r as { exempt?: string }).exempt ?? null, r.scope, r.status, r.source]);
    }

    // Docks at each shipper's two busiest pickup points.
    const shippers = await sql.query<Row>(
      `SELECT s.org_id AS shipper_org_id, s.origin_code, max(s.origin->>'name') AS name, count(*) AS n FROM freight.shipments s JOIN core.orgs o ON o.id = s.org_id WHERE o.type = 'SHIPPER' AND s.origin_code IS NOT NULL GROUP BY 1, 2 ORDER BY 1, n DESC`,
    );
    const seen = new Map<string, number>();
    for (const s of shippers) {
      const k = seen.get(s.shipper_org_id) ?? 0;
      if (k >= 2) continue;
      seen.set(s.shipper_org_id, k + 1);
      await sql.query(`INSERT INTO freight.docks (org_id, place_code, name, open_from, open_to, slot_min, bays, handles) VALUES ($1, $2, $3, '08:00', '20:00', 60, $4, 'BOTH')`, [s.shipper_org_id, s.origin_code, `${s.name ?? s.origin_code} dispatch dock`, 2 + (hash(s.shipper_org_id + s.origin_code) % 3)]);
    }

    // Appointments for upcoming pickups that have a dock.
    const trips = await sql.query<Row>(
      `SELECT t.id, t.shipper_org_id, t.carrier_org_id, t.planned_pickup_at, d.id AS dock_id, d.open_from, d.open_to, d.slot_min, d.bays FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id
         JOIN freight.docks d ON d.org_id = t.shipper_org_id AND d.place_code = s.origin_code
        WHERE t.state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AWARDED_PENDING_COMPLIANCE') AND t.planned_pickup_at > now() LIMIT 12`,
    );
    for (const t of trips) {
      const at = new Date(t.planned_pickup_at);
      const slot = dockSlots({ openFrom: t.open_from, openTo: t.open_to, slotMin: Number(t.slot_min), bays: Number(t.bays) }, istDay(at)).find((x) => x.end > at) ?? null;
      if (!slot) continue;
      await sql.query(
        `INSERT INTO freight.dock_appointments (dock_id, shipper_org_id, carrier_org_id, trip_id, stop, slot_start, slot_end, booked_by_org_id) VALUES ($1, $2, $3, $4, 'PICKUP', $5, $6, $3) ON CONFLICT DO NOTHING`,
        [t.dock_id, t.shipper_org_id, t.carrier_org_id, t.id, slot.start.toISOString(), slot.end.toISOString()],
      );
    }

    // Tyre register for the Namakkal fleet: every wheel fitted, a few in stock, some scrapped with history.
    const vehicles = await sql.query<Row>(`SELECT v.id, v.org_id, v.vehicle_class, v.odometer_km, v.registration_no FROM fleet.vehicles v JOIN core.orgs o ON o.id = v.org_id WHERE o.name = 'Namakkal Roadways' ORDER BY v.registration_no`);
    let n = 0;
    for (const v of vehicles) {
      const cls = vehicleClass(v.vehicle_class);
      let odo = Number(v.odometer_km);
      if (odo < 50_000) {
        odo = 120_000 + (hash(v.id) % 240_000);
        await sql.query(`UPDATE fleet.vehicles SET odometer_km = $2 WHERE id = $1`, [v.id, odo]);
      }
      const size = cls.capacityKg >= 15000 ? '295/80 R22.5' : cls.capacityKg >= 7000 ? '10.00 R20' : '8.25 R16';
      const price = cls.capacityKg >= 15000 ? 38_500_00 : cls.capacityKg >= 7000 ? 27_800_00 : 16_400_00;
      for (const pos of tyrePositions(cls.axles)) {
        const h = hash(v.id + pos);
        const [brand, model] = BRANDS[h % BRANDS.length]!;
        const kmFitted = 8_000 + (h % 52_000);
        const retreads = pos.startsWith('A1') ? 0 : h % 3 === 0 ? 1 : 0;
        // Wear ~1 mm per 5,000 km on drive axles; one worn-out tyre per truck makes the alerts real.
        let tread = Math.max(1.2, Math.round((16 - kmFitted / (pos.startsWith('A1') ? 6500 : 5000)) * 10) / 10);
        if (retreads) tread = Math.min(tread + 4, 12);
        const serial = `${brand.replace(/\W/g, '').slice(0, 3).toUpperCase()}${String(h % 1_000_000).padStart(6, '0')}`;
        const inspected = new Date(Date.now() - ((h >>> 3) % 36 + 2) * 86_400_000).toISOString();
        await sql.query(
          `INSERT INTO fleet.tyres (org_id, serial, brand, model, size, kind, cost_minor, retread_cost_minor, purchased_on, status, vehicle_id, position, fitted_odo_km, rotated_odo_km, km_run, tread_mm, retreads, last_inspected_at)
           VALUES ($1, $2, $3, $4, $5, 'NEW', $6, $7, current_date - $8::int, 'FITTED', $9, $10, $11, $12, $13, $14, $15, $16) ON CONFLICT (org_id, serial) DO NOTHING`,
          [v.org_id, serial, brand, model, size, price + (h % 9) * 400_00, retreads ? 7_500_00 : 0, Math.round(kmFitted / 250), v.id, pos, odo - kmFitted, odo - Math.min(kmFitted, (h >>> 5) % 12_500), retreads ? 55_000 + (h % 20_000) : 0, tread, retreads, inspected],
        );
        n++;
      }
    }
    const org = vehicles[0]?.org_id;
    if (org) {
      for (let i = 0; i < 6; i++) {
        const [brand, model] = BRANDS[i % BRANDS.length]!;
        const scrapped = i >= 3;
        const serial = `${scrapped ? 'S' : 'N'}${brand.replace(/\W/g, '').slice(0, 2).toUpperCase()}${String(700_100 + i)}`;
        // Scrapped casings carry their lifetime: some brands run much further per rupee.
        const km = scrapped ? [92_000, 61_000, 118_000][i - 3]! : 0;
        await sql.query(
          `INSERT INTO fleet.tyres (org_id, serial, brand, model, size, kind, cost_minor, retread_cost_minor, purchased_on, status, km_run, tread_mm, retreads, scrap_reason) VALUES ($1, $2, $3, $4, '10.00 R20', 'NEW', $5, $6, current_date - $7::int, $8, $9, $10, $11, $12) ON CONFLICT (org_id, serial) DO NOTHING`,
          [org, serial, brand, model, 27_800_00 + i * 300_00, scrapped ? 7_500_00 : 0, scrapped ? 600 : 20, scrapped ? 'SCRAPPED' : 'IN_STOCK', km, scrapped ? 1.5 : 16, scrapped ? 1 : 0, scrapped ? 'Worn below legal tread after one retread' : null],
        );
      }
    }
    S.log?.info({ tyres: n, docks: seen.size }, 'ground-ops seed complete');
  });
  return { seeded: true };
}
