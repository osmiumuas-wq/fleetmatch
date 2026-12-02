// Paperwork intelligence for Indian road freight and EXIM container moves.
//
// One catalogue of every document a load can need (trip, vehicle, driver, cargo, tax, EXIM, permits), and a pure
// rules engine that decides which ones a specific shipment needs and why. The same code runs in the browser and
// on the API, so the checklist a shipper sees is exactly the one the dispatch gate enforces.
//
// Rule sources are cited per document. Thresholds marked "indicative" must be confirmed against the current
// notification before go-live; they are data, not code, so ops can change them without a release.

import type { LatLon } from './geo.ts';

export type DocCategory = 'TRIP' | 'TAX' | 'VEHICLE' | 'DRIVER' | 'CARGO' | 'PERMIT' | 'EXIM';
export type DocNeed = 'MANDATORY' | 'CONDITIONAL' | 'RECOMMENDED';
export type DocSource = 'GENERATED' | 'UPLOAD' | 'REGISTRY' | 'GOVT_PORTAL';

export interface DocDef {
  code: string;
  label: string;
  category: DocCategory;
  authority: string;
  basis: string;
  source: DocSource;
  generator?: string; // FleetMatch can produce it as a PDF
  credentialType?: string; // satisfied by a TrustGraph credential of this type
}

