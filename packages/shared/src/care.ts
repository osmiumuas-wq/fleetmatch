// Driver food along the route, preventive maintenance, pre-trip inspections and driver scorecards.
// Pure functions shared by the API and the apps.

import type { HonestPlan } from './groundops.ts';
import type { LatLon } from './geo.ts';

// ---------------------------------------------------------------- food
export const DIETS = ['VEG', 'JAIN', 'EGG', 'NON_VEG'] as const;
export type Diet = (typeof DIETS)[number];
export const CUISINES = ['SOUTH_INDIAN', 'NORTH_INDIAN', 'PUNJABI', 'GUJARATI', 'RAJASTHANI', 'MAHARASHTRIAN', 'BENGALI', 'ODIA', 'BIHARI', 'ANDHRA', 'KERALA', 'CHINESE', 'SNACKS'] as const;
export type Cuisine = (typeof CUISINES)[number];
export const HEALTH_PREFS = ['LOW_SPICE', 'LOW_OIL', 'DIABETIC', 'HIGH_PROTEIN'] as const;
export type HealthPref = (typeof HEALTH_PREFS)[number];

export interface FoodProfile { diet: Diet; cuisines: Cuisine[]; health: HealthPref[] }
export const DEFAULT_FOOD_PROFILE: FoodProfile = { diet: 'NON_VEG', cuisines: [], health: [] };

// Menu item attributes kept in market.offerings.attributes.
export interface MenuAttrs { diet?: Diet; cuisine?: Cuisine; spice?: 0 | 1 | 2 | 3; healthy?: HealthPref[]; meal?: Array<'BREAKFAST' | 'LUNCH' | 'DINNER' | 'SNACK'> }

// Can someone with this diet eat this item? Items with no diet tag are treated as non-veg (safe default).
export function dietAllows(profile: Diet, item: Diet | undefined): boolean {
  const d = item ?? 'NON_VEG';
  if (profile === 'NON_VEG') return true;
  if (profile === 'EGG') return d !== 'NON_VEG';
  if (profile === 'VEG') return d === 'VEG' || d === 'JAIN';
  return d === 'JAIN';
}

export function menuScore(item: MenuAttrs, p: FoodProfile): number | null {
  if (!dietAllows(p.diet, item.diet)) return null;
  let s = 50;
  if (item.cuisine && p.cuisines.includes(item.cuisine)) s += 30;
  for (const h of p.health) {
    if (h === 'LOW_SPICE' && item.spice !== undefined) s += item.spice <= 1 ? 8 : -12;
    else if (item.healthy?.includes(h)) s += 10;
  }
  return s;
}

export type MealKind = 'BREAKFAST' | 'LUNCH' | 'DINNER' | 'TEA';
const IST = 330;
export function mealAt(at: Date): MealKind {
  const d = new Date(at.getTime() + IST * 60_000);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (m >= 6 * 60 + 30 && m < 10 * 60 + 30) return 'BREAKFAST';
  if (m >= 12 * 60 && m < 15 * 60 + 30) return 'LUNCH';
  if (m >= 19 * 60 && m < 23 * 60) return 'DINNER';
  return 'TEA';
}

export function pointAlong(a: LatLon, b: LatLon, frac: number): LatLon {
  const f = Math.max(0, Math.min(1, frac));
  return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
}

export interface MealStop { at: string; km: number; point: LatLon; kind: 'BREAK' | 'REST'; meal: MealKind; minutes: number }

// Where the truck will legally stop on this plan, and which meal falls there. A drive that crosses a meal
// window without a stop gets the next stop labelled with that meal, so lunch is never skipped for lack of a break.
export function mealStops(plan: HonestPlan, from: LatLon, to: LatLon, totalKm: number): MealStop[] {
  const out: MealStop[] = [];
  let km = 0;
  let missed: MealKind | null = null;
  for (const s of plan.segments) {
    if (s.kind === 'DRIVE') {
      const startMeal = mealAt(new Date(s.startAt));
      const endMeal = mealAt(new Date(s.endAt));
      if (startMeal !== 'TEA' && startMeal !== endMeal) missed = startMeal;
      km += s.km ?? 0;
      continue;
    }
    if (s.kind !== 'BREAK' && s.kind !== 'REST') continue;
    const here = mealAt(new Date(s.startAt));
    const meal = here !== 'TEA' ? here : missed ?? 'TEA';
    missed = null;
    out.push({ at: s.startAt, km: Math.round(km), point: pointAlong(from, to, totalKm ? km / totalKm : 0), kind: s.kind, meal, minutes: s.minutes });
  }
  return out;
}

