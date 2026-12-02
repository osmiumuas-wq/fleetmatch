// Ground-level economics for Indian road freight: truck cost model, load profitability, detention at docks,
// state-wise diesel planning and driver fatigue rules. Pure functions shared by the API and the web app.
//
// Research basis (indicative; confirm locally): fuel is 40–50% of a truck's running cost, tolls ~14%, EMI ~17%,
// wages ~11%; heavy trucks cost roughly ₹18–25/km all-in; drivers earn ₹18,000–25,000/month plus allowances;
// diesel prices differ by state because of VAT. Motor Transport Workers Act 1961: at most 8 h driving a day and
// 48 h a week, with a rest after 5 h of continuous driving; surveys report drivers averaging ~12 h a day.

import { vehicleClass, type VehicleClass } from './vehicles.ts';
import { haversineKm, interpolate, nearestPlace, type LatLon } from './geo.ts';

// ---------------------------------------------------------------- truck cost model
export interface TruckCostProfile {
  emiMinorMonth: number;
  insuranceMinorYear: number;
  permitTaxMinorYear: number;
  driverSalaryMinorMonth: number;
  maintenancePerKmMinor: number;
  tyrePerKmMinor: number;
  mileageKmpl: number;
  dieselPerLitreMinor: number;
  targetKmMonth: number;
}

// Indicative defaults by size; every fleet overrides them with its own numbers.
export function defaultCostProfile(cls: VehicleClass): TruckCostProfile {
  const heavy = cls.capacityKg >= 15000;
  const medium = cls.capacityKg >= 6000;
  return {
    emiMinorMonth: heavy ? 75_000_00 : medium ? 45_000_00 : 16_000_00,
    insuranceMinorYear: heavy ? 1_20_000_00 : medium ? 70_000_00 : 30_000_00,
    permitTaxMinorYear: heavy ? 60_000_00 : medium ? 35_000_00 : 12_000_00,
    driverSalaryMinorMonth: heavy ? 25_000_00 : medium ? 22_000_00 : 18_000_00,
    maintenancePerKmMinor: heavy ? 150 : medium ? 120 : 80,
    tyrePerKmMinor: heavy ? 220 : medium ? 140 : 90,
    mileageKmpl: cls.mileageKmpl,
    dieselPerLitreMinor: 96_00,
    targetKmMonth: heavy ? 9000 : medium ? 7000 : 5000,
  };
}

export function fixedPerMonthMinor(p: TruckCostProfile): number {
  return p.emiMinorMonth + Math.round(p.insuranceMinorYear / 12) + Math.round(p.permitTaxMinorYear / 12) + p.driverSalaryMinorMonth;
}

export function costPerKm(p: TruckCostProfile, cls: VehicleClass) {
  const fuel = Math.round(p.dieselPerLitreMinor / Math.max(1, p.mileageKmpl));
  const variable = fuel + p.maintenancePerKmMinor + p.tyrePerKmMinor + cls.tollPerKmMinor;
  const fixed = Math.round(fixedPerMonthMinor(p) / Math.max(500, p.targetKmMonth));
  return { fuel, maintenance: p.maintenancePerKmMinor, tyres: p.tyrePerKmMinor, tolls: cls.tollPerKmMinor, variable, fixed, total: variable + fixed };
}

export interface LoadProfit {
  payoutMinor: number;
  loadedKm: number;
  emptyKm: number;
  costMinor: number;
  profitMinor: number;
  marginPct: number;
  breakEvenPerKmMinor: number;
  verdict: 'GOOD' | 'THIN' | 'LOSS';
  lines: Array<{ label: string; amountMinor: number }>;
}

// Would this load make money for THIS truck? Includes the empty run to the pickup.
export function loadProfit(payoutMinor: number, loadedKm: number, emptyKm: number, p: TruckCostProfile, cls: VehicleClass): LoadProfit {
  const c = costPerKm(p, cls);
  const km = loadedKm + emptyKm;
  const lines = [
    { label: 'Diesel', amountMinor: c.fuel * km },
    { label: 'Tolls (estimate)', amountMinor: c.tolls * loadedKm + Math.round(c.tolls * emptyKm * 0.5) },
    { label: 'Tyres & maintenance', amountMinor: (c.tyres + c.maintenance) * km },
    { label: 'Fixed costs share (EMI, insurance, permit, salary)', amountMinor: c.fixed * km },
  ];
  const cost = lines.reduce((s, l) => s + l.amountMinor, 0);
  const profit = payoutMinor - cost;
  const margin = payoutMinor ? (profit / payoutMinor) * 100 : 0;
  return { payoutMinor, loadedKm, emptyKm, costMinor: cost, profitMinor: profit, marginPct: Math.round(margin * 10) / 10, breakEvenPerKmMinor: loadedKm ? Math.round(cost / loadedKm) : 0, verdict: profit < 0 ? 'LOSS' : margin < 8 ? 'THIN' : 'GOOD', lines };
}

