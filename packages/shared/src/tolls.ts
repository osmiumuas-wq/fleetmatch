// Toll intelligence: NHAI fee categories, a plaza master, route toll estimates and FASTag transaction checks.
//
// Category ratios follow the National Highways Fee (Determination of Rates and Collection) Rules 2008 base rates
// (car 0.65, LCV 1.05, bus/truck 2.20, 3-axle 2.40, HCM/EME 4–6 axle 3.45, oversized 7+ axle 4.20 per km).
// Plaza locations and car rates below are indicative demo data; production loads the IHMCL plaza master and the
// fee notification of each plaza.

import { distanceToSegmentKm, haversineKm, type LatLon } from './geo.ts';

export type TollCategory = 'CAR' | 'LCV' | 'BUS_TRUCK' | 'THREE_AXLE' | 'HCM' | 'OVERSIZED';

export const TOLL_CATEGORY_RATIO: Record<TollCategory, number> = { CAR: 1, LCV: 1.05 / 0.65, BUS_TRUCK: 2.2 / 0.65, THREE_AXLE: 2.4 / 0.65, HCM: 3.45 / 0.65, OVERSIZED: 4.2 / 0.65 };

export const TOLL_CATEGORY_LABEL: Record<TollCategory, string> = { CAR: 'Car / jeep / van', LCV: 'Light commercial', BUS_TRUCK: 'Bus / truck (2 axle)', THREE_AXLE: '3-axle commercial', HCM: 'HCM / EME (4–6 axle)', OVERSIZED: 'Oversized (7+ axle)' };

const ORDER: TollCategory[] = ['CAR', 'LCV', 'BUS_TRUCK', 'THREE_AXLE', 'HCM', 'OVERSIZED'];

export function tollCategoryFor(axles: number, gvwKg: number): TollCategory {
  if (gvwKg <= 7500) return 'LCV';
  if (axles <= 2) return 'BUS_TRUCK';
  if (axles === 3) return 'THREE_AXLE';
  if (axles <= 6) return 'HCM';
  return 'OVERSIZED';
}

export const categoryRank = (c: TollCategory) => ORDER.indexOf(c);

export interface TollPlaza extends LatLon {
  code: string;
  name: string;
  highway: string;
  state: string;
  carRateMinor: number; // single journey, car
}

// Indicative plaza master along the busiest freight corridors.
export const TOLL_PLAZAS: TollPlaza[] = [
  { code: 'TP-ATB', name: 'Attibele', highway: 'NH44', state: 'KA', lat: 12.778, lon: 77.771, carRateMinor: 60_00 },
  { code: 'TP-KGI', name: 'Krishnagiri', highway: 'NH44', state: 'TN', lat: 12.495, lon: 78.235, carRateMinor: 95_00 },
  { code: 'TP-OML', name: 'Omalur', highway: 'NH44', state: 'TN', lat: 11.745, lon: 78.04, carRateMinor: 90_00 },
  { code: 'TP-VGM', name: 'Vaiguntham', highway: 'NH544', state: 'TN', lat: 11.47, lon: 77.88, carRateMinor: 85_00 },
  { code: 'TP-VJM', name: 'Vijayamangalam', highway: 'NH544', state: 'TN', lat: 11.247, lon: 77.502, carRateMinor: 85_00 },
  { code: 'TP-PLK', name: 'Pallikonda', highway: 'NH48', state: 'TN', lat: 12.905, lon: 78.94, carRateMinor: 90_00 },
  { code: 'TP-SPB', name: 'Sriperumbudur', highway: 'NH48', state: 'TN', lat: 12.97, lon: 79.94, carRateMinor: 75_00 },
  { code: 'TP-PRN', name: 'Paranur', highway: 'NH45', state: 'TN', lat: 12.73, lon: 79.98, carRateMinor: 80_00 },
  { code: 'TP-NLM', name: 'Nelamangala', highway: 'NH48', state: 'KA', lat: 13.105, lon: 77.37, carRateMinor: 70_00 },
  { code: 'TP-HTG', name: 'Hattargi', highway: 'NH48', state: 'KA', lat: 16.08, lon: 74.56, carRateMinor: 105_00 },
  { code: 'TP-KNI', name: 'Kini', highway: 'NH48', state: 'MH', lat: 16.83, lon: 74.25, carRateMinor: 100_00 },
  { code: 'TP-KHS', name: 'Khed Shivapur', highway: 'NH48', state: 'MH', lat: 18.36, lon: 73.86, carRateMinor: 105_00 },
  { code: 'TP-KHP', name: 'Khalapur (Expressway)', highway: 'ME', state: 'MH', lat: 18.83, lon: 73.29, carRateMinor: 320_00 },
  { code: 'TP-CHT', name: 'Charoti', highway: 'NH48', state: 'MH', lat: 19.88, lon: 72.94, carRateMinor: 110_00 },
  { code: 'TP-BGW', name: 'Bhagwada', highway: 'NH48', state: 'GJ', lat: 20.43, lon: 72.93, carRateMinor: 115_00 },
  { code: 'TP-KRJ', name: 'Karjan', highway: 'NH48', state: 'GJ', lat: 22.05, lon: 73.12, carRateMinor: 110_00 },
  { code: 'TP-SJP', name: 'Shahjahanpur', highway: 'NH48', state: 'RJ', lat: 27.99, lon: 76.43, carRateMinor: 120_00 },
  { code: 'TP-KDL', name: 'Kherki Daula', highway: 'NH48', state: 'HR', lat: 28.4, lon: 76.99, carRateMinor: 80_00 },
  { code: 'TP-PNP', name: 'Panipat', highway: 'NH44', state: 'HR', lat: 29.36, lon: 76.97, carRateMinor: 150_00 },
  { code: 'TP-PDN', name: 'Pandharkawada', highway: 'NH44', state: 'MH', lat: 20.0, lon: 78.53, carRateMinor: 110_00 },
  { code: 'TP-RYK', name: 'Rayakal', highway: 'NH44', state: 'TS', lat: 17.03, lon: 78.3, carRateMinor: 120_00 },
  { code: 'TP-KMG', name: 'Kamareddy', highway: 'NH44', state: 'TS', lat: 18.32, lon: 78.34, carRateMinor: 105_00 },
  { code: 'TP-SRM', name: 'Sriperumbudur–Chengalpattu (Vandalur)', highway: 'NH32', state: 'TN', lat: 12.87, lon: 80.08, carRateMinor: 60_00 },
  { code: 'TP-ADL', name: 'Adloor Yellareddy', highway: 'NH44', state: 'TS', lat: 18.05, lon: 78.4, carRateMinor: 100_00 },
];

