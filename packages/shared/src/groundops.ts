// Ground operations: city truck no-entry windows, an honest ETA that respects legal driving limits and those
// windows, dock appointment slots, and tyre layouts. Pure functions shared by the API, web portals and driver app.

import { FATIGUE_RULES } from './economics.ts';

// ---------------------------------------------------------------- city no-entry windows (IST)
export interface EntryWindow { from: string; to: string } // "HH:MM" IST; from > to crosses midnight
export interface CityRestriction {
  id?: string;
  placeCode: string;
  city: string;
  minGvwKg: number; // applies to vehicles at or above this registered GVW
  windows: EntryWindow[]; // trucks may NOT enter during these windows
  days: number[] | null; // 0 = Sunday … 6 = Saturday; null = every day
  exempt?: string | null;
  scope?: string | null;
  status: 'IN_FORCE' | 'INDICATIVE' | 'PROPOSED';
  source?: string | null;
  verifiedOn?: string | null;
}

const IST_MIN = 330;
const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0); };
const istParts = (at: Date) => { const d = new Date(at.getTime() + IST_MIN * 60_000); return { minute: d.getUTCHours() * 60 + d.getUTCMinutes(), day: d.getUTCDay() }; };
const fmt = (m: number) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function inWindow(minute: number, w: EntryWindow) {
  const a = toMin(w.from);
  const b = toMin(w.to);
  return a <= b ? minute >= a && minute < b : minute >= a || minute < b;
}

// Minutes from `minute` until the window ends.
function minutesToOpen(minute: number, w: EntryWindow) {
  const b = toMin(w.to);
  return (b - minute + 1440) % 1440 || 1440;
}

export interface EntryCheck { blocked: boolean; city: string; window: string | null; opensAt: string | null; waitMin: number; status: CityRestriction['status']; exempt: string | null; scope: string | null; source: string | null }

// Is a truck of this GVW barred from entering the city at `at`? Returns how long it must wait.
export function entryCheck(rules: CityRestriction[], placeCode: string, gvwKg: number, at: Date): EntryCheck | null {
  const applicable = rules.filter((r) => r.placeCode === placeCode && gvwKg >= r.minGvwKg && r.status !== 'PROPOSED');
  if (!applicable.length) return null;
  let t = at;
  let total = 0;
  let hit: { r: CityRestriction; w: EntryWindow } | null = null;
  // Windows can chain (e.g. two peak blocks); walk forward until the truck is clear, at most a day.
  for (let guard = 0; guard < 6; guard++) {
    const { minute, day } = istParts(t);
    const cur = applicable.flatMap((r) => (r.days && !r.days.includes(day) ? [] : r.windows.filter((w) => inWindow(minute, w)).map((w) => ({ r, w }))))[0];
    if (!cur) break;
    hit ??= cur;
    const wait = minutesToOpen(minute, cur.w);
    total += wait;
    t = new Date(t.getTime() + wait * 60_000);
    if (total >= 1440) break;
  }
  const r = hit?.r ?? applicable[0]!;
  return {
    blocked: total > 0,
    city: r.city,
    window: hit ? `${hit.w.from}–${hit.w.to}` : r.windows.map((w) => `${w.from}–${w.to}`).join(', '),
    opensAt: total > 0 ? fmt(istParts(t).minute) : null,
    waitMin: total,
    status: r.status,
    exempt: r.exempt ?? null,
    scope: r.scope ?? null,
    source: r.source ?? null,
  };
}

// ---------------------------------------------------------------- honest ETA
export interface PlanSegment { kind: 'DRIVE' | 'BREAK' | 'REST' | 'WAIT_NO_ENTRY'; startAt: string; endAt: string; minutes: number; km?: number; note?: string }
export interface HonestPlan { departAt: string; arriveAt: string; naiveArriveAt: string; driveMin: number; breakMin: number; restMin: number; waitMin: number; extraMin: number; segments: PlanSegment[]; entry: EntryCheck | null; drivers: 1 | 2 }