export const DOCUMENTS: DocDef[] = [
  // ---------------------------------------------------------------- trip & tax
  { code: 'LR', label: 'Lorry receipt / consignment note (bilty)', category: 'TRIP', authority: 'Goods transport agency', basis: 'Carriage by Road Act 2007; GST — a GTA service requires a consignment note', source: 'GENERATED', generator: 'lr' },
  { code: 'TAX_INVOICE', label: 'Tax invoice / bill of supply', category: 'TAX', authority: 'Supplier (consignor)', basis: 'CGST Act s.31', source: 'UPLOAD' },
  { code: 'DELIVERY_CHALLAN', label: 'Delivery challan (in triplicate)', category: 'TAX', authority: 'Consignor', basis: 'CGST Rules, rule 55 — movement without a sale (stock transfer, job work, approval, exhibition)', source: 'GENERATED', generator: 'delivery-challan' },
  { code: 'EWAY_BILL', label: 'E-way bill (Part A + Part B)', category: 'TAX', authority: 'GSTN e-way bill portal', basis: 'CGST Rules, rule 138 — consignment value above ₹50,000 (state thresholds may differ intrastate)', source: 'GOVT_PORTAL' },
  { code: 'CONSOLIDATED_EWB', label: 'Consolidated e-way bill', category: 'TAX', authority: 'GSTN e-way bill portal', basis: 'CGST Rules, rule 138(7) — one vehicle carrying several consignments', source: 'GOVT_PORTAL', generator: 'consolidated-ewb' },
  { code: 'E_INVOICE_IRN', label: 'E-invoice (IRN + signed QR)', category: 'TAX', authority: 'Invoice registration portal', basis: 'CGST Rules, rule 48(4) — suppliers above the e-invoicing turnover threshold', source: 'GOVT_PORTAL' },
  { code: 'GTA_ANNEXURE_V', label: 'GTA forward-charge option (Annexure V)', category: 'TAX', authority: 'Goods transport agency', basis: 'GST notification for GTA — filed before the financial year when the GTA opts to pay GST itself', source: 'GENERATED', generator: 'annexure-v' },
  { code: 'TDS_TRANSPORTER_DECL', label: 'Transporter declaration for nil TDS (≤ 10 goods carriages, with PAN)', category: 'TAX', authority: 'Transporter', basis: 'Income-tax Act 2025, s.393 (earlier s.194C(6))', source: 'GENERATED', generator: 'tds-declaration', credentialType: 'ORG_TDS_DECL' },
  { code: 'POD', label: 'Proof of delivery', category: 'TRIP', authority: 'Consignee', basis: 'Contract of carriage; FleetMatch evidence chain (E3–E5)', source: 'GENERATED', generator: 'pod' },
  { code: 'TRIP_SHEET', label: 'Trip sheet / driver duty log', category: 'TRIP', authority: 'Carrier', basis: 'Motor Transport Workers Act 1961 — hours of work and rest', source: 'GENERATED', generator: 'trip-sheet' },
  { code: 'WEIGHMENT_SLIP', label: 'Weighbridge slip', category: 'TRIP', authority: 'Weighbridge operator', basis: 'Overload enforcement (MV Act s.194); VGM for containers', source: 'UPLOAD' },
  { code: 'GATE_PASS', label: 'Factory gate pass', category: 'TRIP', authority: 'Consignor', basis: 'Site security practice', source: 'UPLOAD' },
  { code: 'TRANSIT_INSURANCE', label: 'Transit insurance certificate', category: 'CARGO', authority: 'Insurer', basis: 'Marine/inland transit policy', source: 'UPLOAD' },
  // ---------------------------------------------------------------- vehicle
  { code: 'VEHICLE_RC', label: 'Registration certificate (RC)', category: 'VEHICLE', authority: 'RTO / VAHAN', basis: 'MV Act s.39', source: 'REGISTRY', credentialType: 'VEHICLE_RC' },
  { code: 'VEHICLE_FITNESS', label: 'Fitness certificate', category: 'VEHICLE', authority: 'RTO / ATS', basis: 'MV Act s.56', source: 'REGISTRY', credentialType: 'VEHICLE_FITNESS' },
  { code: 'VEHICLE_PERMIT', label: 'Goods carriage permit (state or national + authorisation)', category: 'VEHICLE', authority: 'RTO / VAHAN', basis: 'MV Act s.66, s.88(12)', source: 'REGISTRY', credentialType: 'VEHICLE_PERMIT' },
  { code: 'VEHICLE_INSURANCE', label: 'Motor insurance (third party minimum)', category: 'VEHICLE', authority: 'Insurer', basis: 'MV Act s.146', source: 'REGISTRY', credentialType: 'VEHICLE_INSURANCE' },
  { code: 'VEHICLE_PUC', label: 'Pollution under control (PUC) certificate', category: 'VEHICLE', authority: 'PUC centre', basis: 'CMVR rule 115', source: 'REGISTRY', credentialType: 'VEHICLE_PUC' },
  { code: 'ROAD_TAX', label: 'Road tax receipt', category: 'VEHICLE', authority: 'State transport department', basis: 'State motor vehicle taxation acts', source: 'UPLOAD', credentialType: 'VEHICLE_ROAD_TAX' },
  { code: 'FASTAG', label: 'Active FASTag (not blacklisted)', category: 'VEHICLE', authority: 'Issuer bank / NPCI NETC', basis: 'NH fee rules — vehicles without a valid tag pay a higher cash fee', source: 'REGISTRY' },
  { code: 'VLT_AIS140', label: 'Vehicle location tracking device (AIS-140)', category: 'VEHICLE', authority: 'State VLT backend', basis: 'CMVR rule 125H — national-permit goods vehicles', source: 'UPLOAD', credentialType: 'VEHICLE_VLT' },
  { code: 'SPEED_GOVERNOR', label: 'Speed limiting function certificate', category: 'VEHICLE', authority: 'Device maker / RTO', basis: 'CMVR rule 118', source: 'UPLOAD', credentialType: 'VEHICLE_SLD' },
  { code: 'DELHI_ECC', label: 'Environment compensation charge receipt (Delhi entry)', category: 'PERMIT', authority: 'MCD / Supreme Court order', basis: 'Commercial vehicles entering Delhi', source: 'GOVT_PORTAL' },
  // ---------------------------------------------------------------- driver
  { code: 'DRIVER_LICENSE', label: 'Driving licence with transport endorsement', category: 'DRIVER', authority: 'RTO / SARATHI', basis: 'MV Act s.3', source: 'REGISTRY', credentialType: 'DRIVER_LICENSE' },
  { code: 'DRIVER_HAZMAT', label: 'Dangerous-goods training endorsement', category: 'DRIVER', authority: 'RTO / SARATHI', basis: 'CMVR rule 9', source: 'REGISTRY', credentialType: 'DRIVER_HAZMAT' },
  // ---------------------------------------------------------------- cargo specific
  { code: 'PACKING_LIST', label: 'Packing list', category: 'CARGO', authority: 'Consignor', basis: 'Trade practice; customs for EXIM', source: 'GENERATED', generator: 'packing-list' },
  { code: 'TREM_CARD', label: 'Transport emergency (TREM) card', category: 'CARGO', authority: 'Consignor', basis: 'CMVR rules 129–137 (dangerous goods)', source: 'GENERATED', generator: 'trem-card' },
  { code: 'SDS', label: 'Safety data sheet (SDS/MSDS)', category: 'CARGO', authority: 'Manufacturer', basis: 'CMVR rules 129–137; MSIHC Rules', source: 'UPLOAD' },
  { code: 'HAZCHEM_PLACARD', label: 'Class labels and Hazchem placards on the vehicle', category: 'CARGO', authority: 'Carrier', basis: 'CMVR rules 129–137', source: 'UPLOAD' },
  { code: 'PESO_LICENCE', label: 'PESO licence (explosives / compressed gas)', category: 'PERMIT', authority: 'PESO', basis: 'Explosives Act 1884; Gas Cylinders Rules', source: 'UPLOAD' },
  { code: 'ODC_PERMIT', label: 'Over-dimensional cargo permit + route survey', category: 'PERMIT', authority: 'MoRTH / state PWD / NHAI', basis: 'CMVR rule 93 dimensions; MoRTH ODC guidelines', source: 'GOVT_PORTAL', generator: 'odc-application' },
  { code: 'ODC_ESCORT', label: 'Pilot/escort vehicle arrangement', category: 'PERMIT', authority: 'Carrier', basis: 'ODC permit conditions', source: 'UPLOAD' },
  { code: 'TEMP_LOG', label: 'Temperature log (reefer)', category: 'CARGO', authority: 'Carrier', basis: 'Cold-chain / GDP requirements', source: 'GENERATED', generator: 'temp-log' },
  { code: 'FSSAI_TRANSPORT', label: 'FSSAI registration of the food transporter', category: 'PERMIT', authority: 'FSSAI', basis: 'FSS (Licensing & Registration) Regulations — food transport', source: 'UPLOAD', credentialType: 'ORG_FSSAI' },
  { code: 'DRUG_LICENCE', label: 'Drug licence of buyer (Form 20B / 21B)', category: 'PERMIT', authority: 'State drugs controller', basis: 'Drugs and Cosmetics Rules', source: 'UPLOAD' },
  // ---------------------------------------------------------------- EXIM
  { code: 'IEC', label: 'Importer-exporter code (IEC)', category: 'EXIM', authority: 'DGFT', basis: 'Foreign Trade Policy', source: 'REGISTRY', credentialType: 'ORG_IEC' },
  { code: 'COMMERCIAL_INVOICE', label: 'Commercial invoice', category: 'EXIM', authority: 'Exporter / importer', basis: 'Customs Act 1962', source: 'UPLOAD' },
  { code: 'SHIPPING_BILL', label: 'Shipping bill + Let Export Order (LEO)', category: 'EXIM', authority: 'Customs (ICEGATE)', basis: 'Customs Act 1962 s.50–51', source: 'GOVT_PORTAL' },
  { code: 'BILL_OF_ENTRY', label: 'Bill of entry + Out of Charge (OOC)', category: 'EXIM', authority: 'Customs (ICEGATE)', basis: 'Customs Act 1962 s.46–47', source: 'GOVT_PORTAL' },
  { code: 'DUTY_CHALLAN', label: 'Customs duty payment (e-payment challan)', category: 'EXIM', authority: 'Customs (ICEGATE)', basis: 'Customs Act 1962 s.47', source: 'GOVT_PORTAL' },
  { code: 'BILL_OF_LADING', label: 'Bill of lading (MBL / HBL)', category: 'EXIM', authority: 'Shipping line / NVOCC', basis: 'Bills of Lading Act 1856; contract of carriage', source: 'UPLOAD' },
  { code: 'DELIVERY_ORDER', label: 'Delivery order (import release)', category: 'EXIM', authority: 'Shipping line', basis: 'Carrier release against surrendered BL and charges', source: 'UPLOAD' },
  { code: 'VGM', label: 'Verified gross mass (VGM) declaration', category: 'EXIM', authority: 'Shipper', basis: 'SOLAS VI/2; DG Shipping MS Notice 15 of 2016', source: 'GENERATED', generator: 'vgm' },
  { code: 'GATE_IN_FORM13', label: 'Terminal gate-in pass (Form 13)', category: 'EXIM', authority: 'Terminal / port community system', basis: 'Terminal gate procedures', source: 'GOVT_PORTAL' },
  { code: 'EIR', label: 'Equipment interchange receipt (EIR)', category: 'EXIM', authority: 'Container yard / line', basis: 'Container condition at hand-over (damage liability)', source: 'GENERATED', generator: 'eir' },
  { code: 'CERT_OF_ORIGIN', label: 'Certificate of origin', category: 'EXIM', authority: 'EIC / chamber of commerce', basis: 'FTA tariff preference rules of origin', source: 'UPLOAD' },
  { code: 'SHIPPING_INSTRUCTION', label: 'Shipping instruction (BL draft data)', category: 'EXIM', authority: 'Shipper', basis: 'Carrier documentation cut-off', source: 'UPLOAD' },
  { code: 'PHYTOSANITARY', label: 'Phytosanitary certificate', category: 'EXIM', authority: 'Plant Quarantine (PQIS)', basis: 'Plant Quarantine Order 2003 (agri exports)', source: 'UPLOAD' },
];

