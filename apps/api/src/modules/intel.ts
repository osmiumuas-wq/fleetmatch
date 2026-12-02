// Intelligence Network (Division 20): market rate index, demand/supply forecasting, backhaul matching,
// carbon accounting, SLA analytics, platform BI and the Digital Twin network simulator.
// Analytics read aggregates only; nothing here mutates operational state.

import { PLACES, haversineKm, roadKm, vehicleClass, VEHICLE_CLASSES, EMISSION_FACTORS, type Region } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { S } from '../platform/services.ts';

const quantile = (sorted: number[], q: number) => {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
};

// ---------------------------------------------------------------- market rate index (Market Rate Intelligence Ω)
export async function recomputeRateIndex(): Promise<number> {
  return S.db.system(async (sql) => {
    const rows = await sql.query<{ origin_code: string; dest_code: string; origin_region: string; dest_region: string; vehicle_class: string; distance_km: number; payout: number; awarded_at: Date }>(
      `SELECT tn.origin_code, tn.dest_code, tn.origin_region, tn.dest_region, tn.vehicle_class, t.distance_km, e.amount_minor AS payout, tn.awarded_at
         FROM freight.tenders tn JOIN exec.trips t ON t.id = tn.trip_id JOIN freight.envelopes e ON e.trip_id = t.id AND e.leg = 'PLATFORM_CARRIER'
        WHERE tn.status = 'AWARDED' AND tn.awarded_at > now() - interval '90 days' AND t.distance_km > 30`,
    );
    const groups = new Map<string, { lane: string; cls: string; perKm: Array<{ v: number; at: number }> }>();
    for (const r of rows) {
      const perKm = Number(r.payout) / r.distance_km;
      for (const lane of [r.origin_code && r.dest_code ? `${r.origin_code}>${r.dest_code}` : null, r.origin_region && r.dest_region ? `${r.origin_region}>${r.dest_region}` : null]) {
        if (!lane) continue;
        const key = `${lane}|${r.vehicle_class}`;
        const g = groups.get(key) ?? { lane, cls: r.vehicle_class, perKm: [] };
        g.perKm.push({ v: perKm, at: new Date(r.awarded_at).getTime() });
        groups.set(key, g);
      }
    }
    const demand = await sql.query<{ lane: string; opened: number; awarded: number }>(
      `SELECT origin_region || '>' || dest_region AS lane, count(*)::int AS opened, count(*) FILTER (WHERE status = 'AWARDED' AND awarded_at - created_at < interval '3 hours')::int AS awarded
         FROM freight.tenders WHERE created_at > now() - interval '14 days' AND origin_region IS NOT NULL GROUP BY 1`,
    );
    let n = 0;
    for (const g of groups.values()) {
      const vals = g.perKm.map((x) => x.v).sort((a, b) => a - b);
      // EWMA by award time (half-life ~14 days) tracks the latest market.
      const byTime = [...g.perKm].sort((a, b) => a.at - b.at);
      let ewma = byTime[0]!.v;
      for (let i = 1; i < byTime.length; i++) {
        const dtDays = (byTime[i]!.at - byTime[i - 1]!.at) / 86400_000;
        const alpha = 1 - Math.exp(-Math.max(0.05, dtDays) / 14);
        ewma = alpha * byTime[i]!.v + (1 - alpha) * ewma;
      }
      const regional = ['NORTH', 'WEST', 'SOUTH', 'EAST', 'CENTRAL', 'NORTHEAST'].includes(g.lane.split('>')[0]!) ? g.lane : null;
      const d = demand.find((x) => x.lane === (regional ?? ''));
      const dsr = d && d.awarded ? Math.max(0.5, Math.min(2, d.opened / d.awarded / 1.2)) : 1;
      await sql.query(
        `INSERT INTO intel.rate_index (lane_key, vehicle_class, as_of, samples, p25_per_km_minor, median_per_km_minor, p75_per_km_minor, ewma_per_km_minor, demand_supply_ratio)
         VALUES ($1, $2, current_date, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (lane_key, vehicle_class, as_of) DO UPDATE SET samples = EXCLUDED.samples, p25_per_km_minor = EXCLUDED.p25_per_km_minor, median_per_km_minor = EXCLUDED.median_per_km_minor,
           p75_per_km_minor = EXCLUDED.p75_per_km_minor, ewma_per_km_minor = EXCLUDED.ewma_per_km_minor, demand_supply_ratio = EXCLUDED.demand_supply_ratio, updated_at = now()`,
        [g.lane, g.cls, vals.length, Math.round(quantile(vals, 0.25)), Math.round(quantile(vals, 0.5)), Math.round(quantile(vals, 0.75)), Math.round(ewma), dsr],
      );
      n++;
    }
    return n;
  });
}

