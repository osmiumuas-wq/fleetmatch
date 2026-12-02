// Commercial vehicle classes used for quoting, matching, emissions and overload checks.
// Rates are 2026 indicative Indian FTL long-haul benchmarks (paise per km) and are
// overridden by contract rate cards and the live market-rate index.

export type BodyType = 'OPEN' | 'CLOSED' | 'REEFER' | 'TANKER' | 'FLATBED';

export interface VehicleClass {
  code: string;
  label: string;
  capacityKg: number;
  lengthFt: number;
  bodies: BodyType[];
  ratePerKmMinor: number; // carrier-side benchmark, paise/km
  minChargeMinor: number;
  avgSpeedKmh: number; // effective highway average incl. traffic, excluding rest stops
  mileageKmpl: number; // loaded diesel economy
  gvwKg: number; // gross vehicle weight rating
  tollPerKmMinor: number; // indicative NHAI toll intensity for the axle class
  axles: number;
}

export const VEHICLE_CLASSES: VehicleClass[] = [
  { code: 'MINI_TRUCK', label: 'Mini truck 7ft (1T)', capacityKg: 1000, lengthFt: 7, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 1600, minChargeMinor: 120000, avgSpeedKmh: 35, mileageKmpl: 14, gvwKg: 1800, tollPerKmMinor: 90, axles: 2 },
  { code: 'PICKUP_8FT', label: 'Pickup 8ft (1.5T)', capacityKg: 1500, lengthFt: 8, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 2000, minChargeMinor: 150000, avgSpeedKmh: 40, mileageKmpl: 12, gvwKg: 3500, tollPerKmMinor: 110, axles: 2 },
  { code: 'LCV_14FT', label: 'LCV 14ft (4T)', capacityKg: 4000, lengthFt: 14, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 2800, minChargeMinor: 300000, avgSpeedKmh: 40, mileageKmpl: 8, gvwKg: 7500, tollPerKmMinor: 160, axles: 2 },
  { code: 'LCV_17FT', label: 'LCV 17ft (5T)', capacityKg: 5000, lengthFt: 17, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 3200, minChargeMinor: 350000, avgSpeedKmh: 40, mileageKmpl: 7, gvwKg: 9600, tollPerKmMinor: 180, axles: 2 },
  { code: 'MCV_19FT', label: 'MCV 19ft (7T)', capacityKg: 7000, lengthFt: 19, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 3800, minChargeMinor: 450000, avgSpeedKmh: 40, mileageKmpl: 6, gvwKg: 12000, tollPerKmMinor: 250, axles: 2 },
  { code: 'MCV_22FT', label: 'MCV 22ft (10T)', capacityKg: 10000, lengthFt: 22, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 4500, minChargeMinor: 550000, avgSpeedKmh: 40, mileageKmpl: 5, gvwKg: 16200, tollPerKmMinor: 290, axles: 2 },
  { code: 'HCV_24FT', label: 'HCV 24ft (15T)', capacityKg: 15000, lengthFt: 24, bodies: ['OPEN', 'CLOSED'], ratePerKmMinor: 5200, minChargeMinor: 650000, avgSpeedKmh: 38, mileageKmpl: 4.5, gvwKg: 25000, tollPerKmMinor: 380, axles: 3 },
  { code: 'CONTAINER_32_SXL', label: '32ft SXL container (7T)', capacityKg: 7000, lengthFt: 32, bodies: ['CLOSED'], ratePerKmMinor: 5500, minChargeMinor: 700000, avgSpeedKmh: 42, mileageKmpl: 4.5, gvwKg: 16200, tollPerKmMinor: 290, axles: 2 },
  { code: 'CONTAINER_32_MXL', label: '32ft MXL container (16T)', capacityKg: 16000, lengthFt: 32, bodies: ['CLOSED'], ratePerKmMinor: 6500, minChargeMinor: 800000, avgSpeedKmh: 40, mileageKmpl: 3.8, gvwKg: 28000, tollPerKmMinor: 420, axles: 3 },
  { code: 'TAURUS_12W', label: 'Open body 12-wheeler (25T)', capacityKg: 25000, lengthFt: 28, bodies: ['OPEN'], ratePerKmMinor: 7000, minChargeMinor: 900000, avgSpeedKmh: 35, mileageKmpl: 3.5, gvwKg: 35000, tollPerKmMinor: 560, axles: 4 },
  { code: 'TRAILER_40FT', label: '40ft flatbed trailer (30T)', capacityKg: 30000, lengthFt: 40, bodies: ['FLATBED'], ratePerKmMinor: 8500, minChargeMinor: 1200000, avgSpeedKmh: 35, mileageKmpl: 3, gvwKg: 49000, tollPerKmMinor: 720, axles: 5 },
  { code: 'REEFER_32FT', label: 'Reefer 32ft (12T, temperature controlled)', capacityKg: 12000, lengthFt: 32, bodies: ['REEFER'], ratePerKmMinor: 8000, minChargeMinor: 1000000, avgSpeedKmh: 38, mileageKmpl: 3.5, gvwKg: 25000, tollPerKmMinor: 380, axles: 3 },
  { code: 'TANKER_20KL', label: 'Tanker 20 KL', capacityKg: 20000, lengthFt: 30, bodies: ['TANKER'], ratePerKmMinor: 7200, minChargeMinor: 950000, avgSpeedKmh: 35, mileageKmpl: 3.5, gvwKg: 35000, tollPerKmMinor: 560, axles: 4 },
];