export const docDef = (code: string) => DOCUMENTS.find((d) => d.code === code);

// ---------------------------------------------------------------- thresholds (data, not code)
export const PAPERWORK_RULES = {
  ewbThresholdMinor: 50_000_00, // ₹50,000 consignment value (rule 138); some states differ intrastate
  ewbKmPerDay: 200, // validity: 1 day per 200 km
  ewbKmPerDayOdc: 20, // over-dimensional cargo: 1 day per 20 km
  odc: { widthM: 2.6, heightM: 3.8, lengthM: 12 }, // indicative CMVR rule 93 envelope for a rigid goods vehicle
  delhiEccMinor: { light: 1_400_00, heavy: 2_600_00 }, // indicative: LCV/2-axle vs 3-axle and above
  delhiBox: { minLat: 28.4, maxLat: 28.89, minLon: 76.84, maxLon: 77.35 },
  einvoiceTurnoverCroreThreshold: 5,
};

export type SupplyType = 'SALE' | 'STOCK_TRANSFER' | 'JOB_WORK' | 'SALES_RETURN' | 'EXHIBITION' | 'APPROVAL';

export interface CargoDims { lengthM?: number | null; widthM?: number | null; heightM?: number | null }

export interface PaperworkContext {
  cargoType: string;
  commodity?: string | null;
  cargoValueMinor: number;
  hazmatClass?: string | null;
  unNumber?: string | null;
  tempControlled: boolean;
  dims?: CargoDims | null;
  interstate: boolean;
  supplyType: SupplyType;
  multiConsignment?: boolean;
  insured: boolean;
  entersDelhi: boolean;
  exim?: { direction: 'EXPORT' | 'IMPORT'; ftaClaim?: boolean; agri?: boolean } | null;
  carrier?: { gstRegime?: string | null; tdsDeclaration?: boolean } | null;
  vehicle?: { axles: number; gvwKg: number; nationalPermit?: boolean } | null;
}

