// Demo data: a realistic Indian logistics network. Live records are created through the real service
// functions (so every invariant applies); 60 days of settled history is back-filled for analytics.

import { placeByCode, roadKm, transitMinutes, vehicleClass, estimateEmissions, ref, type OrgType, type Role } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { buildActor, type Actor } from '../platform/actor.ts';
import { addMembership, createOrg, createUser } from '../platform/auth.ts';
import { S } from '../platform/services.ts';
import { runDueJobs } from '../platform/jobs.ts';
import { drainOutbox } from '../platform/events.ts';
import { createDriver, createVehicle, provisionDriverLogin, upsertCredential } from '../modules/fleet.ts';
import { awardTender, createShipments, type ShipmentInput } from '../modules/freight.ts';
import { ingestTelemetry, type TripRow } from '../modules/exec.ts';
import { proxyMilestone, confirmPod } from '../modules/pod.ts';
import { runClearance, updatePartB } from '../modules/compliance.ts';
import { openDispute, runReconciliation } from '../modules/settlement.ts';
import { recomputeRateIndex, forecastDemand } from '../modules/intel.ts';
import { recomputeTrustScores } from '../modules/trust.ts';
import { computeGst } from '../modules/tax.ts';
import { vaultPut } from '../platform/vault.ts';
import { placeOrder, transitionOrder } from '../routes/market-routes.ts';

export const DEMO_PASSWORD = 'fleetmatch123';

interface OrgSeed {
  key: string;
  type: OrgType;
  name: string;
  city: string;
  place: string;
  gstin?: string;
  settings?: Record<string, unknown>;
  users: Array<{ name: string; email: string; role: Role }>;
}

const ORGS: OrgSeed[] = [
  { key: 'ops', type: 'PLATFORM', name: '', city: 'Bengaluru', place: 'BLR', users: [{ name: 'Anita Desai', email: 'ops@fleetmatch.in', role: 'ADMIN' }, { name: 'Karthik Iyer', email: 'finance@fleetmatch.in', role: 'FINANCE' }, { name: 'Neha Kapoor', email: 'risk@fleetmatch.in', role: 'RISK' }, { name: 'Faisal Khan', email: 'support@fleetmatch.in', role: 'SUPPORT' }] },
  { key: 'sundaram', type: 'SHIPPER', name: 'Sundaram Textiles', city: 'Tiruppur', place: 'TUP', gstin: '33AABCS1234F1Z5', users: [{ name: 'Priya Raman', email: 'priya@sundaramtextiles.in', role: 'OWNER' }, { name: 'Dinesh Kumar', email: 'dinesh@sundaramtextiles.in', role: 'DISPATCHER' }] },
  { key: 'kaveri', type: 'SHIPPER', name: 'Kaveri Agro Foods', city: 'Bengaluru', place: 'BLR', gstin: '29AACCK5678G1Z2', users: [{ name: 'Arjun Hegde', email: 'arjun@kaveriagro.in', role: 'OWNER' }] },
  { key: 'bharat', type: 'SHIPPER', name: 'Bharat Steel Distributors', city: 'Pune', place: 'PNQ', gstin: '27AAACB9012H1Z9', settings: { defaultTenderMode: 'FIXED' }, users: [{ name: 'Meera Joshi', email: 'meera@bharatsteel.in', role: 'OWNER' }] },
  { key: 'swift', type: 'BROKER', name: 'Swift Freight Brokers', city: 'Delhi', place: 'DEL', gstin: '07AAICS3456J1Z1', users: [{ name: 'Vikram Malhotra', email: 'vikram@swiftfreight.in', role: 'OWNER' }] },
  { key: 'namakkal', type: 'CARRIER', name: 'Namakkal Roadways', city: 'Namakkal', place: 'NMK', gstin: '33AAFCN4567K1Z3', settings: { gstRegime: 'GTA_RCM_5', tdsCategory: 'COMPANY', tdsDeclaration: false, panVerified: true, paKycVerified: true }, users: [{ name: 'Senthil Kumar', email: 'senthil@namakkalroadways.in', role: 'OWNER' }, { name: 'Kavitha Murali', email: 'kavitha@namakkalroadways.in', role: 'DISPATCHER' }] },
  { key: 'western', type: 'CARRIER', name: 'Western Express Carriers', city: 'Mumbai', place: 'MUM', gstin: '27AABCW7890L1Z6', settings: { gstRegime: 'GTA_FCM_18', tdsCategory: 'COMPANY', tdsDeclaration: false, panVerified: true, paKycVerified: true }, users: [{ name: 'Rahul Patil', email: 'rahul@westernexpress.in', role: 'OWNER' }] },
  { key: 'ganga', type: 'CARRIER', name: 'Ganga Logistics', city: 'Delhi', place: 'DEL', gstin: '07AAHCG2345M1Z8', settings: { gstRegime: 'GTA_RCM_5', tdsCategory: 'COMPANY', tdsDeclaration: false, panVerified: true, paKycVerified: true }, users: [{ name: 'Amit Sharma', email: 'amit@gangalogistics.in', role: 'OWNER' }] },
  { key: 'arun', type: 'CARRIER', name: 'Arun Transport', city: 'Salem', place: 'SXV', settings: { gstRegime: 'GTA_RCM_5', tdsCategory: 'INDIVIDUAL', tdsDeclaration: true, panVerified: true, paKycVerified: false }, users: [{ name: 'Arun Prakash', email: 'arun@aruntransport.in', role: 'OWNER' }] },
  { key: 'dhaba', type: 'PARTNER', name: 'Highway Dhaba Collective', city: 'Krishnagiri', place: 'KGI', settings: { commissionBps: 800 }, users: [{ name: 'Gurpreet Singh', email: 'partner@dhabacollective.in', role: 'OWNER' }] },
  { key: 'safehalt', type: 'PARTNER', name: 'SafeHalt Truck Parks', city: 'Hosur', place: 'HSR', settings: { commissionBps: 1000 }, users: [{ name: 'Lakshmi Narayanan', email: 'partner@safehalt.in', role: 'OWNER' }] },
  { key: 'rescue', type: 'PARTNER', name: 'RoadRescue Mechanics', city: 'Salem', place: 'SXV', settings: { commissionBps: 1200 }, users: [{ name: 'Joseph Antony', email: 'partner@roadrescue.in', role: 'OWNER' }] },
  { key: 'fuels', type: 'PARTNER', name: 'Bharat Highway Fuels', city: 'Nagpur', place: 'NAG', settings: { commissionBps: 150 }, users: [{ name: 'Sanjay Deshmukh', email: 'partner@highwayfuels.in', role: 'OWNER' }] },
  { key: 'greencharge', type: 'PARTNER', name: 'GreenCharge EV Hubs', city: 'Chennai', place: 'MAA', settings: { commissionBps: 900 }, users: [{ name: 'Divya Menon', email: 'partner@greencharge.in', role: 'OWNER' }] },
  { key: 'truload', type: 'PARTNER', name: 'TruLoad Weighbridges', city: 'Chakan', place: 'CHK', settings: { commissionBps: 1000 }, users: [{ name: 'Prakash Jadhav', email: 'partner@truload.in', role: 'OWNER' }] },
  { key: 'southware', type: 'PARTNER', name: 'Southern Warehousing & Cold Chain', city: 'Sriperumbudur', place: 'SPB', settings: { commissionBps: 700 }, users: [{ name: 'Revathi Subramanian', email: 'partner@southernwarehousing.in', role: 'OWNER' }] },
  { key: 'crewforce', type: 'PARTNER', name: 'CrewForce Labour & Equipment', city: 'Bhiwandi', place: 'BHW', settings: { commissionBps: 1000 }, users: [{ name: 'Imran Shaikh', email: 'partner@crewforce.in', role: 'OWNER' }] },
  { key: 'boxlink', type: 'PARTNER', name: 'BoxLink Containers', city: 'JNPT Nhava Sheva', place: 'JNP', settings: { commissionBps: 800 }, users: [{ name: 'Nikhil Rao', email: 'partner@boxlink.in', role: 'OWNER' }] },
  { key: 'securecargo', type: 'PARTNER', name: 'SecureCargo Insurance Brokers', city: 'Mumbai', place: 'MUM', settings: { commissionBps: 1500 }, users: [{ name: 'Farah Siddiqui', email: 'partner@securecargo.in', role: 'OWNER' }] },
  { key: 'skilldrive', type: 'PARTNER', name: 'SkillDrive Academy & Clinics', city: 'Namakkal', place: 'NMK', settings: { commissionBps: 1000 }, users: [{ name: 'Dr. Ramesh Babu', email: 'partner@skilldrive.in', role: 'OWNER' }] },
  { key: 'truckbazaar', type: 'PARTNER', name: 'TruckBazaar Dealers & Finance', city: 'Hosur', place: 'HSR', settings: { commissionBps: 500 }, users: [{ name: 'Suresh Reddy', email: 'partner@truckbazaar.in', role: 'OWNER' }] },
  { key: 'circleback', type: 'PARTNER', name: 'CircleBack Reverse Logistics', city: 'Chennai', place: 'MAA', settings: { commissionBps: 900 }, users: [{ name: 'Ananya Krishnan', email: 'partner@circleback.in', role: 'OWNER' }] },
  { key: 'portlink', type: 'PARTNER', name: 'PortLink Customs & Documentation', city: 'Chennai', place: 'ENR', settings: { commissionBps: 1000 }, users: [{ name: 'Mohammed Irfan', email: 'partner@portlink.in', role: 'OWNER' }] },
];