export interface HygieneReview { food_fresh: boolean; water_safe: boolean; toilet_clean: boolean; felt_unwell: boolean; at: string | Date }
// 0–100, Bayesian-smoothed towards 60 with three neutral reviews so one rave or rant does not decide it.
// "Felt unwell" reports in the last 30 days weigh heavily; two or more lose the Clean badge outright.
export function hygieneScore(reviews: HygieneReview[], now = Date.now()) {
  const prior = 3;
  const pos = reviews.reduce((s, r) => s + (Number(r.food_fresh) + Number(r.water_safe) + Number(r.toilet_clean)) / 3, 0);
  const unwell30 = reviews.filter((r) => r.felt_unwell && now - new Date(r.at).getTime() < 30 * 86_400_000).length;
  const base = ((pos + prior * 0.6) / (reviews.length + prior)) * 100;
  const score = Math.max(0, Math.round(base - unwell30 * 15));
  return { score, reviews: reviews.length, unwell30, badge: (unwell30 >= 2 ? 'WARNING' : reviews.length >= 3 && score >= 70 ? 'CLEAN' : 'UNRATED') as 'CLEAN' | 'UNRATED' | 'WARNING' };
}

// ---------------------------------------------------------------- preventive maintenance
// Typical heavy-commercial service intervals. Defaults only — each fleet edits them to its OEM manual.
export const SERVICE_ITEMS = [
  { code: 'ENGINE_OIL', label: 'Engine oil & oil filter', everyKm: 30_000, everyDays: 180, critical: false },
  { code: 'FUEL_FILTER', label: 'Fuel filter & water separator', everyKm: 30_000, everyDays: 180, critical: false },
  { code: 'AIR_FILTER', label: 'Air filter', everyKm: 40_000, everyDays: 365, critical: false },
  { code: 'BRAKES', label: 'Brake lining, drums & air system', everyKm: 15_000, everyDays: 90, critical: true },
  { code: 'GREASING', label: 'Chassis greasing', everyKm: 5_000, everyDays: 30, critical: false },
  { code: 'GEAR_DIFF_OIL', label: 'Gearbox & differential oil', everyKm: 80_000, everyDays: 365, critical: false },
  { code: 'COOLANT', label: 'Coolant & radiator', everyKm: null, everyDays: 365, critical: false },
  { code: 'STEERING_SUSPENSION', label: 'Steering, king pins & leaf springs', everyKm: 20_000, everyDays: 120, critical: true },
  { code: 'BATTERY_ELECTRICAL', label: 'Battery, lights & wiring', everyKm: null, everyDays: 90, critical: false },
  { code: 'ALIGNMENT', label: 'Wheel alignment & balancing', everyKm: 20_000, everyDays: null, critical: false },
] as const;
export type ServiceItemCode = (typeof SERVICE_ITEMS)[number]['code'];

export const DUE_SOON_KM = 1_500;
export const DUE_SOON_DAYS = 10;
export function planStatus(p: { every_km: number | null; every_days: number | null; last_done_km: number | null; last_done_at: string | Date | null }, odoKm: number, now = Date.now()) {
  const dueInKm = p.every_km ? (p.last_done_km ?? 0) + p.every_km - odoKm : null;
  const dueInDays = p.every_days && p.last_done_at ? Math.floor((new Date(p.last_done_at).getTime() + p.every_days * 86_400_000 - now) / 86_400_000) : p.every_days ? 0 : null;
  const over = (dueInKm !== null && dueInKm < 0) || (dueInDays !== null && dueInDays < 0);
  const soon = (dueInKm !== null && dueInKm <= DUE_SOON_KM) || (dueInDays !== null && dueInDays <= DUE_SOON_DAYS);
  return { dueInKm, dueInDays, status: (over ? 'OVERDUE' : soon ? 'DUE_SOON' : 'OK') as 'OVERDUE' | 'DUE_SOON' | 'OK' };
}

