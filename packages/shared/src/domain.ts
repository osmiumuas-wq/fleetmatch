// Canonical domain vocabulary shared by every FleetMatch runtime.
// Constant objects + string-literal unions (no TS enums) keep this erasable for Node type stripping.

export const ORG_TYPES = ['SHIPPER', 'CARRIER', 'BROKER', 'PARTNER', 'PLATFORM'] as const;
export type OrgType = (typeof ORG_TYPES)[number];

export const ROLES = ['OWNER', 'ADMIN', 'DISPATCHER', 'FINANCE', 'OPERATOR', 'VIEWER', 'DRIVER', 'OPS', 'RISK', 'SUPPORT'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'org:manage',
  'shipment:create', 'shipment:view', 'shipment:cancel',
  'tender:view', 'tender:accept', 'tender:bid',
  'trip:view', 'trip:dispatch', 'trip:driver',
  'fleet:view', 'fleet:manage',
  'finance:view', 'finance:manage', 'finance:bank',
  'dispute:raise',
  'market:order', 'market:manage', 'market:fulfil',
  'care:self',
  'dev:manage',
  'analytics:view',
  'ops:tower', 'ops:disputes', 'ops:risk', 'ops:finance', 'ops:compliance', 'ops:support', 'ops:admin',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL_OPS: Permission[] = ['ops:tower', 'ops:disputes', 'ops:risk', 'ops:finance', 'ops:compliance', 'ops:support', 'ops:admin', 'analytics:view', 'trip:view', 'shipment:view', 'finance:view', 'fleet:view', 'tender:view'];

// Role-based access control matrix keyed by organisation type.
export const ROLE_PERMISSIONS: Record<OrgType, Partial<Record<Role, Permission[]>>> = {
  SHIPPER: {
    OWNER: ['org:manage', 'shipment:create', 'shipment:view', 'shipment:cancel', 'trip:view', 'finance:view', 'finance:manage', 'dispute:raise', 'dev:manage', 'analytics:view', 'market:order'],
    ADMIN: ['org:manage', 'shipment:create', 'shipment:view', 'shipment:cancel', 'trip:view', 'finance:view', 'finance:manage', 'dispute:raise', 'dev:manage', 'analytics:view', 'market:order'],
    DISPATCHER: ['shipment:create', 'shipment:view', 'shipment:cancel', 'trip:view', 'dispute:raise', 'analytics:view', 'market:order'],
    FINANCE: ['shipment:view', 'trip:view', 'finance:view', 'finance:manage', 'dispute:raise', 'analytics:view'],
    VIEWER: ['shipment:view', 'trip:view', 'analytics:view'],
  },
  CARRIER: {
    OWNER: ['org:manage', 'tender:view', 'tender:accept', 'tender:bid', 'trip:view', 'trip:dispatch', 'fleet:view', 'fleet:manage', 'finance:view', 'finance:manage', 'finance:bank', 'dispute:raise', 'dev:manage', 'analytics:view', 'market:order'],
    ADMIN: ['org:manage', 'tender:view', 'tender:accept', 'tender:bid', 'trip:view', 'trip:dispatch', 'fleet:view', 'fleet:manage', 'finance:view', 'finance:manage', 'dispute:raise', 'dev:manage', 'analytics:view', 'market:order'],
    DISPATCHER: ['tender:view', 'tender:accept', 'tender:bid', 'trip:view', 'trip:dispatch', 'fleet:view', 'dispute:raise', 'market:order'],
    FINANCE: ['trip:view', 'finance:view', 'finance:manage', 'dispute:raise', 'analytics:view'],
    VIEWER: ['tender:view', 'trip:view', 'fleet:view'],
    DRIVER: ['trip:driver', 'care:self', 'market:order'],
  },
  BROKER: {
    OWNER: ['org:manage', 'shipment:create', 'shipment:view', 'shipment:cancel', 'tender:view', 'tender:accept', 'tender:bid', 'trip:view', 'trip:dispatch', 'fleet:view', 'finance:view', 'finance:manage', 'finance:bank', 'dispute:raise', 'dev:manage', 'analytics:view'],
    ADMIN: ['org:manage', 'shipment:create', 'shipment:view', 'shipment:cancel', 'tender:view', 'tender:accept', 'tender:bid', 'trip:view', 'trip:dispatch', 'fleet:view', 'finance:view', 'finance:manage', 'dispute:raise', 'dev:manage', 'analytics:view'],
    DISPATCHER: ['shipment:create', 'shipment:view', 'tender:view', 'tender:accept', 'tender:bid', 'trip:view', 'trip:dispatch', 'dispute:raise'],
    FINANCE: ['shipment:view', 'trip:view', 'finance:view', 'finance:manage', 'dispute:raise'],
    VIEWER: ['shipment:view', 'tender:view', 'trip:view'],
  },
  PARTNER: {
    OWNER: ['org:manage', 'market:manage', 'market:fulfil', 'finance:view', 'finance:bank', 'dev:manage', 'analytics:view'],
    ADMIN: ['org:manage', 'market:manage', 'market:fulfil', 'finance:view', 'dev:manage', 'analytics:view'],
    OPERATOR: ['market:fulfil'],
    FINANCE: ['finance:view'],
    VIEWER: ['market:fulfil'],
  },
  PLATFORM: {
    ADMIN: ALL_OPS,
    OPS: ['ops:tower', 'ops:disputes', 'ops:compliance', 'ops:support', 'trip:view', 'shipment:view', 'fleet:view', 'tender:view', 'analytics:view'],
    RISK: ['ops:risk', 'ops:tower', 'ops:compliance', 'trip:view', 'shipment:view', 'fleet:view', 'analytics:view'],
    FINANCE: ['ops:finance', 'ops:disputes', 'finance:view', 'trip:view', 'analytics:view'],
    SUPPORT: ['ops:support', 'ops:tower', 'trip:view', 'shipment:view'],
    VIEWER: ['ops:tower', 'trip:view', 'analytics:view'],
  },
};

export function permissionsFor(orgType: OrgType, role: Role): Permission[] {
  return ROLE_PERMISSIONS[orgType]?.[role] ?? [];
}

// ---------------------------------------------------------------- Shipments & tenders

export const SHIPMENT_STATUSES = ['DRAFT', 'TENDERING', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

export const TENDER_STATUSES = ['OPEN', 'AWARDED', 'EXPIRED', 'CANCELLED'] as const;
export type TenderStatus = (typeof TENDER_STATUSES)[number];

export type TenderMode = 'FIXED' | 'BID';
export type TenderPhase = 'CONTRACT' | 'SPOT';
export type SettlementTrack = 'PA_ESCROW' | 'OFF_ESCROW_UTR';
export type ExecutionMode = 'A' | 'B'; // A = driver app, B = proxy dispatcher / SMS / webhook

export const CARGO_TYPES = ['GENERAL', 'FMCG', 'TEXTILES', 'ELECTRONICS', 'AUTO_PARTS', 'STEEL', 'CEMENT', 'AGRI', 'PHARMA', 'CHEMICALS', 'FURNITURE', 'MACHINERY', 'PERISHABLE', 'E_COMMERCE', 'HAZARDOUS'] as const;
export type CargoType = (typeof CARGO_TYPES)[number];

// ---------------------------------------------------------------- Trip finite-state machine

export const TRIP_STATES = [
  'AWARDED_PENDING_COMPLIANCE',
  'COMPLIANCE_HOLD',
  'DISPATCH_CLEARED',
  'EN_ROUTE_PICKUP',
  'AT_PICKUP_LOADING',
  'IN_TRANSIT',
  'UNLOADING_DOCK',
  'DELIVERED_CLEAN',
  'DELIVERED_EXCEPTION',
  'AUDITED_3WAY',
  'DISPUTED_HOLD',
  'SETTLED',
  'CANCELLED',
  'CANCELLED_ABORTED',
] as const;
export type TripState = (typeof TRIP_STATES)[number];

export const TRIP_TRANSITIONS: Record<TripState, TripState[]> = {
  AWARDED_PENDING_COMPLIANCE: ['DISPATCH_CLEARED', 'COMPLIANCE_HOLD', 'CANCELLED'],
  COMPLIANCE_HOLD: ['DISPATCH_CLEARED', 'CANCELLED'],
  DISPATCH_CLEARED: ['EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'COMPLIANCE_HOLD', 'CANCELLED'],
  EN_ROUTE_PICKUP: ['AT_PICKUP_LOADING', 'COMPLIANCE_HOLD', 'CANCELLED'],
  AT_PICKUP_LOADING: ['IN_TRANSIT', 'COMPLIANCE_HOLD', 'CANCELLED'],
  IN_TRANSIT: ['UNLOADING_DOCK', 'CANCELLED_ABORTED'],
  UNLOADING_DOCK: ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION'],
  DELIVERED_CLEAN: ['AUDITED_3WAY', 'DISPUTED_HOLD'],
  DELIVERED_EXCEPTION: ['AUDITED_3WAY', 'DISPUTED_HOLD'],
  AUDITED_3WAY: ['SETTLED', 'DISPUTED_HOLD'],
  DISPUTED_HOLD: ['AUDITED_3WAY'],
  SETTLED: [],
  CANCELLED: [],
  CANCELLED_ABORTED: ['AUDITED_3WAY'],
};

export const ACTIVE_TRIP_STATES: TripState[] = ['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'UNLOADING_DOCK'];
export const MOVING_TRIP_STATES: TripState[] = ['EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'UNLOADING_DOCK'];
export const DELIVERED_TRIP_STATES: TripState[] = ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'DISPUTED_HOLD', 'SETTLED'];

export function canTransition(from: TripState, to: TripState): boolean {
  return TRIP_TRANSITIONS[from]?.includes(to) ?? false;
}

export const TRIP_STATE_LABEL: Record<TripState, string> = {
  AWARDED_PENDING_COMPLIANCE: 'Awarded · compliance check',
  COMPLIANCE_HOLD: 'Compliance hold',
  DISPATCH_CLEARED: 'Cleared for dispatch',
  EN_ROUTE_PICKUP: 'Heading to pickup',
  AT_PICKUP_LOADING: 'Loading at pickup',
  IN_TRANSIT: 'In transit',
  UNLOADING_DOCK: 'Unloading',
  DELIVERED_CLEAN: 'Delivered',
  DELIVERED_EXCEPTION: 'Delivered with exception',
  AUDITED_3WAY: 'Audited',
  DISPUTED_HOLD: 'Disputed',
  SETTLED: 'Settled',
  CANCELLED: 'Cancelled',
  CANCELLED_ABORTED: 'Aborted · rescue',
};

// ---------------------------------------------------------------- Evidence (P5) & compliance (P3)

// E0 manual → E1 quarantined → E2 provisional override → E3 platform verified → E4 hardware → E5 tripartite.
export const EVIDENCE_GRADES = ['E0', 'E1', 'E2', 'E3', 'E4', 'E5'] as const;
export type EvidenceGrade = (typeof EVIDENCE_GRADES)[number];

export const EVIDENCE_EVENTS = [
  'TRIP_STARTED', 'ARRIVED_PICKUP', 'LOAD_PHOTO', 'SEAL_RECORDED', 'LOADING_COMPLETE', 'GATE_OUT',
  'HALT_REASON', 'SOS', 'NOTE', 'ARRIVED_DELIVERY', 'UNLOAD_PHOTO', 'POD_OFFLINE_CODE', 'POD_PAPER_LR',
  'WEIGHMENT', 'EXPENSE_RECEIPT',
] as const;
export type EvidenceEvent = (typeof EVIDENCE_EVENTS)[number];

export type ClearanceStatus = 'PENDING' | 'CLEARED_E3' | 'PROVISIONAL_E2' | 'E2_OVERDUE_HOLD' | 'BLOCKED';
export type EwbStatus = 'NOT_REQUIRED' | 'PART_A_STAGED' | 'ACTIVE' | 'FAILED' | 'EXPIRED';

// The 4-button visual halt justification card (F08). Police / No-entry / Weather exempt SLA penalties (P9).
export const HALT_REASONS = ['POLICE_DIVERSION', 'NO_ENTRY_HOLD', 'MECHANICAL_BREAKDOWN', 'WEATHER_QUEUE_DELAY', 'REST_BREAK', 'ACCIDENT', 'MEDICAL', 'OTHER'] as const;
export type HaltReason = (typeof HALT_REASONS)[number];
export const PENALTY_EXEMPT_REASONS: HaltReason[] = ['POLICE_DIVERSION', 'NO_ENTRY_HOLD', 'WEATHER_QUEUE_DELAY', 'REST_BREAK', 'MEDICAL'];

export const CREDENTIAL_TYPES = [
  'VEHICLE_RC', 'VEHICLE_INSURANCE', 'VEHICLE_FITNESS', 'VEHICLE_PERMIT', 'VEHICLE_PUC',
  'DRIVER_LICENSE', 'DRIVER_HAZMAT', 'DRIVER_MEDICAL', 'DRIVER_TRAINING',
  'ORG_PAN', 'ORG_GSTIN', 'ORG_PA_KYC', 'ORG_TDS_DECL',
  'PARTNER_FSSAI', 'PARTNER_TRADE_LICENSE', 'PARTNER_LEGAL_METROLOGY', 'PARTNER_IRDAI', 'PARTNER_SAFETY_AUDIT',
] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

export const VEHICLE_REQUIRED_CREDENTIALS: CredentialType[] = ['VEHICLE_RC', 'VEHICLE_INSURANCE', 'VEHICLE_FITNESS', 'VEHICLE_PERMIT', 'VEHICLE_PUC'];
export const DRIVER_REQUIRED_CREDENTIALS: CredentialType[] = ['DRIVER_LICENSE'];

// ---------------------------------------------------------------- Finance

export const LEDGER_TRACKS = ['PA_ESCROW', 'OFF_ESCROW_UTR', 'WORKING_CAPITAL_ADVANCE', 'MARKETPLACE'] as const;
export type LedgerTrack = (typeof LEDGER_TRACKS)[number];

export type GstRegime = 'GTA_RCM_5' | 'GTA_FCM_5' | 'GTA_FCM_18' | 'EXEMPT_NON_GTA';

export const DISPUTE_TYPES = ['RATE', 'DETENTION', 'DAMAGE', 'SHORTAGE', 'DELAY', 'CANCELLATION', 'SERVICE_QUALITY', 'BILLING', 'OTHER'] as const;
export type DisputeType = (typeof DISPUTE_TYPES)[number];

// ---------------------------------------------------------------- Service networks (Divisions 6–18)

export type FulfilmentMode = 'ORDER' | 'BOOKING' | 'DISPATCH';

export interface ServiceCategory {
  code: string;
  label: string;
  division: string;
  mode: FulfilmentMode;
  icon: string; // lucide icon name, used by the web app
  driverFacing: boolean;
  requiredCredential?: CredentialType;
}

export const SERVICE_CATEGORIES: ServiceCategory[] = [
  { code: 'FOOD', label: 'Meals & dhabas', division: 'Food Network', mode: 'ORDER', icon: 'UtensilsCrossed', driverFacing: true, requiredCredential: 'PARTNER_FSSAI' },
  { code: 'TIFFIN', label: 'Scheduled tiffin & fleet meals', division: 'Food Network', mode: 'ORDER', icon: 'Soup', driverFacing: true, requiredCredential: 'PARTNER_FSSAI' },
  { code: 'GROCERY', label: 'Groceries, water & essentials', division: 'Food Network', mode: 'ORDER', icon: 'ShoppingBasket', driverFacing: true },
  { code: 'PARKING', label: 'Truck parking', division: 'Parking & Rest Network', mode: 'BOOKING', icon: 'ParkingSquare', driverFacing: true },
  { code: 'REST_STAY', label: 'Dormitories & rest stops', division: 'Parking & Rest Network', mode: 'BOOKING', icon: 'BedDouble', driverFacing: true },
  { code: 'HYGIENE', label: 'Showers, washrooms & laundry', division: 'Parking & Rest Network', mode: 'BOOKING', icon: 'ShowerHead', driverFacing: true },
  { code: 'ROADSIDE', label: 'Mobile mechanic & breakdown', division: 'Roadside Network', mode: 'DISPATCH', icon: 'Wrench', driverFacing: true },
  { code: 'TYRE', label: 'Tyre repair & replacement', division: 'Roadside Network', mode: 'DISPATCH', icon: 'CircleDot', driverFacing: true },
  { code: 'TOWING', label: 'Towing & crane recovery', division: 'Roadside Network', mode: 'DISPATCH', icon: 'Truck', driverFacing: true },
  { code: 'BATTERY', label: 'Battery jump-start & replacement', division: 'Roadside Network', mode: 'DISPATCH', icon: 'BatteryCharging', driverFacing: true },
  { code: 'FUEL', label: 'Diesel stations & fuel advance', division: 'Fuel & Energy Network', mode: 'ORDER', icon: 'Fuel', driverFacing: true },
  { code: 'DEF', label: 'DEF / AdBlue', division: 'Fuel & Energy Network', mode: 'ORDER', icon: 'Droplets', driverFacing: true },
  { code: 'EV_CHARGING', label: 'EV truck charging', division: 'Fuel & Energy Network', mode: 'BOOKING', icon: 'PlugZap', driverFacing: true },
  { code: 'SPARES', label: 'Spare parts, tyres & tools', division: 'Commerce Network', mode: 'ORDER', icon: 'Cog', driverFacing: true },
  { code: 'HEALTHCARE', label: 'Clinics & health checks', division: 'DriverCare Network', mode: 'BOOKING', icon: 'Stethoscope', driverFacing: true },
  { code: 'TRAINING', label: 'Driver training & certification', division: 'DriverCare Network', mode: 'BOOKING', icon: 'GraduationCap', driverFacing: true },
  { code: 'WAREHOUSE', label: 'Warehousing & cross-dock', division: 'Warehouse Network', mode: 'BOOKING', icon: 'Warehouse', driverFacing: false },
  { code: 'COLD_STORAGE', label: 'Cold storage', division: 'Warehouse Network', mode: 'BOOKING', icon: 'Snowflake', driverFacing: false },
  { code: 'CONTAINER', label: 'Container rental & repositioning', division: 'Container & Equipment Network', mode: 'BOOKING', icon: 'Container', driverFacing: false },
  { code: 'TRAILER', label: 'Trailer rental & leasing', division: 'Container & Equipment Network', mode: 'BOOKING', icon: 'Caravan', driverFacing: false },
  { code: 'EQUIPMENT', label: 'Forklifts, cranes & MHE', division: 'Labour & Equipment Network', mode: 'BOOKING', icon: 'Forklift', driverFacing: false },
  { code: 'LABOUR', label: 'Loading & unloading crews', division: 'Labour & Equipment Network', mode: 'BOOKING', icon: 'Users', driverFacing: false },
  { code: 'WEIGHBRIDGE', label: 'Verified weighbridges', division: 'Cargo Protection Network', mode: 'BOOKING', icon: 'Scale', driverFacing: true, requiredCredential: 'PARTNER_LEGAL_METROLOGY' },
  { code: 'INSPECTION', label: 'Cargo inspection & surveyors', division: 'Cargo Protection Network', mode: 'BOOKING', icon: 'ClipboardCheck', driverFacing: false },
  { code: 'CARGO_INSURANCE', label: 'Cargo insurance', division: 'Cargo Protection Network', mode: 'ORDER', icon: 'ShieldCheck', driverFacing: false, requiredCredential: 'PARTNER_IRDAI' },
  { code: 'CUSTOMS', label: 'Customs brokers & port services', division: 'Trade & Compliance Network', mode: 'BOOKING', icon: 'Landmark', driverFacing: false },
  { code: 'DOCUMENTATION', label: 'Documentation & permits', division: 'Trade & Compliance Network', mode: 'ORDER', icon: 'FileText', driverFacing: false },
  { code: 'VEHICLE_SALES', label: 'New & used trucks', division: 'Vehicle Lifecycle Network', mode: 'BOOKING', icon: 'BadgeIndianRupee', driverFacing: false },
  { code: 'VEHICLE_FINANCE', label: 'Vehicle finance & insurance referrals', division: 'Financial Network', mode: 'BOOKING', icon: 'Banknote', driverFacing: false },
  { code: 'REVERSE', label: 'Returns, scrap & recycling', division: 'Reverse Logistics Network', mode: 'BOOKING', icon: 'Recycle', driverFacing: false },
  { code: 'PACKAGING', label: 'Pallets, crates & returnable packaging', division: 'Reverse Logistics Network', mode: 'ORDER', icon: 'Package', driverFacing: false },
];

const CAT = new Map(SERVICE_CATEGORIES.map((c) => [c.code, c]));
export function serviceCategory(code: string): ServiceCategory | undefined {
  return CAT.get(code);
}

export const ORDER_STATUS_FLOW: Record<FulfilmentMode, string[]> = {
  ORDER: ['PLACED', 'ACCEPTED', 'PREPARING', 'DISPATCHED', 'COMPLETED'],
  BOOKING: ['REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED'],
  DISPATCH: ['REQUESTED', 'ASSIGNED', 'EN_ROUTE', 'ON_SITE', 'COMPLETED'],
};
export const ORDER_TERMINAL = ['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_SHOW'];

// ---------------------------------------------------------------- Event catalogue (outbox / webhooks)

export const DOMAIN_EVENTS = [
  'shipment.created', 'shipment.cancelled', 'shipment.expired',
  'tender.opened', 'tender.awarded', 'tender.expired', 'tender.escalated',
  'trip.state_changed', 'trip.exception', 'trip.sos', 'trip.eta_updated', 'trip.handoff',
  'evidence.quarantined', 'pod.completed',
  'compliance.hold', 'compliance.cleared', 'credential.expiring',
  'invoice.issued', 'settlement.completed', 'payout.completed', 'advance.disbursed',
  'dispute.opened', 'dispute.resolved', 'claim.opened',
  'order.placed', 'order.status_changed',
  'risk.signal', 'recon.drift', 'ticket.created',
] as const;
export type DomainEvent = (typeof DOMAIN_EVENTS)[number];