const VEHICLES: Record<string, Array<[reg: string, cls: string, body?: string]>> = {
  namakkal: [['TN28AB1234', 'MCV_22FT'], ['TN28AB2345', 'MCV_22FT'], ['TN28AC3456', 'HCV_24FT'], ['TN28AC4455', 'HCV_24FT'], ['TN28AD5678', 'CONTAINER_32_MXL'], ['TN28AD6789', 'CONTAINER_32_MXL'], ['TN28AE7890', 'TAURUS_12W', 'OPEN'], ['TN28AF8901', 'REEFER_32FT', 'REEFER']],
  western: [['MH04CD1122', 'CONTAINER_32_SXL'], ['MH04CD3344', 'CONTAINER_32_SXL'], ['MH04CE5566', 'CONTAINER_32_MXL'], ['MH04CE7788', 'CONTAINER_32_MXL'], ['MH04CF9900', 'TRAILER_40FT', 'FLATBED'], ['MH04CG1357', 'REEFER_32FT', 'REEFER']],
  ganga: [['DL1LAB1234', 'MCV_19FT'], ['DL1LAC2345', 'HCV_24FT'], ['DL1LAD3456', 'HCV_24FT'], ['DL1LAE4567', 'CONTAINER_32_MXL'], ['DL1LAF5678', 'TAURUS_12W', 'OPEN']],
  arun: [['TN30BA1111', 'LCV_14FT'], ['TN30BA2222', 'MCV_19FT'], ['TN30BA3333', 'MCV_22FT']],
};

const DRIVERS: Record<string, Array<[name: string, phone: string, lang: string[]]>> = {
  namakkal: [['Murugan Selvam', '+919000000001', ['ta', 'en']], ['Ravi Shankar', '+919000000002', ['ta', 'hi']], ['Karthikeyan R', '+919000000003', ['ta']], ['Balaji Natarajan', '+919000000004', ['ta', 'en']], ['Saravanan P', '+919000000005', ['ta']], ['Ganesan M', '+919000000006', ['ta', 'te']], ['Selvaraj K', '+919000000007', ['ta']], ['Manikandan V', '+919000000008', ['ta', 'kn']]],
  western: [['Santosh Pawar', '+919000000011', ['mr', 'hi']], ['Dattatray Shinde', '+919000000012', ['mr', 'hi']], ['Imtiaz Ansari', '+919000000013', ['hi', 'ur']], ['Ganesh Kale', '+919000000014', ['mr']], ['Rajesh Yadav', '+919000000015', ['hi']], ['Prashant More', '+919000000016', ['mr', 'en']]],
  ganga: [['Ramesh Chand', '+919000000021', ['hi']], ['Surinder Singh', '+919000000022', ['hi', 'pa']], ['Mohan Lal', '+919000000023', ['hi']], ['Bablu Kumar', '+919000000024', ['hi']], ['Harpreet Gill', '+919000000025', ['pa', 'hi']]],
  arun: [['Arun Prakash', '+919000000031', ['ta', 'en']], ['Velmurugan S', '+919000000032', ['ta']], ['Pandian R', '+919000000033', ['ta']]],
};

type Point = [category: string, partner: string, name: string, place: string, dLat: number, dLon: number, corridor: string, amenities: string[], capacity: number | null, offerings: Array<[name: string, unit: string, priceRupees: number, gstBps: number]>];