export async function laneRates(sql: Sql, filter: { vehicleClass?: string; lane?: string }) {
  return sql.query(
    `SELECT DISTINCT ON (lane_key, vehicle_class) lane_key, vehicle_class, as_of, samples, p25_per_km_minor, median_per_km_minor, p75_per_km_minor, ewma_per_km_minor, demand_supply_ratio
       FROM intel.rate_index WHERE ($1::text IS NULL OR vehicle_class = $1) AND ($2::text IS NULL OR lane_key = $2) ORDER BY lane_key, vehicle_class, as_of DESC`,
    [filter.vehicleClass ?? null, filter.lane ?? null],
  );
}

// ---------------------------------------------------------------- demand forecasting (Demand Forecasting Ω)
// Weekly-seasonal exponential smoothing per regional lane; 80% band from residual spread.
export async function forecastDemand(horizonDays = 14): Promise<number> {
  return S.db.system(async (sql) => {
    const rows = await sql.query<{ lane: string; day: string; n: number }>(
      `SELECT origin_region || '>' || dest_region AS lane, date_trunc('day', created_at)::date::text AS day, count(*)::int AS n FROM freight.shipments
        WHERE created_at > now() - interval '56 days' AND origin_region IS NOT NULL AND kind = 'FTL' GROUP BY 1, 2`,
    );
    const byLane = new Map<string, Map<string, number>>();
    for (const r of rows) {
      const m = byLane.get(r.lane) ?? new Map();
      m.set(r.day, r.n);
      byLane.set(r.lane, m);
    }
    let written = 0;
    for (const [lane, days] of byLane) {
      const series: Array<{ dow: number; v: number }> = [];
      for (let i = 55; i >= 0; i--) {
        const d = new Date(Date.now() - i * 86400_000);
        series.push({ dow: d.getUTCDay(), v: days.get(d.toISOString().slice(0, 10)) ?? 0 });
      }
      const mean = series.reduce((s, x) => s + x.v, 0) / series.length;
      if (mean < 0.05) continue;
      const seasonal = Array.from({ length: 7 }, (_, dow) => {
        const xs = series.filter((x) => x.dow === dow);
        return xs.length ? xs.reduce((s, x) => s + x.v, 0) / xs.length / mean || 1 : 1;
      });
      let level = mean;
      const resid: number[] = [];
      for (const x of series) {
        const fitted = level * (seasonal[x.dow] || 1);
        resid.push(x.v - fitted);
        level = 0.25 * (x.v / (seasonal[x.dow] || 1)) + 0.75 * level;
      }
      const sd = Math.sqrt(resid.reduce((s, r) => s + r * r, 0) / resid.length);
      for (let h = 1; h <= horizonDays; h++) {
        const d = new Date(Date.now() + h * 86400_000);
        const v = Math.max(0, level * (seasonal[d.getUTCDay()] || 1));
        await sql.query(
          `INSERT INTO intel.forecasts (kind, key, day, value, lower, upper, model) VALUES ('DEMAND', $1, $2, $3, $4, $5, 'seasonal-ses-v1')
           ON CONFLICT (kind, key, day) DO UPDATE SET value = EXCLUDED.value, lower = EXCLUDED.lower, upper = EXCLUDED.upper, created_at = now()`,
          [lane, d.toISOString().slice(0, 10), v.toFixed(2), Math.max(0, v - 1.28 * sd).toFixed(2), (v + 1.28 * sd).toFixed(2)],
        );
        written++;
      }
    }
    return written;
  });
}

