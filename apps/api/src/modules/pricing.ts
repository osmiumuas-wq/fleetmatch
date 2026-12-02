// Quote engine (F01) with market-rate intelligence and the P12 contribution-margin floor.
//
// Carrier payout  = max(min charge, per-km rate × distance × taper × urgency × hazard) + tolls
//   per-km rate  = live market index median for the lane+class (≥ 5 samples), else class benchmark × lane imbalance
// Shipper price   = payout + platform fee (contract lanes: the contracted rate)
// Platform fee    = max(take rate × payout, ₹300, floor(COGS))
// P12 floor       = fee > COGS  AND  COGS × 100 ≤ (fee − COGS) × 15   (COGS ≤ 15% of net contribution)
// Ceiling payout  = shipper price − floor fee: the most the platform may ever offer a carrier (escalation cap).

import { estimateEmissions, vehicleClass, type EmissionEstimate, type LatLon, type SettlementTrack } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { unprocessable } from '../lib/errors.ts';
import { S } from '../platform/services.ts';
import { computeGst } from './tax.ts';

export const FIXED_TECH_COGS_MINOR = { maps: 50, registryChecks: 200, ewbGsp: 150, mediaStorage: 100, notifications: 100 };
const FIXED_COGS = Object.values(FIXED_TECH_COGS_MINOR).reduce((a, b) => a + b, 0); // 600 paise
export const PA_GATEWAY_BPS = 25;
export const MIN_PLATFORM_FEE_MINOR = 30_000; // ₹300

export function marginFloorOk(feeMinor: number, cogsMinor: number): boolean {
  return feeMinor > cogsMinor && cogsMinor * 100 <= (feeMinor - cogsMinor) * 15;
}

// Smallest fee satisfying the floor: fee ≥ cogs × 115 / 15.
export function floorFee(cogsMinor: number): number {
  return Math.ceil((cogsMinor * 115) / 15) + 1;
}

export function cogsFor(grossMinor: number, track: SettlementTrack): { total: number; breakdown: Record<string, number> } {
  const pa = track === 'PA_ESCROW' ? Math.ceil((grossMinor * PA_GATEWAY_BPS) / 10000) : 0;
  return { total: FIXED_COGS + pa, breakdown: { ...FIXED_TECH_COGS_MINOR, paGateway: pa } };
}

const INSURANCE_BPS: Record<string, number> = { GENERAL: 8, FMCG: 8, TEXTILES: 9, ELECTRONICS: 15, AUTO_PARTS: 10, STEEL: 6, CEMENT: 5, AGRI: 9, PHARMA: 12, CHEMICALS: 18, FURNITURE: 10, MACHINERY: 12, PERISHABLE: 18, E_COMMERCE: 12, HAZARDOUS: 25 };

export function insurancePremium(cargoValueMinor: number, cargoType: string): number {
  if (cargoValueMinor <= 0) return 0;
  return Math.max(15_000, Math.ceil((cargoValueMinor * (INSURANCE_BPS[cargoType] ?? 10)) / 10000));
}

export interface QuoteInput {
  origin: LatLon & { code?: string | null; region?: string | null; state?: string | null };
  dest: LatLon & { code?: string | null; region?: string | null; state?: string | null };
  vehicleClass: string;
  weightKg: number;
  cargoType: string;
  hazmat: boolean;
  pickupAt: Date;
  settlementTrack: SettlementTrack;
  cargoValueMinor: number;
  insuranceOpted: boolean;
  contractRateMinor?: number | null;
  backhaulMatched?: boolean;
}

export interface Benchmark {
  source: 'MARKET_INDEX' | 'CLASS_BENCHMARK';
  samples: number;
  lowPerKmMinor: number;
  medianPerKmMinor: number;
  highPerKmMinor: number;
  lowMinor: number;
  medianMinor: number;
  highMinor: number;
  demandSupplyRatio: number;
}