// ---------------------------------------------------------------- detention at loading/unloading docks
export const DETENTION_DEFAULTS = { freeHours: 6, dayRateMinor: { light: 1_000_00, medium: 1_800_00, heavy: 2_800_00 } };

export function detentionDayRateMinor(cls: VehicleClass): number {
  return cls.capacityKg >= 15000 ? DETENTION_DEFAULTS.dayRateMinor.heavy : cls.capacityKg >= 6000 ? DETENTION_DEFAULTS.dayRateMinor.medium : DETENTION_DEFAULTS.dayRateMinor.light;
}

export function detentionCharge(arrivedAt: string | Date, releasedAt: string | Date, freeHours: number, dayRateMinor: number) {
  const dwellMin = Math.max(0, Math.round((new Date(releasedAt).getTime() - new Date(arrivedAt).getTime()) / 60_000));
  const billableMin = Math.max(0, dwellMin - freeHours * 60);
  const billableHours = Math.ceil(billableMin / 60);
  return { dwellMin, freeMin: freeHours * 60, billableMin, billableHours, amountMinor: Math.round((billableHours * dayRateMinor) / 24) };
}

// ---------------------------------------------------------------- diesel planning across states
export interface FuelPrice { state: string; perLitreMinor: number; asOf: string; source?: string | null }

export function statesAlong(a: LatLon, b: LatLon, samples = 24): Array<{ state: string; km: number }> {
  const total = haversineKm(a, b);
  const out: Array<{ state: string; km: number }> = [];
  for (let i = 0; i <= samples; i++) {
    const p = interpolate(a, b, i / samples);
    const st = nearestPlace(p).place.state;
    if (!out.length || out[out.length - 1]!.state !== st) out.push({ state: st, km: Math.round(total * (i / samples)) });
  }
  return out;
}

export const TANK_LITRES = (cls: VehicleClass) => (cls.capacityKg >= 20000 ? 400 : cls.capacityKg >= 15000 ? 300 : cls.capacityKg >= 6000 ? 160 : 60);

export function refuelPlan(a: LatLon, b: LatLon, roadKmTotal: number, cls: VehicleClass, prices: FuelPrice[], fallbackMinor: number) {
  const price = (s: string) => prices.find((x) => x.state === s)?.perLitreMinor ?? null;
  const seq = statesAlong(a, b).map((s) => ({ ...s, perLitreMinor: price(s.state), known: price(s.state) !== null }));
  const litresNeeded = Math.ceil(roadKmTotal / Math.max(1, cls.mileageKmpl));
  const tank = TANK_LITRES(cls);
  const originPrice = seq[0]?.perLitreMinor ?? fallbackMinor;
  const known = seq.filter((s) => s.known);
  const cheapest = known.length ? known.reduce((m, s) => (s.perLitreMinor! < m.perLitreMinor! ? s : m)) : null;
  const buyAtCheapest = cheapest ? Math.min(litresNeeded, tank) : 0;
  const naiveCost = litresNeeded * originPrice;
  const planCost = cheapest ? buyAtCheapest * cheapest.perLitreMinor! + (litresNeeded - buyAtCheapest) * originPrice : naiveCost;
  return { states: seq, litresNeeded, tankLitres: tank, cheapest: cheapest ? { state: cheapest.state, perLitreMinor: cheapest.perLitreMinor!, atKm: cheapest.km } : null, naiveCostMinor: naiveCost, planCostMinor: planCost, savingMinor: Math.max(0, naiveCost - planCost) };
}

// ---------------------------------------------------------------- driver fatigue (Motor Transport Workers Act 1961)
export const FATIGUE_RULES = { maxContinuousMin: 5 * 60, minBreakMin: 30, maxDailyMin: 8 * 60, maxWeeklyMin: 48 * 60, nightStartHourIst: 0, nightEndHourIst: 5 };

export interface FatigueInput { continuousMin: number; last24hMin: number; last7dMin: number; nightMin24h: number; minutesSinceBreak: number }