export interface RequiredDoc {
  code: string;
  need: DocNeed;
  reason: string;
}

export function isOdc(d?: CargoDims | null): boolean {
  if (!d) return false;
  const r = PAPERWORK_RULES.odc;
  return (d.widthM ?? 0) > r.widthM || (d.heightM ?? 0) > r.heightM || (d.lengthM ?? 0) > r.lengthM;
}

export function ewbValidityDays(distanceKm: number, odc = false): number {
  const per = odc ? PAPERWORK_RULES.ewbKmPerDayOdc : PAPERWORK_RULES.ewbKmPerDay;
  return Math.max(1, Math.ceil(distanceKm / per));
}

export function inDelhi(p: LatLon): boolean {
  const b = PAPERWORK_RULES.delhiBox;
  return p.lat >= b.minLat && p.lat <= b.maxLat && p.lon >= b.minLon && p.lon <= b.maxLon;
}

export function delhiEccMinor(axles: number, gvwKg: number): number {
  return axles >= 3 && gvwKg > 7500 ? PAPERWORK_RULES.delhiEccMinor.heavy : PAPERWORK_RULES.delhiEccMinor.light;
}

const FOOD = new Set(['FMCG', 'AGRI', 'PERISHABLE']);

// The rules engine: which documents this load needs, and the reason for each one.
export function requiredDocuments(c: PaperworkContext): RequiredDoc[] {
  const out: RequiredDoc[] = [];
  const add = (code: string, need: DocNeed, reason: string) => {
    if (!out.some((x) => x.code === code)) out.push({ code, need, reason });
  };
  const rupees = Math.round(c.cargoValueMinor / 100).toLocaleString('en-IN');
  // Trip & tax
  add('LR', 'MANDATORY', 'Every load carried by a goods transport agency needs a consignment note');
  if (c.supplyType === 'SALE') add('TAX_INVOICE', 'MANDATORY', 'Goods move against a sale');
  else add('DELIVERY_CHALLAN', 'MANDATORY', `Movement is a ${c.supplyType.toLowerCase().replace(/_/g, ' ')}, not a sale — rule 55 delivery challan instead of an invoice`);
  if (c.cargoValueMinor > PAPERWORK_RULES.ewbThresholdMinor || c.supplyType === 'JOB_WORK') {
    add('EWAY_BILL', 'MANDATORY', c.supplyType === 'JOB_WORK' ? 'Job-work movements need an e-way bill regardless of value' : `Consignment value ₹${rupees} exceeds ₹50,000${c.interstate ? ' on an interstate move' : ' (check the state intrastate threshold)'}`);
  } else add('EWAY_BILL', 'CONDITIONAL', `Value ₹${rupees} is under ₹50,000 — not needed unless the state rule says otherwise`);
  if (c.multiConsignment) add('CONSOLIDATED_EWB', 'MANDATORY', 'Several consignments share one vehicle');
  if (c.supplyType === 'SALE') add('E_INVOICE_IRN', 'CONDITIONAL', 'Needed when the supplier is above the e-invoicing turnover threshold; the e-way bill then auto-fills from the IRN');
  add('POD', 'MANDATORY', 'Payment is released only against delivery proof');
  add('TRIP_SHEET', 'RECOMMENDED', 'Records driving and rest hours; protects the driver and the carrier');
  if (c.carrier?.gstRegime === 'GTA_FCM_5' || c.carrier?.gstRegime === 'GTA_FCM_18') add('GTA_ANNEXURE_V', 'MANDATORY', 'The carrier charges GST under forward charge, which needs the annual Annexure V option');
  if (c.carrier?.tdsDeclaration) add('TDS_TRANSPORTER_DECL', 'MANDATORY', 'The carrier claims nil TDS as a small transporter — the declaration must be on file');
  if (c.insured) add('TRANSIT_INSURANCE', 'MANDATORY', 'The load is insured');
  // Vehicle & driver (always)
  for (const v of ['VEHICLE_RC', 'VEHICLE_FITNESS', 'VEHICLE_PERMIT', 'VEHICLE_INSURANCE', 'VEHICLE_PUC']) add(v, 'MANDATORY', 'Must be valid on the day of travel; expired documents block dispatch');
  add('FASTAG', 'MANDATORY', 'Without a valid tag the vehicle pays a higher fee at every plaza');
  add('DRIVER_LICENSE', 'MANDATORY', 'Driver must hold a valid transport licence');
  if (c.interstate || c.vehicle?.nationalPermit) add('VLT_AIS140', 'MANDATORY', 'National-permit goods vehicles need an AIS-140 tracking device');
  add('SPEED_GOVERNOR', 'RECOMMENDED', 'Checked at fitness and by enforcement on highways');
  if (c.entersDelhi && c.vehicle) add('DELHI_ECC', 'MANDATORY', `The route enters Delhi — environment compensation charge (₹${(delhiEccMinor(c.vehicle.axles, c.vehicle.gvwKg) / 100).toLocaleString('en-IN')} indicative)`);
  else if (c.entersDelhi) add('DELHI_ECC', 'MANDATORY', 'The route enters Delhi — environment compensation charge applies');
  // Cargo specific
  if (c.hazmatClass) {
    const cls = c.hazmatClass;
    add('TREM_CARD', 'MANDATORY', `Dangerous goods (class ${cls}${c.unNumber ? `, UN ${c.unNumber}` : ''}) — the driver must carry the emergency card`);
    add('SDS', 'MANDATORY', 'Dangerous goods must travel with the safety data sheet');
    add('HAZCHEM_PLACARD', 'MANDATORY', 'Class labels and Hazchem placards must be displayed');
    add('DRIVER_HAZMAT', 'MANDATORY', 'Drivers of dangerous goods need the rule 9 training endorsement');
    if (cls.startsWith('1') || cls.startsWith('2')) add('PESO_LICENCE', 'MANDATORY', `Class ${cls} (explosives/gases) needs a PESO licence`);
  }
  if (isOdc(c.dims)) {
    add('ODC_PERMIT', 'MANDATORY', `Cargo exceeds the legal envelope (${PAPERWORK_RULES.odc.widthM} m wide × ${PAPERWORK_RULES.odc.heightM} m high × ${PAPERWORK_RULES.odc.lengthM} m long) — permit and route survey before loading`);
    add('ODC_ESCORT', 'MANDATORY', 'Over-dimensional moves travel with a pilot/escort vehicle');
  }
  if (c.tempControlled) add('TEMP_LOG', 'MANDATORY', 'Temperature-controlled cargo needs a continuous temperature record');
  if (FOOD.has(c.cargoType)) add('FSSAI_TRANSPORT', 'MANDATORY', 'Food articles must be carried by an FSSAI-registered transporter');
  if (c.cargoType === 'PHARMA') add('DRUG_LICENCE', 'MANDATORY', 'Drugs may be delivered only to a licensed buyer');
  if (c.hazmatClass || c.exim || (c.dims && isOdc(c.dims))) add('PACKING_LIST', 'MANDATORY', 'Required for customs, dangerous goods or ODC inspection');
  else add('PACKING_LIST', 'RECOMMENDED', 'Speeds up delivery checks and shortage claims');
  add('WEIGHMENT_SLIP', c.exim?.direction === 'EXPORT' ? 'MANDATORY' : 'RECOMMENDED', c.exim?.direction === 'EXPORT' ? 'Method-1 VGM needs a weighbridge slip' : 'Protects against overload fines and weight disputes');
  // EXIM
  if (c.exim) {
    add('IEC', 'MANDATORY', 'Every import or export needs the importer-exporter code');
    add('COMMERCIAL_INVOICE', 'MANDATORY', 'Customs valuation');
    add('BILL_OF_LADING', 'MANDATORY', 'Title document for the ocean leg');
    if (c.exim.direction === 'EXPORT') {
      add('SHIPPING_BILL', 'MANDATORY', 'Goods may be loaded only after the Let Export Order');
      add('VGM', 'MANDATORY', 'Terminals refuse containers without a verified gross mass (SOLAS)');
      add('GATE_IN_FORM13', 'MANDATORY', 'Needed for the terminal to accept the container');
      add('SHIPPING_INSTRUCTION', 'MANDATORY', 'The line issues the bill of lading from it');
      if (c.exim.agri) add('PHYTOSANITARY', 'MANDATORY', 'Plant products need phytosanitary certification');
    } else {
      add('BILL_OF_ENTRY', 'MANDATORY', 'Goods leave the port only after Out of Charge');
      add('DUTY_CHALLAN', 'MANDATORY', 'Duty must be paid before Out of Charge');
      add('DELIVERY_ORDER', 'MANDATORY', 'The line releases the container only against a delivery order');
    }
    add('EIR', 'MANDATORY', 'Records container condition at pick-up and return — damage liability');
    if (c.exim.ftaClaim) add('CERT_OF_ORIGIN', 'MANDATORY', 'Claiming an FTA duty preference needs a certificate of origin');
  }
  return out;
}