export interface QuoteResult {
  distanceKm: number;
  transitMin: number;
  routeProvider: string;
  path: LatLon[];
  shipper: {
    priceMinor: number;
    gstRegime: string;
    gstMode: string;
    gstMinor: number;
    reverseChargeMinor: number;
    totalMinor: number;
    lines: Array<{ label: string; amountMinor: number }>;
  };
  internal: {
    carrierPayoutMinor: number;
    ceilingPayoutMinor: number;
    platformFeeMinor: number;
    cogsMinor: number;
    cogsBreakdown: Record<string, number>;
    rateSource: 'MARKET_INDEX' | 'CLASS_BENCHMARK' | 'CONTRACT';
    factors: Record<string, number>;
  };
  benchmark: Benchmark;
  carbon: EmissionEstimate;
}

export function laneKey(o: { code?: string | null; region?: string | null }, d: { code?: string | null; region?: string | null }): { exact: string | null; regional: string | null } {
  return { exact: o.code && d.code ? `${o.code}>${d.code}` : null, regional: o.region && d.region ? `${o.region}>${d.region}` : null };
}

export async function lookupBenchmark(sql: Sql, input: Pick<QuoteInput, 'origin' | 'dest' | 'vehicleClass'>, distanceKm: number): Promise<Benchmark> {
  const cls = vehicleClass(input.vehicleClass);
  const keys = laneKey(input.origin, input.dest);
  const rows = await sql.query<{ lane_key: string; samples: number; p25_per_km_minor: number; median_per_km_minor: number; p75_per_km_minor: number; ewma_per_km_minor: number; demand_supply_ratio: number }>(
    `SELECT DISTINCT ON (lane_key) lane_key, samples, p25_per_km_minor, median_per_km_minor, p75_per_km_minor, ewma_per_km_minor, demand_supply_ratio
       FROM intel.rate_index WHERE vehicle_class = $1 AND lane_key = ANY($2) ORDER BY lane_key, as_of DESC`,
    [input.vehicleClass, [keys.exact, keys.regional].filter(Boolean)],
  );
  const best = rows.find((r) => r.lane_key === keys.exact && r.samples >= 5) ?? rows.find((r) => r.lane_key === keys.regional && r.samples >= 5);
  if (best) {
    const med = Math.round((best.median_per_km_minor + best.ewma_per_km_minor) / 2);
    return {
      source: 'MARKET_INDEX',
      samples: best.samples,
      lowPerKmMinor: best.p25_per_km_minor,
      medianPerKmMinor: med,
      highPerKmMinor: best.p75_per_km_minor,
      lowMinor: best.p25_per_km_minor * distanceKm,
      medianMinor: med * distanceKm,
      highMinor: best.p75_per_km_minor * distanceKm,
      demandSupplyRatio: Number(best.demand_supply_ratio) || 1,
    };
  }
  const base = cls.ratePerKmMinor * taper(distanceKm);
  return {
    source: 'CLASS_BENCHMARK',
    samples: 0,
    lowPerKmMinor: Math.round(base * 0.9),
    medianPerKmMinor: Math.round(base),
    highPerKmMinor: Math.round(base * 1.12),
    lowMinor: Math.round(base * 0.9 * distanceKm),
    medianMinor: Math.round(base * distanceKm),
    highMinor: Math.round(base * 1.12 * distanceKm),
    demandSupplyRatio: 1,
  };
}

// Long hauls price lower per km; short urban hops higher.
export function taper(distanceKm: number): number {
  if (distanceKm < 100) return 1.35;
  if (distanceKm < 300) return 1.15;
  if (distanceKm < 800) return 1.0;
  return 0.92;
}

function urgency(pickupAt: Date): number {
  const leadH = (pickupAt.getTime() - Date.now()) / 3_600_000;
  if (leadH < 6) return 1.12;
  if (leadH < 24) return 1.06;
  if (leadH > 72) return 0.97;
  return 1;
}

const round = (v: number, step: number) => Math.round(v / step) * step;