// Supply Forecasting Ω: trucks idle now and trucks freeing up per region over the next 72 h.
export async function supplyOutlook(sql: Sql) {
  const regionOf = (lat: number, lon: number): Region => {
    let best = PLACES[0]!;
    let d = Infinity;
    for (const p of PLACES) {
      const x = haversineKm({ lat, lon }, p);
      if (x < d) {
        d = x;
        best = p;
      }
    }
    return best.region;
  };
  const freeing = await sql.query<{ dest_lat: number; dest_lon: number; eta: Date; vehicle_class: string }>(
    `SELECT dest_lat, dest_lon, coalesce(eta_at, planned_delivery_at) AS eta, load->>'vehicleClass' AS vehicle_class FROM exec.trips
      WHERE state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK') AND coalesce(eta_at, planned_delivery_at) < now() + interval '72 hours'`,
  );
  const idle = await sql.query<{ lat: number | null; lon: number | null; home_base: string | null; vehicle_class: string }>(
    `SELECT p.lat, p.lon, v.home_base, v.vehicle_class FROM fleet.vehicles v LEFT JOIN exec.vehicle_positions p ON p.vehicle_id = v.id
      WHERE v.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM exec.capacity_leases l WHERE l.resource_type = 'VEHICLE' AND l.resource_id = v.id AND l.status IN ('HOLD','COMMITTED') AND upper(l.during) > now())`,
  );
  const open = await sql.query<{ origin_region: string; n: number }>(`SELECT origin_region, count(*)::int AS n FROM freight.tenders WHERE status = 'OPEN' GROUP BY 1`);
  const regions: Region[] = ['NORTH', 'WEST', 'SOUTH', 'EAST', 'CENTRAL', 'NORTHEAST'];
  return regions.map((r) => {
    const idleHere = idle.filter((v) => {
      if (v.lat !== null && v.lon !== null) return regionOf(v.lat, v.lon) === r;
      const p = PLACES.find((x) => x.code === v.home_base);
      return p?.region === r;
    }).length;
    const free24 = freeing.filter((t) => regionOf(t.dest_lat, t.dest_lon) === r && new Date(t.eta).getTime() < Date.now() + 24 * 3_600_000).length;
    const free72 = freeing.filter((t) => regionOf(t.dest_lat, t.dest_lon) === r).length;
    const demand = open.find((o) => o.origin_region === r)?.n ?? 0;
    return { region: r, idleNow: idleHere, freeingIn24h: free24, freeingIn72h: free72, openLoads: demand, balance: idleHere + free24 - demand };
  });
}

// ---------------------------------------------------------------- backhaul matching (empty-mile reduction)
export async function backhaulSuggestions(sql: Sql, carrierOrgId: string, radiusKm = 75) {
  const trips = await sql.query<{ id: string; ref: string; dest_lat: number; dest_lon: number; eta: Date; vehicle_id: string; registration_no: string; vehicle_class: string; dest_name: string; home_base: string | null }>(
    `SELECT t.id, t.ref, t.dest_lat, t.dest_lon, coalesce(t.eta_at, t.planned_delivery_at) AS eta, t.vehicle_id, v.registration_no, v.vehicle_class, t.load->'destination'->>'name' AS dest_name, v.home_base
       FROM exec.trips t JOIN fleet.vehicles v ON v.id = t.vehicle_id WHERE t.carrier_org_id = $1 AND t.state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK')`,
    [carrierOrgId],
  );
  const tenders = await sql.query<{ id: string; ref: string; origin_lat: number; origin_lon: number; dest_lat: number; dest_lon: number; pickup_from: Date; pickup_to: Date; vehicle_class: string; load: { origin: { name: string }; destination: { name: string }; distanceKm: number; weightKg: number; bodyType: string } }>(
    `SELECT id, ref, origin_lat, origin_lon, dest_lat, dest_lon, pickup_from, pickup_to, vehicle_class, load FROM freight.tenders WHERE status = 'OPEN' AND phase = 'SPOT' AND shipper_org_id <> $1`,
    [carrierOrgId],
  );
  const out = [];
  for (const tr of trips) {
    const cls = vehicleClass(tr.vehicle_class);
    const home = PLACES.find((p) => p.code === tr.home_base);
    for (const tn of tenders) {
      if (tn.load.weightKg > cls.capacityKg) continue;
      const gap = haversineKm({ lat: tr.dest_lat, lon: tr.dest_lon }, { lat: tn.origin_lat, lon: tn.origin_lon });
      if (gap > radiusKm) continue;
      if (new Date(tn.pickup_to).getTime() < new Date(tr.eta).getTime()) continue;
      // Empty km saved = the deadhead home that this load replaces (or toward home if the load heads there).
      const emptyHome = home ? roadKm({ lat: tr.dest_lat, lon: tr.dest_lon }, home) : 0;
      const towardHome = home ? Math.max(0, emptyHome - roadKm({ lat: tn.dest_lat, lon: tn.dest_lon }, home)) : 0;
      const co2Saved = Math.round((towardHome / (cls.mileageKmpl * 1.3)) * EMISSION_FACTORS.dieselWtwKgPerL);
      out.push({ tripId: tr.id, tripRef: tr.ref, vehicle: tr.registration_no, freeAt: tr.eta, at: tr.dest_name, tender: { id: tn.id, ref: tn.ref, lane: `${tn.load.origin.name} → ${tn.load.destination.name}`, pickupFrom: tn.pickup_from, pickupTo: tn.pickup_to, distanceKm: tn.load.distanceKm }, gapKm: Math.round(gap), emptyKmSaved: Math.round(towardHome), co2SavedKg: co2Saved });
    }
  }
  return out.sort((a, b) => b.emptyKmSaved - a.emptyKmSaved || a.gapKm - b.gapKm).slice(0, 30);
}