// ---------------------------------------------------------------- ISO 6346 container numbers
const LETTER_VALUE: Record<string, number> = {};
{
  let v = 10;
  for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (v % 11 === 0) v++;
    LETTER_VALUE[ch] = v++;
  }
}

export function iso6346CheckDigit(first10: string): number {
  const s = first10.toUpperCase();
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const ch = s[i]!;
    const val = /[0-9]/.test(ch) ? Number(ch) : LETTER_VALUE[ch];
    if (val === undefined) return -1;
    sum += val * 2 ** i;
  }
  return (sum % 11) % 10;
}

export function validContainerNumber(no: string): boolean {
  const s = no.toUpperCase().replace(/[\s-]/g, '');
  if (!/^[A-Z]{3}[UJZR][0-9]{7}$/.test(s)) return false;
  return iso6346CheckDigit(s.slice(0, 10)) === Number(s[10]);
}

export const normalizeContainerNumber = (no: string) => no.toUpperCase().replace(/[\s-]/g, '');

// ---------------------------------------------------------------- container types & EXIM milestones
export const CONTAINER_TYPES = [
  { code: '22G1', label: "20' dry (GP)", size: 20, tareKg: 2200, maxGrossKg: 30480, reefer: false },
  { code: '42G1', label: "40' dry (GP)", size: 40, tareKg: 3750, maxGrossKg: 30480, reefer: false },
  { code: '45G1', label: "40' high cube (HC)", size: 40, tareKg: 3900, maxGrossKg: 30480, reefer: false },
  { code: '22R1', label: "20' reefer", size: 20, tareKg: 3000, maxGrossKg: 30480, reefer: true },
  { code: '45R1', label: "40' reefer high cube", size: 40, tareKg: 4800, maxGrossKg: 34000, reefer: true },
  { code: '22U1', label: "20' open top", size: 20, tareKg: 2300, maxGrossKg: 30480, reefer: false },
  { code: '42P1', label: "40' flat rack", size: 40, tareKg: 5000, maxGrossKg: 45000, reefer: false },
] as const;
export const containerType = (code: string) => CONTAINER_TYPES.find((c) => c.code === code);