const POINTS: Point[] = [
  ['FOOD', 'dhaba', 'Sher-e-Punjab Dhaba', 'KGI', 0.05, -0.04, 'NH44', ['TRUCK_PARKING', 'VEG', 'NON_VEG', '24x7', 'CLEAN_TOILETS'], 60, [['Veg thali', 'PLATE', 120, 500], ['Chicken biryani', 'PLATE', 180, 500], ['Parotta & kurma', 'PLATE', 90, 500], ['Masala tea', 'CUP', 15, 500], ['Drinking water 1 L', 'BOTTLE', 20, 1800]]],
  ['FOOD', 'dhaba', 'Annapoorna Highway Mess', 'SXV', 0.04, 0.03, 'NH44', ['VEG', 'TRUCK_PARKING', 'TIFFIN'], 40, [['South Indian meals', 'PLATE', 110, 500], ['Idli vada (4 pcs)', 'PLATE', 60, 500], ['Filter coffee', 'CUP', 20, 500]]],
  ['FOOD', 'dhaba', 'Highway King Dhaba', 'NAG', -0.06, 0.05, 'NH44', ['24x7', 'NON_VEG', 'TRUCK_PARKING', 'SHOWERS'], 80, [['Dal makhani & roti', 'PLATE', 130, 500], ['Egg curry & rice', 'PLATE', 120, 500], ['Lassi', 'GLASS', 40, 500]]],
  ['FOOD', 'dhaba', 'Hotel Sagar Truckers Point', 'BDQ', 0.05, -0.06, 'NH48', ['24x7', 'VEG', 'TRUCK_PARKING'], 50, [['Gujarati thali', 'PLATE', 140, 500], ['Poha', 'PLATE', 40, 500], ['Chai', 'CUP', 12, 500]]],
  ['TIFFIN', 'dhaba', 'Fleet Tiffin Service — Namakkal', 'NMK', 0.01, 0.01, 'NH44', ['SCHEDULED', 'BULK'], null, [['Daily lunch tiffin', 'MEAL', 95, 500], ['Weekly fleet meal plan (14 meals)', 'PLAN', 1250, 500]]],
  ['PARKING', 'safehalt', 'SafeHalt Hosur Truck Park', 'HSR', 0.03, 0.04, 'NH44', ['SECURE_PARKING', 'CCTV', 'GUARDS', 'SHOWERS', 'DORM', 'DHABA'], 120, [['Night parking (secure)', 'NIGHT', 250, 1800], ['12-hour parking', 'SLOT', 150, 1800]]],
  ['PARKING', 'safehalt', 'SafeHalt Kurnool Park', 'KNL', -0.04, 0.05, 'NH44', ['SECURE_PARKING', 'CCTV', '24x7'], 90, [['Night parking (secure)', 'NIGHT', 220, 1800]]],
  ['REST_STAY', 'safehalt', 'SafeHalt Driver Dormitory — Panipat', 'PNP', 0.02, -0.03, 'NH44', ['DORM', 'SHOWERS', 'LAUNDRY', 'WIFI'], 40, [['Dorm bed (night)', 'NIGHT', 300, 1200], ['Private room (night)', 'NIGHT', 800, 1200]]],
  ['HYGIENE', 'safehalt', 'SafeHalt Wash & Rest — Nagpur', 'NAG', 0.07, 0.02, 'NH44', ['SHOWERS', 'LAUNDRY', 'CLEAN_TOILETS'], 20, [['Hot shower', 'USE', 50, 1800], ['Laundry (per kg)', 'KG', 100, 1800]]],
  ['ROADSIDE', 'rescue', 'RoadRescue 24×7 — Salem', 'SXV', -0.03, -0.02, 'NH44', ['24x7', 'MOBILE_VAN'], null, [['Breakdown visit (first hour)', 'VISIT', 800, 1800], ['Additional labour', 'HOUR', 400, 1800]]],
  ['TYRE', 'rescue', 'RoadRescue Tyre Point — Krishnagiri', 'KGI', -0.02, 0.05, 'NH44', ['24x7', 'NITROGEN'], null, [['Tubeless puncture repair', 'JOB', 250, 1800], ['Tyre change (labour)', 'JOB', 600, 1800]]],
  ['TOWING', 'rescue', 'RoadRescue Heavy Towing — Hyderabad', 'HYD', 0.08, -0.05, 'NH44', ['HEAVY_CRANE', '24x7'], null, [['Heavy tow (base)', 'TRIP', 2500, 1800], ['Tow distance', 'KM', 120, 1800]]],
  ['BATTERY', 'rescue', 'RoadRescue Battery Assist — Vellore', 'VLR', 0.02, 0.02, 'NH48', ['24x7'], null, [['Jump start', 'JOB', 500, 1800], ['24V battery replacement (fitting)', 'JOB', 900, 1800]]],
  ['FUEL', 'fuels', 'Highway Fuels — Nagpur Bypass', 'NAG', -0.05, -0.05, 'NH44', ['DIESEL', 'DEF', 'FASTAG', 'TRUCK_PARKING', '24x7'], null, [['High-speed diesel', 'LITRE', 90.5, 0], ['DEF / AdBlue', 'LITRE', 65, 1800]]],
  ['FUEL', 'fuels', 'Highway Fuels — Krishnagiri', 'KGI', 0.06, 0.06, 'NH44', ['DIESEL', 'DEF', '24x7'], null, [['High-speed diesel', 'LITRE', 91.2, 0], ['DEF / AdBlue', 'LITRE', 66, 1800]]],
  ['FUEL', 'fuels', 'Highway Fuels — Vadodara', 'BDQ', -0.04, 0.05, 'NH48', ['DIESEL', 'CNG', '24x7'], null, [['High-speed diesel', 'LITRE', 89.8, 0]]],
  ['DEF', 'fuels', 'Highway Fuels DEF Depot — Panipat', 'PNP', 0.03, 0.05, 'NH44', ['DEF'], null, [['DEF 20 L can', 'CAN', 1250, 1800]]],
  ['EV_CHARGING', 'greencharge', 'GreenCharge Sriperumbudur Truck Hub', 'SPB', 0.03, -0.02, 'NH48', ['CCS2', '240kW', 'LOUNGE'], 8, [['DC fast charge', 'KWH', 22, 1800]]],
  ['EV_CHARGING', 'greencharge', 'GreenCharge Hosur Depot', 'HSR', -0.02, 0.03, 'NH44', ['CCS2', '120kW'], 4, [['DC fast charge', 'KWH', 21, 1800]]],
  ['WEIGHBRIDGE', 'truload', 'TruLoad Chakan 100T Weighbridge', 'CHK', 0.02, 0.02, 'NH60', ['100T', 'CAMERA', 'PRINTED_SLIP'], null, [['Two-pass weighment', 'WEIGHMENT', 150, 1800]]],
  ['WEIGHBRIDGE', 'truload', 'TruLoad Tiruppur Weighbridge', 'TUP', 0.03, -0.02, 'NH544', ['80T', 'CAMERA'], null, [['Two-pass weighment', 'WEIGHMENT', 120, 1800]]],
  ['WEIGHBRIDGE', 'truload', 'TruLoad Nagpur Weighbridge', 'NAG', 0.04, 0.06, 'NH44', ['100T', 'CAMERA'], null, [['Two-pass weighment', 'WEIGHMENT', 150, 1800]]],
  ['WAREHOUSE', 'southware', 'Southern DC — Sriperumbudur (Grade A)', 'SPB', -0.03, 0.04, 'NH48', ['GRADE_A', 'RACKING', 'CCTV', 'CROSS_DOCK'], 4000, [['Pallet storage', 'PALLET_DAY', 40, 1800], ['Cross-dock handling', 'CARTON', 15, 1800]]],
  ['COLD_STORAGE', 'southware', 'Southern Cold Chain — Hosur (−18 to +4 °C)', 'HSR', 0.04, -0.04, 'NH44', ['MULTI_TEMP', 'FSSAI', 'GENSET'], 1500, [['Chilled pallet', 'PALLET_DAY', 85, 1800], ['Frozen pallet', 'PALLET_DAY', 110, 1800]]],
  ['WAREHOUSE', 'southware', 'Southern DC — Bhiwandi', 'BHW', 0.02, 0.03, 'NH48', ['GRADE_A', 'RACKING'], 6000, [['Pallet storage', 'PALLET_DAY', 45, 1800]]],
  ['LABOUR', 'crewforce', 'CrewForce Loading Crews — Bhiwandi', 'BHW', -0.02, 0.02, 'NH48', ['VERIFIED_CREW', 'PPE'], 12, [['Loading crew (4 people, 2 h)', 'JOB', 1600, 1800], ['Extra loader', 'HOUR', 350, 1800]]],
  ['EQUIPMENT', 'crewforce', 'CrewForce MHE Rentals — Chakan', 'CHK', -0.03, 0.03, 'NH60', ['FORKLIFT', 'CRANE', 'OPERATOR'], 6, [['Forklift 3 T with operator', 'HOUR', 1200, 1800], ['Crane 25 T with operator', 'HOUR', 4500, 1800]]],
  ['CONTAINER', 'boxlink', 'BoxLink Empty Container Yard — JNPT', 'JNP', 0.02, 0.03, 'JNPT', ['20FT', '40FT', 'INSPECTED'], 300, [['20 ft dry container', 'DAY', 1800, 1800], ['40 ft dry container', 'DAY', 2800, 1800]]],
  ['TRAILER', 'boxlink', 'BoxLink Trailer Pool — Navi Mumbai', 'NVM', 0.01, 0.02, 'JNPT', ['FLATBED', 'SKELETAL'], 40, [['40 ft flatbed trailer', 'DAY', 3500, 1800]]],
  ['CARGO_INSURANCE', 'securecargo', 'SecureCargo All-Risk Transit Cover', 'MUM', 0, 0, 'ALL', ['IRDAI_LICENSED', 'INSTANT_POLICY'], null, [['All-risk transit cover per ₹1 lakh', 'COVER', 80, 1800]]],
  ['INSPECTION', 'securecargo', 'SecureCargo Surveyors — Chennai', 'MAA', 0.02, -0.03, 'ALL', ['IRDAI_SURVEYOR'], null, [['Pre-load cargo inspection', 'VISIT', 2500, 1800]]],
  ['TRAINING', 'skilldrive', 'SkillDrive Defensive Driving School', 'NMK', 0.02, -0.01, 'NH44', ['CERTIFIED', 'SIMULATOR', 'TAMIL', 'HINDI'], 30, [['Defensive driving (2 days)', 'COURSE', 2500, 1800], ['Hazmat (ADR) certification', 'COURSE', 6000, 1800]]],
  ['HEALTHCARE', 'skilldrive', 'SkillDrive Driver Health Clinic — Krishnagiri', 'KGI', 0.01, 0.03, 'NH44', ['EYE_TEST', 'BP_SUGAR', 'NIGHT_OPD'], 20, [['Driver health check (eyes, BP, sugar)', 'VISIT', 500, 0], ['Doctor consultation', 'VISIT', 300, 0]]],
  ['VEHICLE_SALES', 'truckbazaar', 'TruckBazaar Certified Used Trucks — Hosur', 'HSR', 0.05, 0.02, 'NH44', ['INSPECTED', 'WARRANTY', 'RC_TRANSFER'], null, [['150-point used-truck inspection', 'JOB', 1500, 1800], ['Test drive booking', 'SLOT', 0, 0]]],
  ['VEHICLE_FINANCE', 'truckbazaar', 'TruckBazaar Finance Desk', 'HSR', 0.05, 0.03, 'ALL', ['NBFC_PARTNERS', 'INSURANCE'], null, [['Loan & insurance consultation', 'SLOT', 0, 0]]],
  ['REVERSE', 'circleback', 'CircleBack Returns & Scrap — Chennai', 'MAA', -0.04, -0.05, 'ALL', ['AUTHORISED_RECYCLER', 'EPR'], null, [['Returns pickup (per trip)', 'TRIP', 2500, 1800], ['Scrap metal pickup', 'TONNE', 1200, 1800]]],
  ['PACKAGING', 'circleback', 'CircleBack Pallet Pool', 'MAA', -0.04, -0.04, 'ALL', ['RETURNABLE', 'TRACKED'], 5000, [['Plastic pallet (rent per trip)', 'ITEM', 60, 1800], ['Returnable crate (rent per trip)', 'ITEM', 12, 1800]]],
  ['CUSTOMS', 'portlink', 'PortLink Customs House Agent — Chennai Port', 'ENR', 0.02, -0.02, 'PORT', ['LICENSED_CHA', 'ICEGATE'], null, [['Import clearance', 'SHIPMENT', 7500, 1800], ['Export shipping bill', 'SHIPMENT', 5000, 1800]]],
  ['DOCUMENTATION', 'portlink', 'PortLink Permits & Documents', 'MAA', 0.01, 0.01, 'ALL', ['NATIONAL_PERMIT', 'FITNESS'], null, [['National permit renewal assistance', 'JOB', 1500, 1800], ['Fitness certificate booking', 'JOB', 1000, 1800]]],
];

const iso = (d: Date) => d.toISOString().slice(0, 10);
const days = (n: number) => new Date(Date.now() + n * 86400_000);

function mkActor(org: { id: string; type: OrgType; name: string }, role: Role, userId: string | null, driverId: string | null = null): Actor {
  return buildActor({ kind: 'user', userId, name: 'Seeder', orgId: org.id, orgType: org.type, orgName: org.name, role, membershipId: null, driverId, sessionId: null, apiKeyId: null, scopes: null, locale: 'en', ip: '127.0.0.1' });
}

async function settle() {
  for (let i = 0; i < 12; i++) {
    const n = (await runDueJobs(100)) + (await drainOutbox());
    if (!n) break;
  }
}

