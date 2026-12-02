// Cold chain: temperature excursions, time in range, mean kinetic temperature and a verdict for a reefer trip.
// Pure functions shared by the API (alerts, certificate) and the web (chart).

// A short excursion is tolerated (door opening at loading or delivery). Longer than this is a breach.
export const TEMP_GRACE_MIN = 15;
// A reefer door open longer than this while moving is an alert.
export const DOOR_OPEN_ALERT_MIN = 10;
// No reading for longer than this means the sensor (or the driver's log) has gone silent.
export const SENSOR_SILENT_MIN = 30;
// ΔH/R for mean kinetic temperature: 83.144 kJ/mol ÷ 8.3144 J/(mol·K) = 10,000 K (USP <1079>, ICH Q1A convention).
const MKT_DH_OVER_R = 10_000;

export interface TempReading { at: string | Date | number; tempC: number; doorOpen?: boolean }
export interface Excursion { start: number; end: number; minutes: number; kind: 'HIGH' | 'LOW'; peakC: number; breach: boolean; ongoing: boolean }

const ms = (x: string | Date | number) => (typeof x === 'number' ? x : new Date(x).getTime());
const sorted = (rs: TempReading[]) => [...rs].map((r) => ({ ...r, t: ms(r.at) })).sort((a, b) => a.t - b.t);
const outOf = (c: number, min: number | null, max: number | null) => (max !== null && c > max ? 'HIGH' : min !== null && c < min ? 'LOW' : null);

// Runs of consecutive readings outside [min, max]. A run ends at the first reading back in range.
export function excursions(rs: TempReading[], min: number | null, max: number | null, graceMin = TEMP_GRACE_MIN, now = Date.now()): Excursion[] {
  const out: Excursion[] = [];
  let cur: { start: number; kind: 'HIGH' | 'LOW'; peakC: number } | null = null;
  const close = (end: number, ongoing: boolean) => {
    if (!cur) return;
    const minutes = Math.round((end - cur.start) / 60_000);
    out.push({ start: cur.start, end, minutes, kind: cur.kind, peakC: cur.peakC, breach: minutes > graceMin, ongoing });
    cur = null;
  };
  const list = sorted(rs);
  for (const r of list) {
    const k = outOf(r.tempC, min, max);
    if (k) {
      if (!cur) cur = { start: r.t, kind: k, peakC: r.tempC };
      else if (k === 'HIGH' ? r.tempC > cur.peakC : r.tempC < cur.peakC) cur.peakC = r.tempC;
      if (k === 'HIGH') cur.kind = 'HIGH'; // a run that ever went warm is a warm excursion (the riskier one)
    } else close(r.t, false);
  }
  // Still out of range at the last reading: measure to now (or to the last reading if the data is historic).
  if (cur && list.length) close(Math.max(list[list.length - 1]!.t, Math.min(now, list[list.length - 1]!.t + SENSOR_SILENT_MIN * 60_000)), true);
  return out;
}

// Share of time in range, weighting each reading by the interval until the next one (gaps over 30 min are not counted).
export function timeInRange(rs: TempReading[], min: number | null, max: number | null): number | null {
  const list = sorted(rs);
  if (!list.length) return null;
  if (list.length === 1) return outOf(list[0]!.tempC, min, max) ? 0 : 100;
  let inMs = 0;
  let total = 0;
  for (let i = 0; i < list.length - 1; i++) {
    const dt = Math.min(list[i + 1]!.t - list[i]!.t, SENSOR_SILENT_MIN * 60_000);
    total += dt;
    if (!outOf(list[i]!.tempC, min, max)) inMs += dt;
  }
  return total ? Math.round((inMs / total) * 1000) / 10 : 100;
}

// Mean kinetic temperature: the single temperature with the same cumulative thermal stress as the varying profile.
export function meanKineticTemp(rs: TempReading[]): number | null {
  if (!rs.length) return null;
  const s = rs.reduce((a, r) => a + Math.exp(-MKT_DH_OVER_R / (r.tempC + 273.15)), 0) / rs.length;
  return Math.round((MKT_DH_OVER_R / -Math.log(s) - 273.15) * 10) / 10;
}

// Readings missing for longer than SENSOR_SILENT_MIN.
export function sensorGaps(rs: TempReading[]): Array<{ from: number; to: number; minutes: number }> {
  const list = sorted(rs);
  const gaps = [];
  for (let i = 1; i < list.length; i++) {
    const m = Math.round((list[i]!.t - list[i - 1]!.t) / 60_000);
    if (m > SENSOR_SILENT_MIN) gaps.push({ from: list[i - 1]!.t, to: list[i]!.t, minutes: m });
  }
  return gaps;
}

// Minutes the door has been open continuously up to the last reading (0 if closed).
export function doorOpenMinutes(rs: TempReading[]): number {
  const list = sorted(rs);
  let since: number | null = null;
  for (const r of list) since = r.doorOpen ? since ?? r.t : null;
  return since === null || !list.length ? 0 : Math.round((list[list.length - 1]!.t - since) / 60_000);
}

export type ColdVerdict = 'PASS' | 'WATCH' | 'FAIL' | 'NO_DATA';
export function coldChainSummary(rs: TempReading[], min: number | null, max: number | null, now = Date.now()) {
  if (!rs.length) return { verdict: 'NO_DATA' as ColdVerdict, excursions: [] as Excursion[], timeInRangePct: null, mktC: null, minC: null, maxC: null, avgC: null, gaps: [] as ReturnType<typeof sensorGaps>, doorOpenMin: 0, readings: 0 };
  const ex = excursions(rs, min, max, TEMP_GRACE_MIN, now);
  const temps = rs.map((r) => r.tempC);
  const verdict: ColdVerdict = ex.some((e) => e.breach) ? 'FAIL' : ex.length ? 'WATCH' : 'PASS';
  return {
    verdict,
    excursions: ex,
    timeInRangePct: timeInRange(rs, min, max),
    mktC: meanKineticTemp(rs),
    minC: Math.min(...temps),
    maxC: Math.max(...temps),
    avgC: Math.round((temps.reduce((a, b) => a + b, 0) / temps.length) * 10) / 10,
    gaps: sensorGaps(rs),
    doorOpenMin: doorOpenMinutes(rs),
    readings: rs.length,
  };
}

// Even thinning for charts: keeps the first, last and every out-of-range reading.
export function thinReadings<R extends TempReading>(rs: R[], maxPoints: number, min: number | null, max: number | null): R[] {
  if (rs.length <= maxPoints) return rs;
  const step = rs.length / maxPoints;
  const keep = new Set<number>([0, rs.length - 1]);
  for (let i = 0; i < maxPoints; i++) keep.add(Math.floor(i * step));
  rs.forEach((r, i) => outOf(r.tempC, min, max) && keep.add(i));
  return rs.filter((_, i) => keep.has(i));
}