// ---------------------------------------------------------------- pre-trip inspection (driver daily walk-around)
export const INSPECTION_ITEMS = [
  { code: 'TYRES', critical: true, en: 'Tyres: no cuts, bulges or low air', hi: 'टायर: कट, उभार या कम हवा नहीं', ta: 'டயர்: வெட்டு, வீக்கம், குறைந்த காற்று இல்லை' },
  { code: 'WHEEL_NUTS', critical: true, en: 'Wheel nuts tight', hi: 'पहियों के नट कसे हुए', ta: 'சக்கர நட்டுகள் இறுக்கமாக' },
  { code: 'BRAKES', critical: true, en: 'Brakes and air pressure OK', hi: 'ब्रेक और हवा का दबाव ठीक', ta: 'பிரேக் மற்றும் காற்று அழுத்தம் சரி' },
  { code: 'STEERING', critical: true, en: 'Steering has no play', hi: 'स्टीयरिंग में ढील नहीं', ta: 'ஸ்டீயரிங் தளர்வு இல்லை' },
  { code: 'LIGHTS', critical: true, en: 'Head, tail, brake and indicator lights work', hi: 'हेड, टेल, ब्रेक और इंडिकेटर लाइट चालू', ta: 'முன், பின், பிரேக், இண்டிகேட்டர் விளக்குகள் வேலை செய்கின்றன' },
  { code: 'REFLECTORS', critical: false, en: 'Reflective tape and reflectors clean', hi: 'रिफ्लेक्टर टेप साफ़', ta: 'பிரதிபலிப்பு டேப் சுத்தம்' },
  { code: 'LEAKS', critical: false, en: 'No oil, fuel or coolant leak', hi: 'तेल, डीज़ल या कूलेंट का रिसाव नहीं', ta: 'எண்ணெய், டீசல், கூலண்ட் கசிவு இல்லை' },
  { code: 'HORN_WIPERS', critical: false, en: 'Horn and wipers work', hi: 'हॉर्न और वाइपर चालू', ta: 'ஹாரன், வைப்பர் வேலை செய்கின்றன' },
  { code: 'MIRRORS', critical: false, en: 'Mirrors and glass not broken', hi: 'शीशे टूटे नहीं', ta: 'கண்ணாடிகள் உடையவில்லை' },
  { code: 'LOAD_SECURE', critical: true, en: 'Load tied and tarpaulin secure', hi: 'माल बंधा, तिरपाल सुरक्षित', ta: 'சரக்கு கட்டப்பட்டு தார்பாலின் பாதுகாப்பாக' },
  { code: 'SAFETY_KIT', critical: false, en: 'Fire extinguisher, first-aid kit, triangle', hi: 'अग्निशामक, फर्स्ट-एड, त्रिकोण', ta: 'தீயணைப்பான், முதலுதவி, முக்கோணம்' },
  { code: 'DOCUMENTS', critical: false, en: 'RC, insurance, permit, PUC, fitness on board', hi: 'RC, बीमा, परमिट, PUC, फिटनेस साथ में', ta: 'RC, காப்பீடு, அனுமதி, PUC, தகுதிச் சான்று உள்ளது' },
] as const;
export type InspectionCode = (typeof INSPECTION_ITEMS)[number]['code'];

// ---------------------------------------------------------------- driver scorecard
// Goods vehicles: 80 km/h on expressways and national highways under the 2018 MoRTH speed-limit notification.
export const SPEED_LIMIT_GOODS_KMH = 80;
export interface ScoreInput { kmDriven: number; overspeedEvents: number; hardStops: number; nightMin: number; fatigueAlerts: number; trips: number; onTimeTrips: number; cleanPods: number; fines: number; inspectionsDone: number; inspectionDays: number; ratingAvg: number | null }
export function driverScore(s: ScoreInput) {
  const per1000 = (n: number) => (s.kmDriven > 0 ? (n / s.kmDriven) * 1000 : 0);
  const parts = {
    speed: Math.max(0, 25 - per1000(s.overspeedEvents) * 5),
    smooth: Math.max(0, 15 - per1000(s.hardStops) * 5),
    rest: Math.max(0, 15 - s.fatigueAlerts * 3 - Math.floor(s.nightMin / 120)),
    onTime: s.trips ? (15 * s.onTimeTrips) / s.trips : 12,
    paperwork: s.trips ? (10 * s.cleanPods) / s.trips : 8,
    checks: s.inspectionDays ? Math.min(10, (10 * s.inspectionsDone) / s.inspectionDays) : 5,
    conduct: Math.max(0, 10 - s.fines * 3 - (s.ratingAvg !== null && s.ratingAvg < 4 ? (4 - s.ratingAvg) * 4 : 0)),
  };
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
  const tips: string[] = [];
  if (parts.speed < 20) tips.push(`Keep under ${SPEED_LIMIT_GOODS_KMH} km/h — most over-speed alerts are on open highway stretches.`);
  if (parts.smooth < 12) tips.push('Brake earlier and keep distance; sudden stops wear brakes and tyres.');
  if (parts.rest < 12) tips.push('Take the 30-minute break after 5 hours and avoid driving between midnight and 5 am.');
  if (parts.checks < 7) tips.push('Do the 2-minute walk-around check before each day’s driving.');
  if (parts.paperwork < 7) tips.push('Get a clear POD photo with the receiver’s stamp at every delivery.');
  return { score: Math.min(100, Math.max(0, score)), parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v * 10) / 10])) as Record<keyof typeof parts, number>, grade: (score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D') as 'A' | 'B' | 'C' | 'D', tips };
}

// Over-speed and hard-stop events from GPS pings (sorted by time). Consecutive pings above the limit count once.
export function speedEvents(pings: Array<{ at: number; speedKmh: number | null }>, limit = SPEED_LIMIT_GOODS_KMH) {
  let over = 0;
  let hard = 0;
  let inOver = false;
  for (let i = 0; i < pings.length; i++) {
    const v = pings[i]!.speedKmh ?? 0;
    if (v > limit + 2 && !inOver) { over++; inOver = true; } else if (v <= limit) inOver = false;
    const prev = pings[i - 1];
    if (prev && pings[i]!.at - prev.at <= 60_000 && (prev.speedKmh ?? 0) - v >= 40) hard++;
  }
  return { overspeedEvents: over, hardStops: hard };
}