export const EXIM_MILESTONES = {
  EXPORT: ['EMPTY_PICKUP', 'STUFFED', 'GATE_IN_PORT', 'LEO', 'LOADED_ON_VESSEL', 'SAILED'],
  IMPORT: ['VESSEL_ARRIVED', 'DISCHARGED', 'BE_FILED', 'OOC', 'DO_ISSUED', 'GATE_OUT_PORT', 'DELIVERED', 'DESTUFFED', 'EMPTY_RETURNED'],
} as const;

export const EXIM_PORTS = [
  { code: 'INNSA1', name: 'Nhava Sheva (JNPA)', place: 'JNP', lat: 18.949, lon: 72.951 },
  { code: 'INMUN1', name: 'Mundra', place: 'MUN', lat: 22.839, lon: 69.721 },
  { code: 'INIXY1', name: 'Deendayal (Kandla)', place: 'KDL', lat: 23.033, lon: 70.217 },
  { code: 'INMAA1', name: 'Chennai', place: 'MAA', lat: 13.1, lon: 80.296 },
  { code: 'INENR1', name: 'Kamarajar (Ennore)', place: 'ENR', lat: 13.256, lon: 80.324 },
  { code: 'INTUT1', name: 'V.O. Chidambaranar (Tuticorin)', place: 'TCR', lat: 8.764, lon: 78.135 },
  { code: 'INCOK1', name: 'Kochi', place: 'COK', lat: 9.967, lon: 76.267 },
  { code: 'INVTZ1', name: 'Visakhapatnam', place: 'VTZ', lat: 17.687, lon: 83.219 },
  { code: 'INHAL1', name: 'Haldia', place: 'HLD', lat: 22.067, lon: 88.07 },
  { code: 'INIXE1', name: 'New Mangalore', place: 'IXE', lat: 12.914, lon: 74.856 },
] as const;
export const eximPort = (code: string) => EXIM_PORTS.find((p) => p.code === code);