// ---------------------------------------------------------------- carbon (Carbon Intelligence Ω, ISO 14083 / GLEC)
export async function carbonReport(sql: Sql, orgId: string | null) {
  const rows = await sql.query<{ month: string; trips: number; km: number; tkm: number; wtw: number }>(
    `SELECT to_char(date_trunc('month', delivered_at), 'YYYY-MM') AS month, count(*)::int AS trips, sum(distance_km)::int AS km,
            sum(distance_km * (load->>'weightKg')::numeric / 1000)::float AS tkm, sum(coalesce((carbon->>'wtwKg')::numeric, 0))::float AS wtw
       FROM exec.trips WHERE delivered_at IS NOT NULL AND ($1::uuid IS NULL OR shipper_org_id = $1 OR carrier_org_id = $1) GROUP BY 1 ORDER BY 1`,
    [orgId],
  );
  const byClass = await sql.query<{ vehicle_class: string; trips: number; wtw: number; tkm: number }>(
    `SELECT load->>'vehicleClass' AS vehicle_class, count(*)::int AS trips, sum(coalesce((carbon->>'wtwKg')::numeric, 0))::float AS wtw, sum(distance_km * (load->>'weightKg')::numeric / 1000)::float AS tkm
       FROM exec.trips WHERE delivered_at IS NOT NULL AND ($1::uuid IS NULL OR shipper_org_id = $1 OR carrier_org_id = $1) GROUP BY 1 ORDER BY wtw DESC`,
    [orgId],
  );
  const totalWtw = rows.reduce((s, r) => s + r.wtw, 0);
  const totalTkm = rows.reduce((s, r) => s + r.tkm, 0);
  return {
    method: `ISO 14083:2023 / GLEC Framework v3 well-to-wheel. Diesel ${EMISSION_FACTORS.dieselWtwKgPerL.toFixed(2)} kg CO2e/L (TTW ${EMISSION_FACTORS.dieselTtwKgPerL} + WTT ${EMISSION_FACTORS.dieselWttKgPerL}); load-factor adjusted fuel use; ${Math.round(EMISSION_FACTORS.defaultEmptyRunningShare * 100)}% empty running unless backhaul matched.`,
    totals: { wtwKg: Math.round(totalWtw), tkm: Math.round(totalTkm), intensityGPerTkm: totalTkm ? Math.round((totalWtw * 1000) / totalTkm) : null },
    monthly: rows.map((r) => ({ ...r, wtw: Math.round(r.wtw), tkm: Math.round(r.tkm), intensity: r.tkm ? Math.round((r.wtw * 1000) / r.tkm) : null })),
    byVehicleClass: byClass.map((r) => ({ ...r, label: vehicleClass(r.vehicle_class).label, wtw: Math.round(r.wtw), intensity: r.tkm ? Math.round((r.wtw * 1000) / r.tkm) : null })),
  };
}