export function fatigueAssessment(f: FatigueInput) {
  const r = FATIGUE_RULES;
  const reasons: string[] = [];
  let score = 0;
  score += Math.min(45, (f.continuousMin / r.maxContinuousMin) * 35);
  score += Math.min(30, (f.last24hMin / r.maxDailyMin) * 20);
  score += Math.min(15, (f.nightMin24h / 120) * 10);
  score += Math.min(10, (f.last7dMin / r.maxWeeklyMin) * 8);
  if (f.continuousMin >= r.maxContinuousMin) reasons.push(`Driving ${Math.floor(f.continuousMin / 60)}h ${f.continuousMin % 60}m without a ${r.minBreakMin}-minute break (limit 5 h)`);
  else if (f.continuousMin >= r.maxContinuousMin - 45) reasons.push(`Break due within ${r.maxContinuousMin - f.continuousMin} minutes`);
  if (f.last24hMin > r.maxDailyMin) reasons.push(`${Math.round(f.last24hMin / 6) / 10} h driven in the last 24 h (limit 8 h)`);
  if (f.last7dMin > r.maxWeeklyMin) reasons.push(`${Math.round(f.last7dMin / 60)} h driven this week (limit 48 h)`);
  if (f.nightMin24h >= 90) reasons.push(`${Math.round(f.nightMin24h / 6) / 10} h of night driving (00:00–05:00), the highest-risk hours`);
  const s = Math.round(Math.min(100, score));
  const level = f.continuousMin >= r.maxContinuousMin || f.last24hMin > r.maxDailyMin + 120 || s >= 75 ? 'REST_NOW' : s >= 50 || f.continuousMin >= r.maxContinuousMin - 45 || f.last24hMin > r.maxDailyMin ? 'REST_SOON' : 'OK';
  return { score: s, level: level as 'OK' | 'REST_SOON' | 'REST_NOW', reasons, breakDueInMin: Math.max(0, r.maxContinuousMin - f.continuousMin) };
}

// Turns time-ordered pings into driving minutes (speed > 5 km/h; gaps > 20 min are not driving).
export function drivingFromPings(pings: Array<{ at: number; speedKmh: number | null }>, now: number) {
  const sorted = [...pings].sort((a, b) => a.at - b.at);
  let last24 = 0;
  let last7d = 0;
  let night = 0;
  let continuous = 0;
  let lastMoving: number | null = null;
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const gap = (b.at - a.at) / 60_000;
    const moving = (a.speedKmh ?? 0) > 5 && (b.speedKmh ?? 0) > 5 && gap <= 20;
    if (moving) {
      if (b.at > now - 7 * 86_400_000) last7d += gap;
      if (b.at > now - 86_400_000) {
        last24 += gap;
        const istHour = new Date(b.at + 5.5 * 3_600_000).getUTCHours();
        if (istHour >= FATIGUE_RULES.nightStartHourIst && istHour < FATIGUE_RULES.nightEndHourIst) night += gap;
      }
      continuous += gap;
      lastMoving = b.at;
    } else if (gap >= FATIGUE_RULES.minBreakMin) continuous = 0;
  }
  if (lastMoving !== null && (now - lastMoving) / 60_000 >= FATIGUE_RULES.minBreakMin) continuous = 0;
  return { continuousMin: Math.round(continuous), last24hMin: Math.round(last24), last7dMin: Math.round(last7d), nightMin24h: Math.round(night), minutesSinceBreak: Math.round(continuous) };
}

// ---------------------------------------------------------------- checkpoints
export const CHECKPOINT_KINDS = ['POLICE', 'RTO', 'GST_MOBILE_SQUAD', 'FOREST', 'STATE_BORDER', 'WEIGHBRIDGE_CHECK', 'OTHER'] as const;
export type CheckpointKind = (typeof CHECKPOINT_KINDS)[number];
export const CHECKPOINT_OUTCOMES = ['CLEARED', 'FINE_WITH_RECEIPT', 'GOODS_DETAINED', 'VEHICLE_DETAINED', 'UNOFFICIAL_DEMAND'] as const;

export const GST_INTERCEPTION_GUIDE = [
  'Stay calm and hand over the e-way bill, invoice or delivery challan, and the LR.',
  'The officer records your statement in FORM GST MOV-01.',
  'If goods are to be checked, you get an inspection order in FORM GST MOV-02 — ask for a copy and note its number.',
  'Inspection must be finished within 3 working days of MOV-02 (longer only with a recorded extension).',
  'Your consignor and FleetMatch support are alerted now so the right documents reach the officer quickly.',
] as const;