// ---------------------------------------------------------------- detention & demurrage
export interface DndTariff {
  freeDays: number;
  slabs: Array<{ fromDay: number; toDay: number | null; perDayMinor20: number; perDayMinor40: number }>;
}

export const DEFAULT_TARIFF: { demurrage: DndTariff; detention: DndTariff } = {
  // Indicative line/terminal tariff; each job stores its own agreed tariff.
  demurrage: { freeDays: 4, slabs: [{ fromDay: 5, toDay: 10, perDayMinor20: 1_200_00, perDayMinor40: 2_400_00 }, { fromDay: 11, toDay: null, perDayMinor20: 2_400_00, perDayMinor40: 4_800_00 }] },
  detention: { freeDays: 7, slabs: [{ fromDay: 8, toDay: 14, perDayMinor20: 1_500_00, perDayMinor40: 3_000_00 }, { fromDay: 15, toDay: null, perDayMinor20: 3_000_00, perDayMinor40: 6_000_00 }] },
};

export interface DndClock { startedAt: string | null; stoppedAt: string | null; days: number; freeDays: number; freeUntil: string | null; chargeableDays: number; amountMinor: number; running: boolean }

// Calendar-day count, day 1 = the start day (how Indian line tariffs count).
export function dndCharge(tariff: DndTariff, size: number, start: string | Date | null, stop: string | Date | null, now: Date = new Date()): DndClock {
  if (!start) return { startedAt: null, stoppedAt: null, days: 0, freeDays: tariff.freeDays, freeUntil: null, chargeableDays: 0, amountMinor: 0, running: false };
  const s = new Date(start);
  const e = stop ? new Date(stop) : now;
  const day = (d: Date) => Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 86_400_000);
  const days = Math.max(1, day(e) - day(s) + 1);
  let amount = 0;
  for (let d = tariff.freeDays + 1; d <= days; d++) {
    const slab = tariff.slabs.find((x) => d >= x.fromDay && (x.toDay === null || d <= x.toDay));
    if (slab) amount += size >= 40 ? slab.perDayMinor40 : slab.perDayMinor20;
  }
  const freeUntil = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate() + tariff.freeDays) - 1);
  return { startedAt: s.toISOString(), stoppedAt: stop ? e.toISOString() : null, days, freeDays: tariff.freeDays, freeUntil: freeUntil.toISOString(), chargeableDays: Math.max(0, days - tariff.freeDays), amountMinor: amount, running: !stop };
}

// ---------------------------------------------------------------- hazardous goods (UN classes)
export const HAZMAT_CLASSES = [
  { code: '1', label: 'Explosives' },
  { code: '2.1', label: 'Flammable gases' },
  { code: '2.2', label: 'Non-flammable, non-toxic gases' },
  { code: '2.3', label: 'Toxic gases' },
  { code: '3', label: 'Flammable liquids' },
  { code: '4.1', label: 'Flammable solids' },
  { code: '4.2', label: 'Spontaneously combustible' },
  { code: '4.3', label: 'Dangerous when wet' },
  { code: '5.1', label: 'Oxidisers' },
  { code: '5.2', label: 'Organic peroxides' },
  { code: '6.1', label: 'Toxic substances' },
  { code: '6.2', label: 'Infectious substances' },
  { code: '7', label: 'Radioactive' },
  { code: '8', label: 'Corrosives' },
  { code: '9', label: 'Miscellaneous dangerous goods' },
] as const;