// A plan a driver can legally keep: a 30-minute break after 5 h of driving and, for one driver, no more than
// 8 h at the wheel in a day before an overnight rest (Motor Transport Workers Act limits). A two-driver crew
// swaps at each break and drives up to 16 h a day. Arrival is then pushed past any city no-entry window.
export function honestPlan(o: { departAt: Date; distanceKm: number; avgSpeedKmh: number; drivers?: 1 | 2; restMin?: number; destination?: { placeCode: string; gvwKg: number; rules: CityRestriction[] } }): HonestPlan {
  const drivers = o.drivers ?? 1;
  const dailyMax = drivers === 2 ? 16 * 60 : FATIGUE_RULES.maxDailyMin;
  const restMin = o.restMin ?? 8 * 60;
  const totalDrive = Math.max(1, Math.round((o.distanceKm / Math.max(5, o.avgSpeedKmh)) * 60));
  const segs: PlanSegment[] = [];
  let t = o.departAt.getTime();
  let left = totalDrive;
  let dayDrive = 0;
  let breakMin = 0;
  let rest = 0;
  const push = (kind: PlanSegment['kind'], minutes: number, extra: Partial<PlanSegment> = {}) => {
    segs.push({ kind, startAt: new Date(t).toISOString(), endAt: new Date(t + minutes * 60_000).toISOString(), minutes, ...extra });
    t += minutes * 60_000;
  };
  while (left > 0) {
    const stint = Math.min(left, FATIGUE_RULES.maxContinuousMin, dailyMax - dayDrive);
    push('DRIVE', stint, { km: Math.round((stint / totalDrive) * o.distanceKm) });
    left -= stint;
    dayDrive += stint;
    if (left <= 0) break;
    if (dayDrive >= dailyMax) {
      push('REST', restMin, { note: drivers === 2 ? 'Crew rest' : 'Overnight rest — daily driving limit reached' });
      rest += restMin;
      dayDrive = 0;
    } else {
      push('BREAK', FATIGUE_RULES.minBreakMin, { note: drivers === 2 ? 'Driver swap and break' : '30-minute break after 5 h' });
      breakMin += FATIGUE_RULES.minBreakMin;
    }
  }
  let entry: EntryCheck | null = null;
  let wait = 0;
  if (o.destination) {
    entry = entryCheck(o.destination.rules, o.destination.placeCode, o.destination.gvwKg, new Date(t));
    if (entry?.blocked) {
      wait = entry.waitMin;
      push('WAIT_NO_ENTRY', wait, { note: `${entry.city} closed to trucks ${entry.window}; enter at ${entry.opensAt}` });
    }
  }
  const naive = o.departAt.getTime() + totalDrive * 60_000;
  return { departAt: o.departAt.toISOString(), arriveAt: new Date(t).toISOString(), naiveArriveAt: new Date(naive).toISOString(), driveMin: totalDrive, breakMin, restMin: rest, waitMin: wait, extraMin: Math.round((t - naive) / 60_000), segments: segs, entry, drivers };
}

// ---------------------------------------------------------------- dock appointments
export interface DockSpec { openFrom: string; openTo: string; slotMin: number; bays: number }
export const DOCK_GRACE_MIN = 60; // arriving later than slot end + grace forfeits detention for that stop

// Slot starts for one IST day, as UTC instants. `dayIst` is "YYYY-MM-DD".
export function dockSlots(spec: DockSpec, dayIst: string): Array<{ start: Date; end: Date }> {
  const midnightUtc = new Date(`${dayIst}T00:00:00Z`).getTime() - IST_MIN * 60_000;
  const a = toMin(spec.openFrom);
  let b = toMin(spec.openTo);
  if (b <= a) b += 1440;
  const out: Array<{ start: Date; end: Date }> = [];
  for (let m = a; m + spec.slotMin <= b; m += spec.slotMin) out.push({ start: new Date(midnightUtc + m * 60_000), end: new Date(midnightUtc + (m + spec.slotMin) * 60_000) });
  return out;
}

export function istDay(at: Date): string {
  return new Date(at.getTime() + IST_MIN * 60_000).toISOString().slice(0, 10);
}

// Detention clock with an appointment: waiting before the slot is the carrier's choice; arriving after the
// slot (plus grace) is the carrier's fault and forfeits the claim.
export function appointmentAdjust(arrivedAt: Date, slotStart: Date, slotEnd: Date): { clockFrom: Date; missed: boolean; lateMin: number } {
  const lateMin = Math.max(0, Math.round((arrivedAt.getTime() - slotEnd.getTime()) / 60_000));
  return { clockFrom: arrivedAt < slotStart ? slotStart : arrivedAt, missed: lateMin > DOCK_GRACE_MIN, lateMin };
}

// ---------------------------------------------------------------- tyres
export const TYRE_RULES = { legalMinTreadMm: 1.6, replaceAtMm: 3, newTreadMm: 16, rotateEveryKm: 10_000, inspectEveryDays: 30, maxRetreads: 2 };

// Wheel positions: steer axle (2 tyres) then dual-tyre axles (4 each) — L/R outer/inner.
export function tyrePositions(axles: number): string[] {
  const out = ['A1-L', 'A1-R'];
  for (let a = 2; a <= Math.max(2, axles); a++) out.push(`A${a}-LO`, `A${a}-LI`, `A${a}-RI`, `A${a}-RO`);
  return out;
}

export function tyreAlerts(t: { tread_mm: number | null; km_on_tyre: number; km_since_rotation: number; last_inspected_at: string | Date | null; position: string | null; retreads: number }) {
  const a: Array<{ code: string; level: 'bad' | 'warn'; text: string }> = [];
  const tread = t.tread_mm === null ? null : Number(t.tread_mm);
  if (tread !== null && tread <= TYRE_RULES.legalMinTreadMm) a.push({ code: 'BELOW_LEGAL', level: 'bad', text: `Tread ${tread} mm — at or below the 1.6 mm legal minimum` });
  else if (tread !== null && tread <= TYRE_RULES.replaceAtMm) a.push({ code: 'REPLACE', level: 'warn', text: `Tread ${tread} mm — ${t.retreads < TYRE_RULES.maxRetreads ? 'send for retreading' : 'replace'}` });
  if (t.position && t.km_since_rotation >= TYRE_RULES.rotateEveryKm) a.push({ code: 'ROTATE', level: 'warn', text: `${Math.round(t.km_since_rotation / 1000)}k km since last rotation` });
  const days = t.last_inspected_at ? (Date.now() - new Date(t.last_inspected_at).getTime()) / 86_400_000 : Infinity;
  if (t.position && days > TYRE_RULES.inspectEveryDays) a.push({ code: 'INSPECT', level: 'warn', text: days === Infinity ? 'Never inspected' : `Not inspected for ${Math.round(days)} days` });
  return a;
}