const BY_CODE = new Map(VEHICLE_CLASSES.map((v) => [v.code, v]));

export function vehicleClass(code: string): VehicleClass {
  const v = BY_CODE.get(code);
  if (!v) throw new Error(`Unknown vehicle class ${code}`);
  return v;
}

export function isVehicleClass(code: string): boolean {
  return BY_CODE.has(code);
}

// Smallest class that can legally carry the payload with the requested body type.
export function suggestVehicleClass(weightKg: number, body: BodyType = 'CLOSED'): VehicleClass | undefined {
  return VEHICLE_CLASSES.filter((v) => v.bodies.includes(body) && v.capacityKg >= weightKg).sort((a, b) => a.capacityKg - b.capacityKg)[0];
}

// Driver safety policy (P9): continuous driving limit, mandatory break and daily cap.
export const HOS_POLICY = {
  maxContinuousDrivingMin: 270, // 4.5 h
  minBreakMin: 30,
  maxDailyDrivingMin: 600, // 10 h
  minDailyRestMin: 480, // 8 h
};

// Transit time including mandatory rest breaks and the daily rest window.
export function transitMinutes(distanceKm: number, cls: VehicleClass): number {
  const drivingMin = (distanceKm / cls.avgSpeedKmh) * 60;
  const breaks = Math.floor(drivingMin / HOS_POLICY.maxContinuousDrivingMin) * HOS_POLICY.minBreakMin;
  const dailyRests = Math.floor(drivingMin / HOS_POLICY.maxDailyDrivingMin) * HOS_POLICY.minDailyRestMin;
  return Math.round(drivingMin + breaks + dailyRests);
}

// GLEC Framework v3 / ISO 14083 style well-to-wheel factors for Indian diesel (kg CO2e per litre).
export const EMISSION_FACTORS = {
  dieselTtwKgPerL: 2.68,
  dieselWttKgPerL: 0.61,
  get dieselWtwKgPerL() {
    return this.dieselTtwKgPerL + this.dieselWttKgPerL;
  },
  defaultEmptyRunningShare: 0.2, // share of loaded km driven empty on a one-way FTL without backhaul
};

export interface EmissionEstimate {
  litres: number;
  wtwKg: number;
  ttwKg: number;
  intensityGPerTkm: number; // g CO2e per tonne-km
  method: string;
}

export function estimateEmissions(distanceKm: number, cls: VehicleClass, payloadKg: number, backhaulMatched = false): EmissionEstimate {
  const loadFactor = Math.min(1, Math.max(0.1, payloadKg / cls.capacityKg));
  // Fuel use rises ~ 1/3 from empty to full; loaded mileage is the class benchmark.
  const kmpl = cls.mileageKmpl * (1 + (1 - loadFactor) * 0.25);
  const emptyKm = backhaulMatched ? 0 : distanceKm * EMISSION_FACTORS.defaultEmptyRunningShare;
  const emptyKmpl = cls.mileageKmpl * 1.3;
  const litres = distanceKm / kmpl + emptyKm / emptyKmpl;
  const wtwKg = litres * EMISSION_FACTORS.dieselWtwKgPerL;
  const ttwKg = litres * EMISSION_FACTORS.dieselTtwKgPerL;
  const tkm = Math.max(0.001, (payloadKg / 1000) * distanceKm);
  return {
    litres: Math.round(litres * 10) / 10,
    wtwKg: Math.round(wtwKg),
    ttwKg: Math.round(ttwKg),
    intensityGPerTkm: Math.round((wtwKg * 1000) / tkm),
    method: `ISO 14083 / GLEC v3 WTW, diesel ${EMISSION_FACTORS.dieselWtwKgPerL.toFixed(2)} kgCO2e/L, ${backhaulMatched ? 'backhaul matched (0% empty running)' : '20% empty running allocation'}`,
  };
}