export async function computeQuote(sql: Sql, input: QuoteInput): Promise<QuoteResult> {
  const cls = vehicleClass(input.vehicleClass);
  if (input.weightKg > cls.capacityKg) {
    throw unprocessable('OVER_CAPACITY', `${input.weightKg} kg exceeds the ${cls.label} payload of ${cls.capacityKg} kg`, { capacityKg: cls.capacityKg });
  }
  const route = await S.adapters.maps.route(input.origin, input.dest, input.vehicleClass);
  const distanceKm = route.distanceKm;
  const bench = await lookupBenchmark(sql, input, distanceKm);

  const factors = {
    taper: bench.source === 'MARKET_INDEX' ? 1 : 1, // benchmark already tapered
    urgency: urgency(input.pickupAt),
    hazard: input.hazmat ? 1.15 : 1,
    imbalance: Math.max(0.9, Math.min(1.2, 1 + (bench.demandSupplyRatio - 1) * 0.25)),
  };
  const linehaul = bench.medianPerKmMinor * distanceKm * factors.urgency * factors.hazard * factors.imbalance;
  const tolls = cls.tollPerKmMinor * distanceKm;
  let payout = round(Math.max(cls.minChargeMinor, linehaul) + tolls, 5000);

  const insurance = input.insuranceOpted ? insurancePremium(input.cargoValueMinor, input.cargoType) : 0;
  let rateSource: QuoteResult['internal']['rateSource'] = bench.source;
  let price: number;
  let fee: number;
  let cogs: ReturnType<typeof cogsFor>;

  if (input.contractRateMinor) {
    rateSource = 'CONTRACT';
    price = input.contractRateMinor;
    cogs = cogsFor(price, input.settlementTrack);
    const minFee = Math.max(floorFee(cogs.total), MIN_PLATFORM_FEE_MINOR);
    payout = Math.min(payout, price - minFee);
    fee = price - payout;
    // A contract can protect the platform margin and still be unfillable: refuse lanes no carrier would take.
    if (payout > 0 && payout < bench.lowMinor * 0.5) {
      throw unprocessable('CONTRACT_RATE_UNVIABLE', 'The contracted lane rate leaves the carrier under half the market rate — no carrier will accept it. Renegotiate the lane rate.', { contractRateMinor: price, marketLowMinor: bench.lowMinor });
    }
  } else {
    const takeFee = Math.ceil((payout * S.cfg.platformTakeRateBps) / 10000);
    // COGS depends on the gross (PA gateway bps); iterate once to converge.
    cogs = cogsFor(payout + takeFee, input.settlementTrack);
    fee = Math.max(takeFee, MIN_PLATFORM_FEE_MINOR, floorFee(cogs.total));
    price = round(payout + fee, 1000);
    fee = price - payout;
    cogs = cogsFor(price, input.settlementTrack);
    if (!marginFloorOk(fee, cogs.total)) {
      fee = floorFee(cogs.total);
      price = payout + fee;
    }
  }
  if (!marginFloorOk(fee, cogs.total)) {
    throw unprocessable('MARGIN_FLOOR_VIOLATION', 'Quote would breach the P12 contribution-margin floor (COGS must stay ≤ 15% of net contribution)', { feeMinor: fee, cogsMinor: cogs.total });
  }
  if (payout <= 0) throw unprocessable('MARGIN_FLOOR_VIOLATION', 'Contract rate is too low to pay a carrier and cover platform costs');

  const ceiling = price - Math.max(floorFee(cogs.total), MIN_PLATFORM_FEE_MINOR);
  const gstRegime = S.cfg.platformGstRegime;
  const interstate = !!input.origin.state && !!input.dest.state && input.origin.state !== input.dest.state;
  const gst = computeGst(price + insurance, gstRegime, interstate);
  const lines = [{ label: `Freight · ${cls.label} · ${distanceKm} km`, amountMinor: price }];
  if (insurance) lines.push({ label: 'Cargo insurance (all-risk, partner insurer)', amountMinor: insurance });
  return {
    distanceKm,
    transitMin: route.durationMin,
    routeProvider: route.provider,
    path: route.path,
    shipper: {
      priceMinor: price + insurance,
      gstRegime,
      gstMode: gst.mode,
      gstMinor: gst.chargedMinor,
      reverseChargeMinor: gst.reverseChargeMinor,
      totalMinor: price + insurance + gst.chargedMinor,
      lines,
    },
    internal: { carrierPayoutMinor: payout, ceilingPayoutMinor: Math.max(payout, ceiling), platformFeeMinor: fee, cogsMinor: cogs.total, cogsBreakdown: cogs.breakdown, rateSource, factors },
    benchmark: bench,
    carbon: estimateEmissions(distanceKm, cls, input.weightKg, input.backhaulMatched ?? false),
  };
}
