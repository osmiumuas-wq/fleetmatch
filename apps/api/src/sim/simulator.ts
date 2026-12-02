// Development network simulator: moves in-transit trucks along their routes (acting as a GPS-device webhook),
// marks arrivals through the proxy (Mode B) path, and keeps the load board populated. Disabled in production.

import { PLACES, placeByCode, vehicleClass, VEHICLE_CLASSES, haversineKm, type LatLon } from '@fleetmatch/shared';
import { S } from '../platform/services.ts';
import { buildActor } from '../platform/actor.ts';
import { ingestTelemetry, type TripRow } from '../modules/exec.ts';
import { ingestTemperatures } from '../modules/coldchain.ts';
import { proxyMilestone } from '../modules/pod.ts';
import { createShipments } from '../modules/freight.ts';

const SIM_MINUTES_PER_TICK = 6; // 15 s real time ≈ 6 min of driving
const paths = new Map<string, LatLon[]>();
let tickNo = 0;

async function pathFor(t: TripRow) {
  let p = paths.get(t.id);
  if (!p) {
    p = (await S.adapters.maps.route({ lat: t.origin_lat, lon: t.origin_lon }, { lat: t.dest_lat, lon: t.dest_lon }, t.load.vehicleClass)).path;
    paths.set(t.id, p);
  }
  return p;
}

function along(path: LatLon[], fraction: number): LatLon {
  const f = Math.max(0, Math.min(1, fraction)) * (path.length - 1);
  const i = Math.floor(f);
  const a = path[i]!;
  const b = path[Math.min(path.length - 1, i + 1)]!;
  return { lat: a.lat + (b.lat - a.lat) * (f - i), lon: a.lon + (b.lon - a.lon) * (f - i) };
}

export async function tick(): Promise<void> {
  tickNo++;
  const trips = await S.db.query<TripRow>(`SELECT * FROM exec.trips WHERE state = 'IN_TRANSIT' AND execution_mode IN ('A','B') ORDER BY created_at LIMIT 25`);
  const platformActor = buildActor({ kind: 'system', userId: null, name: 'Network simulator', orgId: S.platformOrgId, orgType: 'PLATFORM', orgName: 'FleetMatch Ω Operations', role: 'ADMIN', membershipId: null, driverId: null, sessionId: null, apiKeyId: null, scopes: null, locale: 'en', ip: null });
  for (const t of trips) {
    // Leave trips with an unexplained halt parked so the dwell scenario stays visible.
    const halted = await S.db.query(`SELECT 1 FROM exec.exceptions WHERE trip_id = $1 AND kind IN ('DWELL_ANOMALY','HALT','SOS') AND status <> 'RESOLVED'`, [t.id]);
    if (halted.length) continue;
    const path = await pathFor(t);
    const cls = vehicleClass(t.load.vehicleClass);
    const stepFraction = (cls.avgSpeedKmh * (SIM_MINUTES_PER_TICK / 60)) / Math.max(1, t.distance_km);
    const nextFraction = Math.min(1, Number(t.progress_pct) / 100 + stepFraction);
    const pos = along(path, nextFraction);
    await S.db.system(async (sql) => {
      const fresh = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [t.id]);
      await ingestTelemetry(sql, fresh, fresh.vehicle_id, fresh.carrier_org_id, [{ lat: pos.lat + (Math.random() - 0.5) * 0.002, lon: pos.lon + (Math.random() - 0.5) * 0.002, recordedAt: new Date().toISOString(), speedKmh: cls.avgSpeedKmh + Math.round((Math.random() - 0.5) * 16), heading: 0 }], 'SIM');
      // Reefer loads: a simulated temperature probe near the middle of the set range, with the odd door-opening spike.
      const range = await sql.maybe<{ temp_min_c: string | null; temp_max_c: string | null }>(`SELECT temp_min_c, temp_max_c FROM freight.shipments WHERE id = $1 AND (temp_min_c IS NOT NULL OR temp_max_c IS NOT NULL)`, [fresh.shipment_id]);
      if (range) {
        const lo = Number(range.temp_min_c ?? Number(range.temp_max_c) - 6);
        const hi = Number(range.temp_max_c ?? lo + 6);
        const spike = Math.random() < 0.03;
        const tempC = spike ? hi + 2 + Math.random() * 3 : (lo + hi) / 2 + (Math.random() - 0.5) * (hi - lo) * 0.5;
        await ingestTemperatures(sql, platformActor, fresh.id, [{ recordedAt: new Date().toISOString(), tempC, setpointC: (lo + hi) / 2, doorOpen: spike }], 'SIM').catch(() => undefined);
      }
      if (haversineKm(pos, { lat: t.dest_lat, lon: t.dest_lon }) < 3 || nextFraction >= 0.999) {
        await proxyMilestone(sql, platformActor, t.id, { event: 'ARRIVED_DELIVERY', note: 'Geofence arrival (simulated GPS device)' });
        paths.delete(t.id);
      }
    });
  }
  // Keep the marketplace lively: post a fresh spot load every ~10 minutes when the board runs thin.
  if (tickNo % 40 === 0) await postRandomLoad().catch((e) => S.log?.warn({ err: e }, 'simulator load post failed'));
}