// ---------------------------------------------------------------- SLA intelligence
export async function slaReport(sql: Sql, orgId: string | null) {
  const overall = await sql.one(
    `SELECT count(*)::int AS delivered,
            count(*) FILTER (WHERE (sla->>'pickupOnTime')::boolean)::int AS pickup_on_time, count(*) FILTER (WHERE sla ? 'pickupOnTime')::int AS pickup_measured,
            count(*) FILTER (WHERE (sla->>'deliveryOnTime')::boolean)::int AS delivery_on_time, count(*) FILTER (WHERE sla ? 'deliveryOnTime')::int AS delivery_measured,
            count(*) FILTER (WHERE pod_grade IN ('E4','E5'))::int AS pod_e5, avg((sla->>'deliveryDelayMin')::numeric)::float AS avg_delay_min, sum(coalesce((sla->>'exemptMin')::numeric, 0))::int AS exempt_min
       FROM exec.trips WHERE delivered_at IS NOT NULL AND delivered_at > now() - interval '90 days' AND ($1::uuid IS NULL OR shipper_org_id = $1 OR carrier_org_id = $1)`,
    [orgId],
  );
  const byCarrier = await sql.query(
    `SELECT o.name AS carrier, count(*)::int AS trips, round(100.0 * count(*) FILTER (WHERE (t.sla->>'deliveryOnTime')::boolean) / nullif(count(*) FILTER (WHERE t.sla ? 'deliveryOnTime'), 0), 1)::float AS on_time_pct, o.rating_avg, o.trust_score
       FROM exec.trips t JOIN core.orgs o ON o.id = t.carrier_org_id WHERE t.delivered_at > now() - interval '90 days' AND ($1::uuid IS NULL OR t.shipper_org_id = $1 OR t.carrier_org_id = $1)
      GROUP BY o.name, o.rating_avg, o.trust_score ORDER BY trips DESC LIMIT 20`,
    [orgId],
  );
  const byLane = await sql.query(
    `SELECT load->'origin'->>'name' || ' → ' || (load->'destination'->>'name') AS lane, count(*)::int AS trips, round(100.0 * count(*) FILTER (WHERE (sla->>'deliveryOnTime')::boolean) / nullif(count(*) FILTER (WHERE sla ? 'deliveryOnTime'), 0), 1)::float AS on_time_pct, avg(distance_km)::int AS km
       FROM exec.trips WHERE delivered_at > now() - interval '90 days' AND ($1::uuid IS NULL OR shipper_org_id = $1 OR carrier_org_id = $1) GROUP BY 1 ORDER BY trips DESC LIMIT 20`,
    [orgId],
  );
  return { overall, byCarrier, byLane };
}

// ---------------------------------------------------------------- platform BI (Business Intelligence Ω; platform-only data)
export async function platformBi(sql: Sql) {
  const gmv = await sql.query(
    `SELECT to_char(date_trunc('week', m.created_at), 'YYYY-MM-DD') AS week, count(*)::int AS trips, sum(m.shipper_price_minor)::bigint AS gmv, sum(m.platform_fee_minor)::bigint AS fees, sum(m.cogs_minor)::bigint AS cogs
       FROM freight.trip_margins m GROUP BY 1 ORDER BY 1`,
  );
  const lanes = await sql.query(
    `SELECT t.load->'origin'->>'name' || ' → ' || (t.load->'destination'->>'name') AS lane, count(*)::int AS trips, sum(m.shipper_price_minor)::bigint AS gmv, sum(m.platform_fee_minor)::bigint AS fees,
            round(100.0 * sum(m.platform_fee_minor) / nullif(sum(m.shipper_price_minor), 0), 2)::float AS take_rate_pct
       FROM freight.trip_margins m JOIN exec.trips t ON t.id = m.trip_id GROUP BY 1 ORDER BY gmv DESC LIMIT 15`,
  );
  const states = await sql.query(`SELECT state, count(*)::int AS n FROM exec.trips GROUP BY state ORDER BY n DESC`);
  const orgs = await sql.query(`SELECT type, count(*)::int AS n, round(avg(trust_score))::int AS avg_trust FROM core.orgs WHERE type <> 'PLATFORM' GROUP BY type`);
  const market = await sql.one(`SELECT count(*)::int AS orders, count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed, coalesce(sum(total_minor) FILTER (WHERE status = 'COMPLETED'), 0)::bigint AS gmv, coalesce(sum(commission_minor) FILTER (WHERE status = 'COMPLETED'), 0)::bigint AS commission FROM market.orders`);
  const fill = await sql.one(`SELECT count(*)::int AS tenders, count(*) FILTER (WHERE status = 'AWARDED')::int AS awarded, count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired, avg(extract(epoch FROM awarded_at - created_at) / 60) FILTER (WHERE status = 'AWARDED')::float AS avg_minutes_to_cover FROM freight.tenders`);
  return { gmv, lanes, states, orgs, market, fill };
}

