// Demo data for reefer temperature logs and shipper RFQs. Idempotent: runs once on a fresh database.

import { ref } from '@fleetmatch/shared';
import { S } from '../platform/services.ts';

type Row = Record<string, any>;
const MIN = 60_000;

export async function seedAdvantage() {
  if ((await S.db.query(`SELECT 1 FROM freight.rfqs LIMIT 1`)).length) return;
  const orgs = new Map((await S.db.query<{ id: string; name: string }>(`SELECT id, name FROM core.orgs`)).map((o) => [o.name, o.id]));
  const org = (n: string) => orgs.get(n);
  if (!org('Sundaram Textiles')) return; // demo network not seeded
  await S.db.system(async (sql) => {
    // ---------------------------------------------------------------- reefer temperature logs
    const reefers = await sql.query<Row>(
      `SELECT t.id, t.state, t.carrier_org_id, t.vehicle_id, t.departed_at, t.delivered_at, s.temp_min_c, s.temp_max_c
         FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id
        WHERE (s.temp_min_c IS NOT NULL OR s.temp_max_c IS NOT NULL) AND t.state IN ('IN_TRANSIT','AT_PICKUP_LOADING','UNLOADING_DOCK','DELIVERED_CLEAN','DELIVERED_EXCEPTION','AUDITED_3WAY','SETTLED')
        ORDER BY t.created_at`,
    );
    let n = 0;
    for (const t of reefers) {
      const lo = Number(t.temp_min_c ?? Number(t.temp_max_c) - 6);
      const hi = Number(t.temp_max_c ?? lo + 6);
      const end = t.delivered_at ? new Date(t.delivered_at).getTime() : Date.now();
      const start = t.departed_at ? new Date(t.departed_at).getTime() : end - 10 * 60 * MIN;
      const from = Math.max(start, end - 36 * 60 * MIN);
      // First reefer: a 35-minute warm excursion (genset ran dry); others: one door opening of about 10 minutes.
      const breach = n === 0;
      const exAt = from + (end - from) * 0.55;
      for (let at = from, i = 0; at <= end; at += 10 * MIN, i++) {
        const inEx = at >= exAt && at < exAt + (breach ? 35 : 10) * MIN;
        const mid = (lo + hi) / 2;
        const tempC = inEx ? hi + (breach ? 3.5 : 1.5) + Math.sin(i) * 0.6 : mid + Math.sin(i / 3) * (hi - lo) * 0.2 + ((i * 7919) % 10) / 25 - 0.2;
        await sql.query(
          `INSERT INTO exec.temperature_readings (org_id, trip_id, vehicle_id, recorded_at, temp_c, setpoint_c, door_open, source) VALUES ($1, $2, $3, $4, $5, $6, $7, 'SENSOR') ON CONFLICT DO NOTHING`,
          [t.carrier_org_id, t.id, t.vehicle_id, new Date(at).toISOString(), Math.round(tempC * 10) / 10, mid, inEx && !breach],
        );
      }
      n++;
    }

    // ---------------------------------------------------------------- RFQs
    const shipper = org('Sundaram Textiles')!;
    const carriers = ['Namakkal Roadways', 'Arun Transport', 'Western Express Carriers', 'Ganga Logistics'].map(org).filter((x): x is string => !!x);
    const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
    const mk = async (title: string, closesInH: number, lanes: Array<[string, string, string, number, number]>, bidders: Record<string, number[]>) => {
      const r = await sql.one<{ id: string }>(
        `INSERT INTO freight.rfqs (ref, org_id, title, closes_at, valid_from, valid_to, payment_terms_days, notes, created_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4::int), $5, $6, 30, $7, now() - interval '2 days') RETURNING id`,
        [ref('RFQ'), shipper, title, closesInH, day(10), day(375), 'Rates all-inclusive of tolls; detention after 4 free hours at ₹500/hour.'],
      );
      const laneIds: string[] = [];
      for (const [o, d, cls, loads, perLoad] of lanes) {
        const l = await sql.one<{ id: string }>(`INSERT INTO freight.rfq_lanes (org_id, rfq_id, origin_code, dest_code, vehicle_class, loads_per_month, target_rate_minor) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [shipper, r.id, o, d, cls, loads, perLoad]);
        laneIds.push(l.id);
      }
      for (const [name, factors] of Object.entries(bidders)) {
        const c = org(name);
        if (!c) continue;
        for (let i = 0; i < laneIds.length; i++) {
          const f = factors[i];
          if (!f) continue;
          await sql.query(`INSERT INTO freight.rfq_bids (org_id, rfq_id, lane_id, rate_minor, capacity_per_month) VALUES ($1, $2, $3, $4, $5)`, [c, r.id, laneIds[i], Math.round((lanes[i]![4] * f) / 100) * 100, Math.max(2, Math.round(lanes[i]![3] * (0.6 + ((i + name.length) % 5) * 0.15)))]);
        }
      }
    };
    if (carriers.length) {
      await mk('FY27 South garment lanes', 72, [['TUP', 'BLR', 'LCV_17FT', 12, 2_600_000], ['TUP', 'MAA', 'MCV_22FT', 20, 3_100_000], ['TUP', 'HYD', 'HCV_24FT', 8, 6_800_000], ['TUP', 'COK', 'LCV_17FT', 6, 2_900_000]], {
        'Namakkal Roadways': [1.04, 0.98, 1.01, 0],
        'Arun Transport': [0.97, 1.03, 0, 1.0],
      });
      await mk('Festive season peak cover (Oct–Dec)', -6, [['TUP', 'DEL', 'HCV_24FT', 10, 14_500_000], ['TUP', 'MUM', 'HCV_24FT', 14, 9_800_000]], {
        'Namakkal Roadways': [1.02, 0.99],
        'Western Express Carriers': [1.06, 0.95],
        'Ganga Logistics': [0.97, 0],
        'Arun Transport': [0, 1.01],
      });
    }
  });
  S.log?.info({ reefers: 'seeded' }, 'advantage seed complete');
}