export const plazaByCode = (code: string) => TOLL_PLAZAS.find((p) => p.code === code);

export function plazaRateMinor(p: TollPlaza, cat: TollCategory): number {
  // Round to whole rupees in multiples of 5, as published fee tables do.
  return Math.round((p.carRateMinor * TOLL_CATEGORY_RATIO[cat]) / 500) * 500;
}

export interface TollEstimate {
  category: TollCategory;
  plazas: Array<{ code: string; name: string; highway: string; kmFromOrigin: number; amountMinor: number }>;
  totalMinor: number;
  method: string;
}

// Plazas inside the route corridor, ordered along it. Without a routed polyline the corridor widens with distance
// (roads bend); pass the routed path's width when a maps provider is connected.
export function estimateTolls(origin: LatLon, dest: LatLon, axles: number, gvwKg: number, corridorKmIn?: number): TollEstimate {
  const corridorKm = corridorKmIn ?? Math.max(15, haversineKm(origin, dest) * 0.2);
  const category = tollCategoryFor(axles, gvwKg);
  const span = haversineKm(origin, dest);
  const plazas = TOLL_PLAZAS.filter((p) => distanceToSegmentKm(p, origin, dest) <= corridorKm && haversineKm(origin, p) < span && haversineKm(p, dest) < span)
    .map((p) => ({ code: p.code, name: p.name, highway: p.highway, kmFromOrigin: Math.round(haversineKm(origin, p)), amountMinor: plazaRateMinor(p, category) }))
    .sort((a, b) => a.kmFromOrigin - b.kmFromOrigin);
  return { category, plazas, totalMinor: plazas.reduce((s, p) => s + p.amountMinor, 0), method: 'Plazas within the route corridor × NH fee rule category ratio (indicative rates)' };
}

// ---------------------------------------------------------------- FASTag transaction checks
export type TollFlag = 'CLASS_MISMATCH' | 'DUPLICATE_CHARGE' | 'VEHICLE_ELSEWHERE' | 'RETURN_DISCOUNT_MISSED' | 'OFF_TRIP';

export interface TollTxnInput { id: string; plazaCode: string; amountMinor: number; chargedCategory: TollCategory; txnAt: string; vehiclePosAt?: LatLon | null; onTrip: boolean }

export const TOLL_FLAG_LABEL: Record<TollFlag, string> = {
  CLASS_MISMATCH: 'Charged a higher vehicle class than registered',
  DUPLICATE_CHARGE: 'Charged twice at the same plaza within 15 minutes',
  VEHICLE_ELSEWHERE: 'GPS shows the truck more than 40 km from the plaza at that time',
  RETURN_DISCOUNT_MISSED: 'Return within 24 h charged at full single-journey rate',
  OFF_TRIP: 'Charged while the truck had no active trip',
};

export function tollFlags(txn: TollTxnInput, vehicleCategory: TollCategory, history: TollTxnInput[]): TollFlag[] {
  const flags: TollFlag[] = [];
  if (categoryRank(txn.chargedCategory) > categoryRank(vehicleCategory)) flags.push('CLASS_MISMATCH');
  const t = new Date(txn.txnAt).getTime();
  const samePlaza = history.filter((h) => h.id !== txn.id && h.plazaCode === txn.plazaCode);
  if (samePlaza.some((h) => Math.abs(new Date(h.txnAt).getTime() - t) < 15 * 60_000)) flags.push('DUPLICATE_CHARGE');
  else if (samePlaza.some((h) => { const d = t - new Date(h.txnAt).getTime(); return d > 15 * 60_000 && d < 24 * 3_600_000 && h.amountMinor === txn.amountMinor; })) flags.push('RETURN_DISCOUNT_MISSED');
  const plaza = plazaByCode(txn.plazaCode);
  if (plaza && txn.vehiclePosAt && haversineKm(plaza, txn.vehiclePosAt) > 40) flags.push('VEHICLE_ELSEWHERE');
  if (!txn.onTrip) flags.push('OFF_TRIP');
  return flags;
}