// ---------------------------------------------------------------- Digital Twin Ω (network simulation)
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(rand: () => number, lambda: number) {
  if (lambda <= 0) return 0;
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rand();
  } while (p > L && k < 200);
  return k - 1;
}

export interface TwinParams {
  days: number;
  demandMultiplier: number;
  fleetMultiplier: number;
  priceChangePct: number;
  backhaulMatching: boolean;
  registryOutagePct: number;
  seed: number;
}

export interface TwinSnapshot {
  regions: Region[];
  trucks: Record<string, number>;
  lanes: Array<{ from: Region; to: Region; perDay: number; km: number; payoutPerKmMinor: number }>;
}

export async function twinSnapshot(sql: Sql): Promise<TwinSnapshot> {
  const regions: Region[] = ['NORTH', 'WEST', 'SOUTH', 'EAST', 'CENTRAL', 'NORTHEAST'];
  const vehicles = await sql.query<{ home_base: string | null }>(`SELECT home_base FROM fleet.vehicles WHERE status = 'ACTIVE'`);
  const trucks: Record<string, number> = Object.fromEntries(regions.map((r) => [r, 0]));
  for (const v of vehicles) trucks[PLACES.find((p) => p.code === v.home_base)?.region ?? 'SOUTH']!++;
  const lanes = await sql.query<{ from: Region; to: Region; n: number; km: number; per_km: number | null }>(
    `SELECT s.origin_region AS from, s.dest_region AS to, count(*)::int AS n, avg(s.distance_km)::int AS km,
            avg(e.amount_minor::numeric / nullif(s.distance_km, 0))::int AS per_km
       FROM freight.shipments s LEFT JOIN exec.trips t ON t.shipment_id = s.id LEFT JOIN freight.envelopes e ON e.trip_id = t.id AND e.leg = 'PLATFORM_CARRIER'
      WHERE s.created_at > now() - interval '60 days' AND s.origin_region IS NOT NULL GROUP BY 1, 2`,
  );
  return {
    regions,
    trucks,
    lanes: lanes.map((l) => ({ from: l.from, to: l.to, perDay: l.n / 60, km: l.km || 500, payoutPerKmMinor: l.per_km ?? 4500 })),
  };
}