const LANES: Array<[string, string, string, string, string]> = [
  ['TUP', 'CJB', 'LCV_17FT', 'Yarn cones', 'TEXTILES'],
  ['MAA', 'BLR', 'CONTAINER_32_SXL', 'Electronics', 'ELECTRONICS'],
  ['HYD', 'VGA', 'MCV_19FT', 'Pharma cartons', 'PHARMA'],
  ['PNQ', 'MUM', 'LCV_14FT', 'Auto parts', 'AUTO_PARTS'],
  ['AMD', 'JAI', 'HCV_24FT', 'Ceramic tiles', 'GENERAL'],
  ['DEL', 'LKO', 'CONTAINER_32_MXL', 'FMCG cartons', 'FMCG'],
  ['CCU', 'PAT', 'MCV_22FT', 'Cement bags', 'CEMENT'],
];

async function postRandomLoad() {
  const open = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM freight.tenders WHERE status = 'OPEN'`);
  if ((open[0]?.n ?? 0) >= 12) return;
  const shippers = await S.db.query<{ id: string; name: string }>(`SELECT id, name FROM core.orgs WHERE type = 'SHIPPER' AND status = 'ACTIVE'`);
  if (!shippers.length) return;
  const s = shippers[Math.floor(Math.random() * shippers.length)]!;
  const user = (await S.db.query<{ user_id: string }>(`SELECT user_id FROM core.memberships WHERE org_id = $1 LIMIT 1`, [s.id]))[0];
  const [o, d, cls, commodity, cargo] = LANES[Math.floor(Math.random() * LANES.length)]!;
  if (!placeByCode(o) || !placeByCode(d) || !VEHICLE_CLASSES.some((v) => v.code === cls)) return;
  const actor = buildActor({ kind: 'user', userId: user?.user_id ?? null, name: 'Simulator', orgId: s.id, orgType: 'SHIPPER', orgName: s.name, role: 'OWNER', membershipId: null, driverId: null, sessionId: null, apiKeyId: null, scopes: null, locale: 'en', ip: null });
  const start = Date.now() + (2 + Math.random() * 20) * 3_600_000;
  await S.db.system((sql) =>
    createShipments(sql, actor, {
      origin: { placeCode: o },
      destination: { placeCode: d },
      pickupFrom: new Date(start).toISOString(),
      pickupTo: new Date(start + 6 * 3_600_000).toISOString(),
      vehicleClass: cls,
      weightKg: Math.round(vehicleClass(cls).capacityKg * (0.6 + Math.random() * 0.3)),
      cargoType: cargo,
      commodity,
      cargoValueMinor: Math.round(30_000_000 + Math.random() * 300_000_000),
      consignee: { name: `Receiving, ${PLACES.find((p) => p.code === d)?.name ?? d}` },
    }),
  );
}