export async function seedDemo(): Promise<{ seeded: boolean; orgs?: number; trips?: number }> {
  const exists = await S.db.query(`SELECT 1 FROM core.orgs WHERE slug = 'sundaram-textiles'`);
  if (exists.length) return { seeded: false };
  const t0 = Date.now();
  const orgs: Record<string, { id: string; type: OrgType; name: string; userId: string }> = {};
  const users: Record<string, string> = {};

  // ---------------------------------------------------------------- organisations & people
  await S.db.system(async (sql) => {
    for (const o of ORGS) {
      const id = o.key === 'ops' ? S.platformOrgId : await createOrg(sql, { type: o.type, name: o.name, city: o.city, placeCode: o.place, state: placeByCode(o.place)?.state, gstin: o.gstin ?? null, settings: o.settings });
      let first = '';
      for (const u of o.users) {
        const userId = await createUser(sql, { name: u.name, email: u.email, password: DEMO_PASSWORD });
        await addMembership(sql, id, userId, u.role);
        users[u.email] = userId;
        first ||= userId;
      }
      orgs[o.key] = { id, type: o.type, name: o.name || 'FleetMatch Ω Operations', userId: first };
      if (o.type !== 'PLATFORM') {
        // Back-date tenure so trust scores and risk rules behave like an established network.
        await sql.query(`UPDATE core.orgs SET created_at = now() - interval '220 days', kyc_status = CASE WHEN $2 THEN 'VERIFIED' ELSE kyc_status END WHERE id = $1`, [id, o.key !== 'arun']);
        if (o.gstin) await upsertCredential(sql, id, { subjectType: 'ORG', subjectId: id, type: 'ORG_GSTIN', number: o.gstin }, { tier: 'E3', source: 'GSTN', ttlDays: 180, evidence: o.gstin });
      }
    }
    // Arun Transport: verified PAN but PA sub-merchant KYC still pending (shows payout holds).
    await sql.query(`UPDATE core.orgs SET kyc_status = 'VERIFIED' WHERE id = $1`, [orgs.arun!.id]);
  });

  // ---------------------------------------------------------------- fleets
  const fleet: Record<string, { vehicles: Array<{ id: string; reg: string; cls: string }>; drivers: Array<{ id: string; name: string; phone: string }> }> = {};
  for (const key of Object.keys(VEHICLES)) {
    const org = orgs[key]!;
    const owner = mkActor(org, 'OWNER', org.userId);
    fleet[key] = { vehicles: [], drivers: [] };
    for (const [reg, cls, body] of VEHICLES[key]!) {
      const special = reg === 'TN28AC4455' ? { VEHICLE_FITNESS: iso(days(9)) } : reg === 'DL1LAE4567' ? { VEHICLE_PUC: iso(days(-3)) } : {};
      const docs = [
        { type: 'VEHICLE_RC' as const, validTo: iso(days(1800)) },
        { type: 'VEHICLE_INSURANCE' as const, validTo: iso(days(240)), issuer: 'National Insurance' },
        { type: 'VEHICLE_FITNESS' as const, validTo: special.VEHICLE_FITNESS ?? iso(days(330)) },
        { type: 'VEHICLE_PERMIT' as const, validTo: iso(days(700)), issuer: 'National Permit' },
        { type: 'VEHICLE_PUC' as const, validTo: special.VEHICLE_PUC ?? iso(days(120)) },
      ];
      const id = await S.db.tx({ orgId: org.id, userId: org.userId, orgType: org.type }, (sql) =>
        createVehicle(sql, owner, { registrationNo: reg, vehicleClass: cls, bodyType: body, make: cls.startsWith('LCV') ? 'Eicher' : cls.startsWith('MCV') ? 'Ashok Leyland' : 'Tata Motors', model: cls.replace(/_/g, ' '), year: 2019 + (reg.charCodeAt(7) % 6), homeBase: ORGS.find((o) => o.key === key)!.place, documents: docs }),
      );
      fleet[key]!.vehicles.push({ id, reg, cls });
    }
    for (const [name, phone, lang] of DRIVERS[key]!) {
      const d = await S.db.system(async (sql) => {
        const created = await createDriver(sql, owner, { name, phone, dlNumber: `${phone.slice(-4)}DL${ORGS.find((o) => o.key === key)!.place}2019${phone.slice(-6)}`, dlValidTo: iso(days(1400)), languages: lang, experienceYears: 6 + (phone.charCodeAt(12) % 15), homeBase: ORGS.find((o) => o.key === key)!.place, hazmatEndorsed: name.startsWith('Rajesh') || name.startsWith('Ramesh') });
        await provisionDriverLogin(sql, org.id, created.id, name, created.phone, lang[0] === 'en' ? 'en' : lang[0]!);
        return created;
      });
      fleet[key]!.drivers.push({ id: d.id, name, phone });
    }
    await S.db.system(async (sql) => {
      await sql.query(`UPDATE fleet.drivers SET rating_avg = 4.2 + (random() * 0.7)::numeric(3,2), rating_count = 8 + floor(random() * 40)::int, safety_score = 75 + floor(random() * 22)::int WHERE org_id = $1`, [org.id]);
      // Owner-attested ≤10 truck TDS declaration (s.393(4)) for the small fleet.
      if (key === 'arun') await upsertCredential(sql, org.id, { subjectType: 'ORG', subjectId: org.id, type: 'ORG_TDS_DECL', attributes: { ownedVehicles: 3 } }, { tier: 'E2', source: 'OWNER_DECLARATION', ttlDays: 365, evidence: 'decl-fy26-27' });
    });
  }

  // ---------------------------------------------------------------- payee accounts (approved + one in cool-down)
  await S.db.system(async (sql) => {
    const banks: Record<string, [string, string, string]> = { namakkal: ['NAMAKKAL ROADWAYS', 'IOBA0001234', '012301000045678'], western: ['WESTERN EXPRESS CARRIERS', 'HDFC0001122', '50200012345678'], ganga: ['GANGA LOGISTICS', 'PUNB0123400', '1234000100056789'], arun: ['ARUN PRAKASH', 'CNRB0001567', '1567101000123'], dhaba: ['HIGHWAY DHABA COLLECTIVE', 'SBIN0001234', '30123456789'], safehalt: ['SAFEHALT TRUCK PARKS', 'ICIC0000456', '045605001234'], rescue: ['ROADRESCUE MECHANICS', 'UTIB0000789', '917020012345678'] };
    for (const [key, [holder, ifsc, acct]] of Object.entries(banks)) {
      const ref = await vaultPut(sql, orgs[key]!.id, 'BANK_ACCOUNT', acct);
      const row = await sql.one<{ id: string }>(`INSERT INTO ledger.payee_accounts (org_id, holder_name, bank_name, ifsc, account_last4, account_vault_id, penny_drop_status, penny_drop_name, name_match_score) VALUES ($1, $2, $3, $4, $5, $6, 'VERIFIED', $2, 97) RETURNING id`, [orgs[key]!.id, holder, ifsc.slice(0, 4), ifsc, acct.slice(-4), ref.id]);
      if (key !== 'western') await sql.query(`UPDATE ledger.payee_accounts SET status = 'ACTIVE', created_at = now() - interval '22 days', cooldown_until = now() - interval '20 days', approved_by = $2, approved_at = now() - interval '19 days' WHERE id = $1`, [row.id, users['finance@fleetmatch.in']]);
      else await sql.query(`UPDATE ledger.payee_accounts SET created_at = now() - interval '6 hours', cooldown_until = now() + interval '42 hours' WHERE id = $1`, [row.id]);
    }
    // Working-capital pool funded by the platform (advance track).
    const { postEntry, ACC } = await import('../modules/ledger.ts');
    await postEntry(sql, { track: 'WORKING_CAPITAL_ADVANCE', kind: 'CAPITAL_INJECTION', description: 'Platform working-capital pool for fuel/bata advances', idempotencyKey: 'seed:advance-pool', postings: [{ code: ACC.advPool, direction: 'D', amountMinor: 500_000_000 }, { code: ACC.advCapital, direction: 'C', amountMinor: 500_000_000 }] });
    await sql.query(`INSERT INTO ledger.mock_bank (code, balance_minor) VALUES ('WORKING_CAPITAL', 500000000) ON CONFLICT (code) DO NOTHING`);
  });

  // ---------------------------------------------------------------- service networks
  await S.db.system(async (sql) => {
    for (const [cat, partner, name, place, dLat, dLon, corridor, amenities, capacity, offerings] of POINTS) {
      const p = placeByCode(place)!;
      const sp = await sql.one<{ id: string }>(
        `INSERT INTO market.service_points (org_id, category, name, description, lat, lon, place_code, address, corridor, open_24x7, amenities, capacity, available, price_from_minor, rating_avg, rating_count, verified, verification_tier)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, true, 'E3') RETURNING id`,
        [orgs[partner]!.id, cat, name, `${name} on ${corridor} near ${p.name}.`, p.lat + dLat, p.lon + dLon, place, `${corridor}, near ${p.name}, ${p.state}`, corridor, amenities.includes('24x7'), amenities, capacity, capacity ? Math.round(capacity * 0.6) : null, Math.min(...offerings.map((o) => o[2])) * 100, (3.9 + Math.random() * 1).toFixed(2), 12 + Math.floor(Math.random() * 300)],
      );
      for (const [i, [oname, unit, price, gst]] of offerings.entries()) {
        await sql.query(`INSERT INTO market.offerings (org_id, service_point_id, name, unit, price_minor, gst_rate_bps, sort) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [orgs[partner]!.id, sp.id, oname, unit, Math.round(price * 100), gst, i]);
      }
      const credType = cat === 'WEIGHBRIDGE' ? 'PARTNER_LEGAL_METROLOGY' : cat === 'CARGO_INSURANCE' ? 'PARTNER_IRDAI' : cat === 'FOOD' || cat === 'TIFFIN' ? 'PARTNER_FSSAI' : 'PARTNER_TRADE_LICENSE';
      await upsertCredential(sql, orgs[partner]!.id, { subjectType: 'SERVICE_POINT', subjectId: sp.id, type: credType as never, validTo: iso(days(300)) }, { tier: 'E3', source: 'PARTNER_REGISTRY', ttlDays: 180, evidence: `${credType}:${sp.id}` });
    }
    for (const [cat, daily, per] of [['FOOD', 100000, 50000], ['TIFFIN', 30000, 15000], ['FUEL', 2500000, 1500000], ['DEF', 300000, 200000], ['PARKING', 50000, 30000], ['REST_STAY', 100000, 80000], ['HYGIENE', 20000, 15000], ['ROADSIDE', 1000000, 500000], ['TYRE', 500000, 300000], ['WEIGHBRIDGE', 50000, 20000]] as const) {
      await sql.query(`INSERT INTO market.spend_policies (org_id, category, daily_limit_minor, per_order_limit_minor) VALUES ($1, $2, $3, $4)`, [orgs.namakkal!.id, cat, daily, per]);
    }
  });

  // ---------------------------------------------------------------- contract (Contract Intelligence)
  await S.db.system(async (sql) => {
    const c = await sql.one<{ id: string }>(
      `INSERT INTO freight.contracts (org_id, name, valid_from, valid_to, payment_terms_days, sla, preferred_carriers, created_by) VALUES ($1, 'South India Garments Lanes FY26-27', '2026-04-01', '2027-03-31', 15, $2, $3, $4) RETURNING id`,
      [orgs.sundaram!.id, JSON.stringify({ onTimePickupPct: 95, onTimeDeliveryPct: 93, podWithinHours: 24, detentionFreeHours: 4, detentionPerHourMinor: 50000, lateDeliveryPenaltyBps: 200 }), [orgs.namakkal!.id, orgs.arun!.id], orgs.sundaram!.userId],
    );
    for (const [o, d, cls, rate] of [['TUP', 'MAA', 'MCV_22FT', 3_850_000], ['TUP', 'BLR', 'MCV_22FT', 3_250_000], ['TUP', 'HYD', 'HCV_24FT', 9_400_000]] as const) {
      await sql.query(`INSERT INTO freight.contract_lanes (org_id, contract_id, origin_code, dest_code, vehicle_class, rate_minor) VALUES ($1, $2, $3, $4, $5, $6)`, [orgs.sundaram!.id, c.id, o, d, cls, rate]);
    }
  });

  // ---------------------------------------------------------------- 60 days of settled history (analytics, rate index, SLA, carbon)
  const lanes: Array<[shipper: string, carrier: string, o: string, d: string, cls: string, commodity: string, cargo: string]> = [
    ['sundaram', 'namakkal', 'TUP', 'MAA', 'MCV_22FT', 'Cotton knitwear', 'TEXTILES'], ['sundaram', 'arun', 'TUP', 'BLR', 'MCV_22FT', 'Hosiery cartons', 'TEXTILES'], ['sundaram', 'namakkal', 'TUP', 'HYD', 'HCV_24FT', 'Garments', 'TEXTILES'],
    ['sundaram', 'western', 'TUP', 'MUM', 'CONTAINER_32_MXL', 'Export garments', 'TEXTILES'], ['sundaram', 'ganga', 'TUP', 'DEL', 'CONTAINER_32_MXL', 'Garments', 'TEXTILES'],
    ['kaveri', 'namakkal', 'BLR', 'MAA', 'REEFER_32FT', 'Frozen vegetables', 'PERISHABLE'], ['kaveri', 'western', 'BLR', 'HYD', 'MCV_19FT', 'Packaged foods', 'FMCG'], ['kaveri', 'arun', 'BLR', 'CJB', 'MCV_19FT', 'Rice bags', 'AGRI'],
    ['kaveri', 'western', 'BLR', 'PNQ', 'CONTAINER_32_SXL', 'Snacks', 'FMCG'], ['kaveri', 'namakkal', 'BLR', 'COK', 'REEFER_32FT', 'Dairy', 'PERISHABLE'],
    ['bharat', 'western', 'MUM', 'DEL', 'TRAILER_40FT', 'TMT bars', 'STEEL'], ['bharat', 'ganga', 'PNQ', 'AMD', 'TAURUS_12W', 'Steel coils', 'STEEL'], ['bharat', 'western', 'MUM', 'NAG', 'TAURUS_12W', 'Structural steel', 'STEEL'], ['bharat', 'namakkal', 'PNQ', 'BLR', 'TAURUS_12W', 'Steel sheets', 'STEEL'],
  ];
  let histCount = 0;
  await S.db.system(async (sql) => {
    let n = 0;
    for (let day = 60; day >= 2; day--) {
      const perDay = 1 + (day % 3 === 0 ? 2 : 1);
      for (let k = 0; k < perDay; k++) {
        const [sKey, cKey, oc, dc, clsCode, commodity, cargoType] = lanes[(day * 7 + k * 3) % lanes.length]!;
        await insertHistoricTrip(sql, { shipper: orgs[sKey]!, carrier: orgs[cKey]!, oc, dc, clsCode, commodity, cargoType, daysAgo: day, seq: ++n, vehicles: fleet[cKey]!.vehicles, drivers: fleet[cKey]!.drivers });
        histCount++;
      }
    }
  });
  await recomputeRateIndex();
  await forecastDemand();

  // ---------------------------------------------------------------- live network (real service calls)
  const actor = (key: string, role: Role = 'OWNER') => mkActor(orgs[key]!, role, orgs[key]!.userId);
  const soon = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const book = async (key: string, b: Partial<ShipmentInput> & { o: string; d: string; cls: string }) => {
    const p = placeByCode(b.o)!;
    const input: ShipmentInput = {
      origin: { placeCode: b.o, address: `Warehouse, ${p.name}` },
      destination: { placeCode: b.d, address: `Receiving dock, ${placeByCode(b.d)!.name}` },
      pickupFrom: b.pickupFrom ?? soon(2),
      pickupTo: b.pickupTo ?? soon(8),
      vehicleClass: b.cls,
      weightKg: b.weightKg ?? Math.round(vehicleClass(b.cls).capacityKg * 0.8),
      packages: b.packages ?? 240,
      cargoType: b.cargoType ?? 'GENERAL',
      commodity: b.commodity,
      hsnCode: b.hsnCode ?? '6109',
      cargoValueMinor: b.cargoValueMinor ?? 180_000_000,
      settlementTrack: b.settlementTrack ?? 'PA_ESCROW',
      consignee: b.consignee ?? { name: `Receiving Manager, ${placeByCode(b.d)!.name}`, phone: '+919000009999', gstin: '33AAACR1234Q1Z0' },
      tenderMode: b.tenderMode,
      tempMinC: b.tempMinC,
      tempMaxC: b.tempMaxC,
      bodyType: b.bodyType,
      insuranceOpted: b.insuranceOpted,
      trucks: b.trucks,
    };
    const r = await S.db.system((sql) => createShipments(sql, actor(key), input));
    const tender = (await S.db.query<{ id: string }>(`SELECT id FROM freight.tenders WHERE shipment_id = $1`, [r.ids[0]]))[0]!;
    return { shipmentId: r.ids[0]!, tenderId: tender.id };
  };
  const award = async (tenderId: string, carrier: string, vIdx: number, dIdx: number, mode: 'A' | 'B' = 'A') => {
    // Contract-phase tenders open to spot first so any carrier can be used in the demo.
    await S.db.query(`UPDATE freight.tenders SET phase = 'SPOT' WHERE id = $1`, [tenderId]);
    const r = await S.db.system((sql) => awardTender(sql, actor(carrier), tenderId, { vehicleId: fleet[carrier]!.vehicles[vIdx]!.id, driverId: fleet[carrier]!.drivers[dIdx]!.id, executionMode: mode }));
    await settle();
    return r.tripId;
  };
  const step = async (tripId: string, carrier: string, event: string, extra: Record<string, unknown> = {}) => {
    await S.db.system((sql) => proxyMilestone(sql, actor(carrier, 'DISPATCHER'), tripId, { event, ...extra } as never));
  };
  const drive = async (tripId: string, fraction: number, hoursBack: number) => {
    await S.db.system(async (sql) => {
      const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
      const route = await S.adapters.maps.route({ lat: t.origin_lat, lon: t.origin_lon }, { lat: t.dest_lat, lon: t.dest_lon }, t.load.vehicleClass);
      const upto = Math.max(1, Math.floor(route.path.length * fraction));
      const pts = route.path.slice(0, upto).map((p, i) => ({ lat: p.lat + (Math.sin(i) * 0.004), lon: p.lon + (Math.cos(i) * 0.004), recordedAt: new Date(Date.now() - hoursBack * 3_600_000 * (1 - i / upto)).toISOString(), speedKmh: 42 + (i % 5) * 4 }));
      await ingestTelemetry(sql, t, t.vehicle_id, t.carrier_org_id, pts, 'SIM');
      await sql.query(`UPDATE exec.trips SET departed_at = now() - make_interval(hours => $2), arrived_pickup_at = now() - make_interval(hours => $2 + 2), started_at = now() - make_interval(hours => $2 + 4) WHERE id = $1`, [tripId, hoursBack]);
    });
  };
  const toTransit = async (tripId: string, carrier: string) => {
    await step(tripId, carrier, 'TRIP_STARTED');
    await step(tripId, carrier, 'ARRIVED_PICKUP');
    await step(tripId, carrier, 'SEAL_RECORDED', { seal: `SL${tripId.slice(0, 6).toUpperCase()}`, packages: 240 });
    await updatePartB(tripId, actor(carrier, 'DISPATCHER'));
    await step(tripId, carrier, 'GATE_OUT');
  };

  // Open loads on the board (contract window, spot, reverse auction, urgent, reefer, multi-truck).
  await book('sundaram', { o: 'TUP', d: 'MAA', cls: 'MCV_22FT', commodity: 'Cotton knitwear', cargoType: 'TEXTILES', pickupFrom: soon(5), pickupTo: soon(12) });
  await book('kaveri', { o: 'BLR', d: 'HYD', cls: 'REEFER_32FT', bodyType: 'REEFER', commodity: 'Frozen peas', cargoType: 'PERISHABLE', tempMinC: -18, tempMaxC: -15, pickupFrom: soon(6), pickupTo: soon(14), hsnCode: '0710' });
  await book('bharat', { o: 'MUM', d: 'DEL', cls: 'TAURUS_12W', bodyType: 'OPEN', commodity: 'TMT bars', cargoType: 'STEEL', tenderMode: 'BID', pickupFrom: soon(10), pickupTo: soon(30), cargoValueMinor: 1_150_000_000, hsnCode: '7214' });
  await book('kaveri', { o: 'BLR', d: 'MAA', cls: 'MCV_19FT', commodity: 'Packaged snacks', cargoType: 'FMCG', pickupFrom: soon(1), pickupTo: soon(4) });
  await book('bharat', { o: 'PNQ', d: 'AMD', cls: 'TRAILER_40FT', bodyType: 'FLATBED', commodity: 'Steel coils', cargoType: 'STEEL', pickupFrom: soon(18), pickupTo: soon(40), cargoValueMinor: 2_400_000_000 });
  await book('sundaram', { o: 'TUP', d: 'BLR', cls: 'MCV_22FT', commodity: 'Hosiery cartons', cargoType: 'TEXTILES', trucks: 2, pickupFrom: soon(20), pickupTo: soon(30) });
  await book('swift', { o: 'GGN', d: 'JAI', cls: 'LCV_17FT', commodity: 'Auto components', cargoType: 'AUTO_PARTS', pickupFrom: soon(8), pickupTo: soon(16) });
  await book('kaveri', { o: 'HYD', d: 'BLR', cls: 'MCV_22FT', commodity: 'Returnable crates (empty)', cargoType: 'GENERAL', pickupFrom: soon(26), pickupTo: soon(40), cargoValueMinor: 3_000_000 });

  // 1) Demo driver Murugan: cleared and ready to start (drive the full flow in the driver app).
  const a = await book('sundaram', { o: 'TUP', d: 'HYD', cls: 'HCV_24FT', commodity: 'Garments', cargoType: 'TEXTILES', pickupFrom: soon(0.5), pickupTo: soon(6) });
  await award(a.tenderId, 'namakkal', 2, 0);
  // 2) In transit with live telemetry (simulator keeps it moving).
  const b = await book('kaveri', { o: 'BLR', d: 'HYD', cls: 'MCV_19FT', commodity: 'Packaged foods', cargoType: 'FMCG', pickupFrom: soon(0.2), pickupTo: soon(5) });
  const tb = await award(b.tenderId, 'ganga', 0, 1);
  await toTransit(tb, 'ganga');
  await drive(tb, 0.45, 5);
  // 3) In transit on a long haul, with an unexplained halt being investigated.
  const c = await book('bharat', { o: 'MUM', d: 'NAG', cls: 'CONTAINER_32_MXL', commodity: 'Machinery parts', cargoType: 'MACHINERY', pickupFrom: soon(0.2), pickupTo: soon(5), cargoValueMinor: 480_000_000 });
  const tc = await award(c.tenderId, 'western', 2, 2);
  await toTransit(tc, 'western');
  await drive(tc, 0.62, 9);
  await S.db.system(async (sql) => {
    await sql.query(`UPDATE exec.vehicle_positions SET stationary_since = now() - interval '48 minutes' WHERE trip_id = $1`, [tc]);
    const { raiseException } = await import('../modules/exec.ts');
    await raiseException(sql, tc, { kind: 'DWELL_ANOMALY', severity: 'MEDIUM', title: 'Unplanned halt over 30 min — awaiting driver reason', dedupe: true });
  });
  // 4) At the consignee dock: POD link + PIN issued (try the zero-login page from the shipper's notification).
  const d = await book('kaveri', { o: 'BLR', d: 'MAA', cls: 'REEFER_32FT', bodyType: 'REEFER', commodity: 'Frozen vegetables', cargoType: 'PERISHABLE', tempMinC: -18, tempMaxC: -12, pickupFrom: soon(0.2), pickupTo: soon(5), hsnCode: '0710' });
  const td = await award(d.tenderId, 'namakkal', 7, 1);
  await toTransit(td, 'namakkal');
  await drive(td, 0.97, 7);
  await step(td, 'namakkal', 'ARRIVED_DELIVERY');
  // 5) Compliance hold: vehicle PUC expired (P3/P10 blocks dispatch).
  const e = await book('sundaram', { o: 'TUP', d: 'DEL', cls: 'CONTAINER_32_MXL', commodity: 'Garments', cargoType: 'TEXTILES', pickupFrom: soon(3), pickupTo: soon(20) });
  await S.db.query(`UPDATE freight.tenders SET phase = 'SPOT' WHERE id = $1`, [e.tenderId]);
  await S.db.system((sql) => sql.query(`UPDATE trust.credentials SET valid_to = current_date + 200 WHERE subject_id = $1 AND type = 'VEHICLE_PUC'`, [fleet.ganga!.vehicles[3]!.id]));
  const te = await award(e.tenderId, 'ganga', 3, 3);
  await S.db.system((sql) => sql.query(`UPDATE trust.credentials SET valid_to = current_date - 3 WHERE subject_id = $1 AND type = 'VEHICLE_PUC'`, [fleet.ganga!.vehicles[3]!.id]));
  await runClearance(te);
  // 6) Red Legal Hold: at pickup, e-way bill Part-B not yet bound to the vehicle.
  const f = await book('bharat', { o: 'PNQ', d: 'BLR', cls: 'TAURUS_12W', bodyType: 'OPEN', commodity: 'Steel sheets', cargoType: 'STEEL', pickupFrom: soon(0.2), pickupTo: soon(5), cargoValueMinor: 900_000_000, hsnCode: '7208' });
  const tf = await award(f.tenderId, 'namakkal', 6, 4, 'B');
  await step(tf, 'namakkal', 'TRIP_STARTED');
  await step(tf, 'namakkal', 'ARRIVED_PICKUP');
  // 7) Delivered with E5 → 3-way audit → escrow settlement → payout (background jobs finish it).
  const g = await book('sundaram', { o: 'TUP', d: 'BLR', cls: 'MCV_22FT', commodity: 'Hosiery cartons', cargoType: 'TEXTILES', pickupFrom: soon(0.2), pickupTo: soon(5) });
  const tg = await award(g.tenderId, 'namakkal', 0, 3);
  await toTransit(tg, 'namakkal');
  await drive(tg, 1, 6);
  await step(tg, 'namakkal', 'ARRIVED_DELIVERY');
  await consigneeConfirm(tg, { outcome: 'FULL', receiverName: 'R. Gopal' });
  // 8) Delivered with shortage → shipper dispute → payout held.
  const h = await book('kaveri', { o: 'BLR', d: 'CJB', cls: 'MCV_19FT', commodity: 'Rice bags (25 kg)', cargoType: 'AGRI', pickupFrom: soon(0.2), pickupTo: soon(5), packages: 280 });
  const th = await award(h.tenderId, 'arun', 1, 1);
  await toTransit(th, 'arun');
  await drive(th, 1, 5);
  await step(th, 'arun', 'ARRIVED_DELIVERY');
  await consigneeConfirm(th, { outcome: 'SHORTAGE', deliveredPackages: 274, shortPackages: 6, remarks: '6 bags short against LR', receiverName: 'S. Velu' });
  await settle();
  await S.db.system((sql) => openDispute(sql, actor('kaveri'), th, { type: 'SHORTAGE', claimedMinor: 960_000, description: 'Consignee recorded 6 rice bags short (25 kg each) against the LR. Seal intact per photo — requesting shortage deduction.' }));
  // 9) Off-escrow trip delivered, awaiting the shipper's UTR.
  const i = await book('bharat', { o: 'MUM', d: 'NAG', cls: 'TAURUS_12W', bodyType: 'OPEN', commodity: 'Structural steel', cargoType: 'STEEL', pickupFrom: soon(0.2), pickupTo: soon(5), settlementTrack: 'OFF_ESCROW_UTR', cargoValueMinor: 700_000_000 });
  const ti = await award(i.tenderId, 'ganga', 4, 4);
  await toTransit(ti, 'ganga');
  await drive(ti, 1, 11);
  await step(ti, 'ganga', 'ARRIVED_DELIVERY');
  await consigneeConfirm(ti, { outcome: 'FULL', receiverName: 'P. Wankhede' });
  // 10) Breakdown mid-route → abort & rescue order (Phase-1 recovery).
  const j = await book('sundaram', { o: 'TUP', d: 'MUM', cls: 'CONTAINER_32_MXL', commodity: 'Export garments', cargoType: 'TEXTILES', pickupFrom: soon(0.2), pickupTo: soon(5) });
  const tj = await award(j.tenderId, 'namakkal', 4, 5);
  await toTransit(tj, 'namakkal');
  await drive(tj, 0.35, 8);
  await step(tj, 'namakkal', 'HALT_REASON', { reason: 'MECHANICAL_BREAKDOWN', note: 'Gearbox failure near Belagavi' });
  const { abortAndRescue } = await import('../modules/freight.ts');
  await S.db.system((sql) => abortAndRescue(sql, actor('namakkal', 'DISPATCHER'), tj, 'Gearbox failure; vehicle towed to workshop'));
  await settle();

  // ---------------------------------------------------------------- driver super-app, marketplace, community, support
  await S.db.system(async (sql) => {
    const mur = fleet.namakkal!.drivers[0]!;
    const nmk = orgs.namakkal!.id;
    for (let k = 0; k < 18; k++) {
      await sql.query(`INSERT INTO care.earnings (org_id, driver_id, kind, amount_minor, note, at) VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6))`, [nmk, mur.id, k % 3 === 0 ? 'BATA' : 'TRIP_PAY', k % 3 === 0 ? 60000 : 180000 + (k % 4) * 25000, k % 3 === 0 ? 'Daily bata' : 'Trip pay', k * 2]);
    }
    for (const [cat, amt, note, dAgo] of [['FOOD', 18000, 'Dinner at Sher-e-Punjab', 1], ['TOLL', 64500, 'Krishnagiri toll (cash lane)', 1], ['PARKING', 25000, 'SafeHalt Hosur night', 2], ['REPAIR', 120000, 'Air-brake hose replaced', 6]] as const) {
      await sql.query(`INSERT INTO care.expenses (org_id, driver_id, category, amount_minor, note, spent_at) VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6))`, [nmk, mur.id, cat, amt, note, dAgo]);
    }
    for (const [title, cls, place, min, max] of [['Senior driver — 24 ft HCV (South India runs)', 'HCV_24FT', 'NMK', 2_800_000, 3_400_000], ['Reefer driver with FSSAI handling experience', 'REEFER_32FT', 'BLR', 3_000_000, 3_600_000]] as const) {
      await sql.query(`INSERT INTO care.jobs (org_id, title, vehicle_class, place_code, salary_min_minor, salary_max_minor, description, requirements) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [title.startsWith('Senior') ? nmk : orgs.western!.id, title, cls, place, min, max, 'Monthly salary + bata + PF/ESI. Accommodation at hub.', ['Valid transport DL', '5+ years experience', 'Smartphone']]);
    }
    for (const [kind, place, dLat, dLon, note, h] of [['POLICE_CHECK', 'KGI', 0.08, 0.02, 'Document check near toll plaza', 2], ['TRAFFIC', 'HSR', 0.02, 0.05, 'Slow-moving at Attibele border', 1], ['GOOD_PARKING', 'SXV', 0.04, 0.03, 'Safe lit parking behind Annapoorna mess', 400], ['ROAD_CLOSURE', 'KNL', 0.1, -0.05, 'One lane closed for bridge repair', 20], ['NO_ENTRY', 'BLR', 0.03, 0.02, 'Heavy vehicle no-entry 8–11 AM, 5–9 PM', 10]] as const) {
      const p = placeByCode(place)!;
      await sql.query(`INSERT INTO exec.road_reports (org_id, reporter_user_id, kind, lat, lon, note, upvotes, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8))`, [nmk, users['senthil@namakkalroadways.in'], kind, p.lat + dLat, p.lon + dLon, note, 3 + note.length % 9, h]);
    }
    await sql.query(`INSERT INTO trust.consents (org_id, subject_id, purpose, granted, notice_version, method, locale) VALUES ($1, $2, 'TRIP_GPS', true, 'dpdp-v1', 'APP_AUDIO', 'ta'), ($1, $2, 'DL_VERIFICATION', true, 'dpdp-v1', 'APP_AUDIO', 'ta'), ($1, $2, 'ORDER_DOCS', true, 'dpdp-v1', 'APP_AUDIO', 'ta')`, [nmk, mur.id]);
    const ref1 = await vaultPut(sql, mur.id, 'PHONE', '+919000008888');
    await sql.query(`INSERT INTO care.family_links (org_id, driver_id, name, relation, phone_masked, phone_vault_id, token_hash) VALUES ($1, $2, 'Lakshmi Murugan', 'Spouse', $3, $4, encode(sha256('demo-family-link'::bytea), 'hex'))`, [nmk, mur.id, ref1.masked, ref1.id]);
    await sql.query(`INSERT INTO market.rti_movements (org_id, item, place_code, kind, qty, counterparty) VALUES ($1, 'CRATE', 'BLR', 'RECEIVE', 1200, 'CircleBack Pallet Pool'), ($1, 'CRATE', 'BLR', 'ISSUE', 650, 'Chennai DC'), ($1, 'CRATE', 'MAA', 'RETURN', 410, 'Chennai DC'), ($1, 'CRATE', 'MAA', 'LOSS', 12, 'Chennai DC'), ($1, 'PALLET', 'BLR', 'RECEIVE', 300, 'CircleBack Pallet Pool')`, [orgs.kaveri!.id]);
    await sql.query(`INSERT INTO support.tickets (ref, org_id, user_id, category, priority, subject, sla_due_at, created_at) VALUES ($1, $2, $3, 'PAYMENT', 'HIGH', 'Payout pending although trip delivered', now() + interval '5 hours', now() - interval '3 hours')`, [ref('TKT'), orgs.arun!.id, orgs.arun!.userId]);
    await sql.query(`INSERT INTO support.messages (ticket_id, org_id, author_user_id, author_side, body) SELECT id, org_id, user_id, 'CUSTOMER', 'My BLR→CJB trip shows delivered but money not received. Please check.' FROM support.tickets WHERE org_id = $1`, [orgs.arun!.id]);
  });

  // Marketplace orders: driver food on fleet account (completed with code handshake) and a parking booking.
  {
    const mur = fleet.namakkal!.drivers[0]!;
    const muruganUser = (await S.db.query<{ user_id: string }>(`SELECT user_id FROM fleet.drivers WHERE id = $1`, [mur.id]))[0]!.user_id;
    const driverActor = mkActor(orgs.namakkal!, 'DRIVER', muruganUser, mur.id);
    const dhaba = (await S.db.query<{ id: string }>(`SELECT id FROM market.service_points WHERE name = 'Sher-e-Punjab Dhaba'`))[0]!;
    const thali = await S.db.query<{ id: string }>(`SELECT id FROM market.offerings WHERE service_point_id = $1 ORDER BY sort LIMIT 2`, [dhaba.id]);
    const order = await S.db.system((sql) => placeOrder(sql, driverActor, { servicePointId: dhaba.id, lines: [{ offeringId: thali[0]!.id, qty: 1 }, { offeringId: thali[1]!.id, qty: 1 }], notes: 'Less spicy please', paymentMethod: 'FLEET_ACCOUNT' }));
    const partner = mkActor(orgs.dhaba!, 'OWNER', orgs.dhaba!.userId);
    for (const st of ['ACCEPTED', 'PREPARING', 'DISPATCHED']) await S.db.system((sql) => transitionOrder(sql, partner, order.id, st));
    await S.db.system((sql) => transitionOrder(sql, partner, order.id, 'COMPLETED', order.verificationCode));
    const park = (await S.db.query<{ id: string }>(`SELECT id FROM market.service_points WHERE name = 'SafeHalt Hosur Truck Park'`))[0]!;
    const night = (await S.db.query<{ id: string }>(`SELECT id FROM market.offerings WHERE service_point_id = $1 ORDER BY sort LIMIT 1`, [park.id]))[0]!;
    await S.db.system((sql) => placeOrder(sql, driverActor, { servicePointId: park.id, lines: [{ offeringId: night.id, qty: 1 }], scheduledFor: soon(10), slotEnd: soon(20), paymentMethod: 'FLEET_ACCOUNT' }));
  }

  // Duplicate-booking risk signal (same lane, weight and window) + weighbridge discrepancy on the Red-Legal-Hold trip.
  await book('bharat', { o: 'PNQ', d: 'AMD', cls: 'TRAILER_40FT', bodyType: 'FLATBED', commodity: 'Steel coils', cargoType: 'STEEL', pickupFrom: soon(18.5), pickupTo: soon(40), cargoValueMinor: 2_400_000_000, weightKg: Math.round(vehicleClass('TRAILER_40FT').capacityKg * 0.8) });
  await S.db.system(async (sql) => {
    const wb = await sql.one<{ id: string; org_id: string }>(`SELECT id, org_id FROM market.service_points WHERE name = 'TruLoad Chakan 100T Weighbridge'`);
    const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tf]);
    await sql.query(`INSERT INTO market.weighments (trip_id, service_point_id, partner_org_id, carrier_org_id, vehicle_reg, tare_kg, gross_kg, declared_kg, gvw_kg, slip_no, operator_name, evidence_hash) VALUES ($1, $2, $3, $4, $5, 11800, 33100, $6, 35000, 'WB-DEMO-0001', 'Prakash J', encode(sha256('WB-DEMO-0001'::bytea), 'hex'))`, [tf, wb.id, wb.org_id, t.carrier_org_id, t.load.registrationNo, t.load.weightKg]);
  });

  await settle();
  await recomputeTrustScores();
  await runReconciliation('SCHEDULED');
  await settle();
  const trips = (await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM exec.trips`))[0]!.n;
  S.log?.info({ ms: Date.now() - t0, history: histCount }, 'seed complete');
  return { seeded: true, orgs: ORGS.length, trips };

  async function consigneeConfirm(tripId: string, outcome: Parameters<typeof confirmPod>[2]) {
    await S.db.system(async (sql) => {
      const row = await sql.one(`SELECT * FROM exec.share_tokens WHERE trip_id = $1 AND kind = 'POD' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [tripId]);
      await confirmPod(sql, row as never, outcome);
    });
    await settle();
  }
}