export function simulateTwin(snapshot: TwinSnapshot, p: TwinParams) {
  const rand = mulberry32(p.seed);
  const hours = Math.max(24, Math.min(60, p.days) * 24);
  const elasticity = -1.2; // demand change per +1% price
  const demandFactor = p.demandMultiplier * Math.max(0.2, 1 + (elasticity * p.priceChangePct) / 100);
  const acceptance = Math.max(0.15, Math.min(1, 0.85 + p.priceChangePct * 0.02)); // carriers accept more as offers rise
  const idle: Record<string, number> = {};
  for (const r of snapshot.regions) idle[r] = Math.round((snapshot.trucks[r] ?? 0) * p.fleetMultiplier);
  const busy: Array<{ freeAt: number; region: Region }> = [];
  const backlog: Array<{ lane: TwinSnapshot['lanes'][number]; createdAt: number }> = [];
  const stats = { generated: 0, fulfilled: 0, expired: 0, loadedKm: 0, emptyKm: 0, gmvMinor: 0, waitHours: 0, busyTruckHours: 0 };
  const laneStats = new Map<string, { generated: number; fulfilled: number }>();
  const totalTrucks = Object.values(idle).reduce((s, n) => s + n, 0) || 1;
  for (let h = 0; h < hours; h++) {
    for (let i = busy.length - 1; i >= 0; i--) {
      if (busy[i]!.freeAt <= h) {
        idle[busy[i]!.region]!++;
        busy.splice(i, 1);
      }
    }
    for (const lane of snapshot.lanes) {
      const n = poisson(rand, (lane.perDay * demandFactor) / 24);
      for (let k = 0; k < n; k++) backlog.push({ lane, createdAt: h });
      stats.generated += n;
      const key = `${lane.from}>${lane.to}`;
      const ls = laneStats.get(key) ?? { generated: 0, fulfilled: 0 };
      ls.generated += n;
      laneStats.set(key, ls);
    }
    for (let i = 0; i < backlog.length; i++) {
      const b = backlog[i]!;
      if (h - b.createdAt > 24) {
        stats.expired++;
        backlog.splice(i--, 1);
        continue;
      }
      if ((idle[b.lane.from] ?? 0) <= 0 || rand() > acceptance) continue;
      idle[b.lane.from]!--;
      let delay = rand() < p.registryOutagePct / 100 ? 2 : 0; // manual E2 clearance during registry outage
      const transitH = b.lane.km / 38 + Math.floor(b.lane.km / 38 / 4.5) * 0.5 + 6 + delay;
      let freeRegion: Region = b.lane.to;
      let empty = 0;
      // Without backhaul matching, a share of trucks deadhead home empty after delivery.
      if (!p.backhaulMatching && rand() < 0.55) {
        empty = b.lane.km * 0.8;
        freeRegion = b.lane.from;
        delay += empty / 40;
      } else if (p.backhaulMatching && rand() < 0.15) {
        empty = 60; // short reposition to the matched pickup
      }
      busy.push({ freeAt: h + transitH + delay, region: freeRegion });
      stats.busyTruckHours += transitH + delay;
      stats.fulfilled++;
      stats.loadedKm += b.lane.km;
      stats.emptyKm += empty;
      stats.gmvMinor += Math.round(b.lane.payoutPerKmMinor * b.lane.km * (1 + p.priceChangePct / 100) * 1.08);
      stats.waitHours += h - b.createdAt;
      laneStats.get(`${b.lane.from}>${b.lane.to}`)!.fulfilled++;
      backlog.splice(i--, 1);
    }
  }
  const totalKm = stats.loadedKm + stats.emptyKm;
  const litres = stats.loadedKm / 4 + stats.emptyKm / 5.2;
  return {
    modelVersion: 'twin-v1.0',
    params: p,
    kpis: {
      shipmentsGenerated: stats.generated,
      fulfilled: stats.fulfilled,
      fillRatePct: stats.generated ? Math.round((stats.fulfilled / stats.generated) * 1000) / 10 : 0,
      expired: stats.expired,
      avgHoursToCover: stats.fulfilled ? Math.round((stats.waitHours / stats.fulfilled) * 10) / 10 : 0,
      emptyKmPct: totalKm ? Math.round((stats.emptyKm / totalKm) * 1000) / 10 : 0,
      loadedKm: Math.round(stats.loadedKm),
      emptyKm: Math.round(stats.emptyKm),
      gmvMinor: stats.gmvMinor,
      platformMarginMinor: Math.round(stats.gmvMinor * 0.065),
      co2eTonnes: Math.round((litres * EMISSION_FACTORS.dieselWtwKgPerL) / 100) / 10,
      fleetUtilisationPct: Math.round((stats.busyTruckHours / (totalTrucks * hours)) * 1000) / 10,
    },
    lanes: [...laneStats.entries()].map(([lane, s]) => ({ lane, ...s, fillRatePct: s.generated ? Math.round((s.fulfilled / s.generated) * 1000) / 10 : 0 })).sort((a, b) => b.generated - a.generated),
  };
}

export { VEHICLE_CLASSES };