// ---------------------------------------------------------------- historic trips (back-filled, already settled)
async function insertHistoricTrip(sql: Sql, p: { shipper: { id: string; type: OrgType; name: string }; carrier: { id: string; type: OrgType; name: string }; oc: string; dc: string; clsCode: string; commodity: string; cargoType: string; daysAgo: number; seq: number; vehicles: Array<{ id: string; reg: string; cls: string }>; drivers: Array<{ id: string; name: string }> }) {
  const o = placeByCode(p.oc)!;
  const d = placeByCode(p.dc)!;
  const cls = vehicleClass(p.clsCode);
  const km = roadKm(o, d);
  const transit = transitMinutes(km, cls);
  const pickup = new Date(Date.now() - p.daysAgo * 86400_000 - ((p.seq * 37) % 10) * 3_600_000);
  const noise = 0.9 + ((p.seq * 7919) % 200) / 1000;
  const taperF = km < 300 ? 1.15 : km < 800 ? 1 : 0.92;
  const payout = Math.round((cls.ratePerKmMinor * taperF * km * noise + cls.tollPerKmMinor * km) / 5000) * 5000;
  const price = Math.round((payout * 1.075) / 1000) * 1000;
  const late = p.seq % 9 === 0;
  const delivered = new Date(pickup.getTime() + (transit + (late ? 240 : -30)) * 60_000);
  const deliverBy = new Date(pickup.getTime() + (transit + 120) * 60_000);
  const weight = Math.round(cls.capacityKg * (0.7 + ((p.seq * 13) % 25) / 100));
  const vehicle = p.vehicles.find((v) => v.cls === p.clsCode) ?? p.vehicles[p.seq % p.vehicles.length]!;
  const driver = p.drivers[p.seq % p.drivers.length]!;
  const carbon = estimateEmissions(km, cls, weight, p.seq % 4 === 0);
  const originJ = { code: o.code, name: o.name, lat: o.lat, lon: o.lon, state: o.state, region: o.region };
  const destJ = { code: d.code, name: d.name, lat: d.lat, lon: d.lon, state: d.state, region: d.region };
  const ship = await sql.one<{ id: string }>(
    `INSERT INTO freight.shipments (ref, org_id, status, origin, destination, origin_code, dest_code, origin_region, dest_region, origin_lat, origin_lon, dest_lat, dest_lon, pickup_from, pickup_to, deliver_by, vehicle_class, body_type, weight_kg, packages, cargo_type, commodity, cargo_value_minor, distance_km, transit_min, settlement_track, consignee, price_minor, tax_minor, total_minor, carbon, created_at)
     VALUES ($1, $2, 'COMPLETED', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 200, $19, $20, $21, $22, $23, 'PA_ESCROW', '{"name":"Receiving dock"}', $24, $25, $26, $27, $28) RETURNING id`,
    [ref('SHP'), p.shipper.id, JSON.stringify(originJ), JSON.stringify(destJ), o.code, d.code, o.region, d.region, o.lat, o.lon, d.lat, d.lon, pickup.toISOString(), new Date(pickup.getTime() + 4 * 3_600_000).toISOString(), deliverBy.toISOString(), cls.code, cls.bodies[0], weight, p.cargoType, p.commodity, 150_000_000, km, transit, price, Math.round(price * 0.18), Math.round(price * 1.18), JSON.stringify(carbon), new Date(pickup.getTime() - 20 * 3_600_000).toISOString()],
  );
  const load = { origin: originJ, destination: destJ, vehicleClass: cls.code, vehicleLabel: cls.label, bodyType: cls.bodies[0], weightKg: weight, packages: 200, cargoType: p.cargoType, commodity: p.commodity, distanceKm: km, transitMin: transit, ewbRequired: true, registrationNo: vehicle.reg };
  const tender = await sql.one<{ id: string }>(
    `INSERT INTO freight.tenders (ref, shipment_id, shipper_org_id, status, load, origin_code, dest_code, origin_region, dest_region, origin_lat, origin_lon, dest_lat, dest_lon, pickup_from, pickup_to, vehicle_class, settlement_track, expires_at, awarded_carrier_org_id, awarded_at, created_at)
     VALUES ($1, $2, $3, 'AWARDED', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'PA_ESCROW', $14, $16, $17, $18) RETURNING id`,
    [ref('TND'), ship.id, p.shipper.id, JSON.stringify(load), o.code, d.code, o.region, d.region, o.lat, o.lon, d.lat, d.lon, pickup.toISOString(), new Date(pickup.getTime() + 4 * 3_600_000).toISOString(), cls.code, p.carrier.id, new Date(pickup.getTime() - (18 - (p.seq % 12)) * 3_600_000).toISOString(), new Date(pickup.getTime() - 20 * 3_600_000).toISOString()],
  );
  const sla = { pickupOnTime: p.seq % 11 !== 0, pickupDelayMin: p.seq % 11 === 0 ? 75 : 0, deliveryOnTime: !late, deliveryDelayMin: late ? 120 : 0, exemptMin: 0 };
  const trip = await sql.one<{ id: string }>(
    `INSERT INTO exec.trips (ref, shipment_id, tender_id, shipper_org_id, carrier_org_id, vehicle_id, driver_id, state, load, origin_lat, origin_lon, dest_lat, dest_lon, distance_km, planned_pickup_at, planned_delivery_at, eta_at, started_at, arrived_pickup_at, departed_at, arrived_delivery_at, delivered_at, pod_grade, pod_method, delivery_outcome, clearance_status, ewb_status, progress_pct, sla, carbon, settled_at, created_at, last_lat, last_lon)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'SETTLED', $8, $9, $10, $11, $12, $13, $14, $15, $16, $14, $14, $14, $16, $16, 'E5', 'CONSIGNEE_PIN', '{"outcome":"FULL"}', 'CLEARED_E3', 'ACTIVE', 100, $17, $18, $16, $19, $11, $12) RETURNING id`,
    [ref('TRP'), ship.id, tender.id, p.shipper.id, p.carrier.id, vehicle.id, driver.id, JSON.stringify(load), o.lat, o.lon, d.lat, d.lon, km, pickup.toISOString(), deliverBy.toISOString(), delivered.toISOString(), JSON.stringify(sla), JSON.stringify(carbon), new Date(pickup.getTime() - 20 * 3_600_000).toISOString()],
  );
  await sql.query(`UPDATE freight.tenders SET trip_id = $2 WHERE id = $1`, [tender.id, trip.id]);
  for (const [org, role] of [[p.shipper.id, 'SHIPPER'], [p.carrier.id, 'CARRIER'], [S.platformOrgId, 'PLATFORM']] as const) await sql.query(`INSERT INTO exec.trip_participants (trip_id, org_id, role) VALUES ($1, $2, $3)`, [trip.id, org, role]);
  await sql.query(`INSERT INTO exec.capacity_leases (trip_id, carrier_org_id, resource_type, resource_id, during, status, released_at) VALUES ($1, $2, 'VEHICLE', $3, tstzrange($4, $5, '[)'), 'RELEASED', $5), ($1, $2, 'DRIVER', $6, tstzrange($4, $5, '[)'), 'RELEASED', $5)`, [trip.id, p.carrier.id, vehicle.id, pickup.toISOString(), delivered.toISOString(), driver.id]);
  await sql.query(`INSERT INTO exec.trip_events (trip_id, at, kind, to_state, title) VALUES ($1, $2, 'STATE_CHANGE', 'IN_TRANSIT', 'In transit'), ($1, $3, 'STATE_CHANGE', 'DELIVERED_CLEAN', 'Delivered'), ($1, $3, 'STATE_CHANGE', 'SETTLED', 'Settled')`, [trip.id, pickup.toISOString(), delivered.toISOString()]);
  const carrierSettings = (await sql.one<{ settings: { gstRegime?: string } }>(`SELECT settings FROM core.orgs WHERE id = $1`, [p.carrier.id])).settings;
  const sg = computeGst(price, 'GTA_FCM_18', o.state !== d.state);
  const cg = computeGst(payout, (carrierSettings.gstRegime ?? 'GTA_RCM_5') as never, o.state !== d.state);
  const envS = await sql.one<{ id: string }>(`INSERT INTO freight.envelopes (trip_id, shipment_id, leg, payer_org_id, payee_org_id, amount_minor, gst_regime, gst_minor, status, created_at) VALUES ($1, $2, 'SHIPPER_PLATFORM', $3, $4, $5, 'GTA_FCM_18', $6, 'CLOSED', $7) RETURNING id`, [trip.id, ship.id, p.shipper.id, S.platformOrgId, price, sg.chargedMinor, pickup.toISOString()]);
  const envC = await sql.one<{ id: string }>(`INSERT INTO freight.envelopes (trip_id, shipment_id, leg, payer_org_id, payee_org_id, amount_minor, gst_regime, gst_minor, status, created_at) VALUES ($1, $2, 'PLATFORM_CARRIER', $3, $4, $5, $6, $7, 'CLOSED', $8) RETURNING id`, [trip.id, ship.id, S.platformOrgId, p.carrier.id, payout, carrierSettings.gstRegime ?? 'GTA_RCM_5', cg.chargedMinor, pickup.toISOString()]);
  await sql.query(`INSERT INTO freight.trip_margins (trip_id, shipper_price_minor, carrier_payout_minor, platform_fee_minor, cogs_minor, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [trip.id, price, payout, price - payout, 600 + Math.ceil(price * 1.18 * 0.0025), pickup.toISOString()]);
  const fy = '26-27';
  await sql.query(
    `INSERT INTO ledger.invoices (number, kind, issuer_org_id, recipient_org_id, trip_id, shipment_id, envelope_id, taxable_minor, gst_regime, gst_rate_bps, igst_minor, cgst_minor, sgst_minor, total_minor, status, issued_at, paid_at, tax_snapshot_code)
     VALUES ($1, 'FREIGHT', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PAID', $14, $14, 'IN-GST56-IT2025-v1'), ($15, 'CARRIER_BILL', $3, $2, $4, $5, $16, $17, $18, $19, $20, $21, $22, $23, 'PAID', $14, $14, 'IN-GST56-IT2025-v1')`,
    [`FM/F/${fy}/H${String(p.seq).padStart(5, '0')}`, S.platformOrgId, p.shipper.id, trip.id, ship.id, envS.id, price, sg.mode, sg.rateBps, sg.igstMinor, sg.cgstMinor, sg.sgstMinor, price + sg.chargedMinor, delivered.toISOString(),
      `FM/CB/${fy}/H${String(p.seq).padStart(5, '0')}`, envC.id, payout, cg.mode, cg.rateBps, cg.igstMinor, cg.cgstMinor, cg.sgstMinor, payout + cg.chargedMinor],
  );
  // Invoice issuer for the carrier bill is the carrier (self-billed); fix direction.
  await sql.query(`UPDATE ledger.invoices SET issuer_org_id = $2, recipient_org_id = $3 WHERE number = $1`, [`FM/CB/${fy}/H${String(p.seq).padStart(5, '0')}`, p.carrier.id, S.platformOrgId]);
  if (p.seq % 3 === 0) {
    await sql.query(`INSERT INTO trust.ratings (context_type, context_id, rater_org_id, ratee_type, ratee_id, ratee_org_id, stars, tags) VALUES ('TRIP', $1, $2, 'ORG', $3, $3, $4, $5)`, [trip.id, p.shipper.id, p.carrier.id, late ? 3 : 4 + (p.seq % 2), late ? ['late'] : ['on_time', 'careful_handling']]);
  }
  await sql.query(`UPDATE core.orgs o SET rating_avg = r.a, rating_count = r.n FROM (SELECT avg(stars)::numeric(3,2) AS a, count(*)::int AS n FROM trust.ratings WHERE ratee_type = 'ORG' AND ratee_id = $1) r WHERE o.id = $1`, [p.carrier.id]);
}
