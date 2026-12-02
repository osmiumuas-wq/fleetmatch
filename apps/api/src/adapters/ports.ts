// External-provider ports (hexagonal architecture). Every third-party system sits behind one of
// these interfaces so providers can be swapped (e.g. Razorpay Route -> Hyperswitch) without touching domain code.

import type { LatLon } from '@fleetmatch/shared';

export interface PaymentRail {
  readonly name: string;
  createCollection(input: { reference: string; amountMinor: number; currency: string; payerOrgId: string }): Promise<{ providerOrderId: string; status: 'CREATED' | 'CAPTURED'; providerPaymentId?: string }>;
  payout(input: { reference: string; amountMinor: number; currency: string; beneficiary: { holderName: string; ifsc: string | null; accountLast4: string | null; vpa: string | null } }): Promise<{ status: 'PAID' | 'FAILED'; utr?: string; failureReason?: string }>;
  transferOut(input: { reference: string; amountMinor: number; purpose: 'COMMISSION_SWEEP' | 'TAX_REMITTANCE' | 'ADVANCE_RECOVERY' }): Promise<{ status: 'DONE'; ref: string }>;
  escrowStatement(): Promise<{ balanceMinor: number; asOf: string }>;
  pennyDrop(input: { ifsc: string; accountNumber: string; holderName: string }): Promise<{ status: 'VERIFIED' | 'NAME_MISMATCH' | 'FAILED'; nameAtBank?: string; score?: number }>;
  verifySubMerchant(orgId: string): Promise<{ verified: boolean; subMerchantId?: string }>;
  verifyWebhookSignature(rawBody: string, signature: string): boolean;
  health(): Promise<ProviderHealth>;
}

export interface RouteResult {
  distanceKm: number;
  durationMin: number;
  provider: string;
  isFallback: boolean;
  path: LatLon[];
}

export interface MapsRouting {
  readonly name: string;
  route(origin: LatLon, dest: LatLon, vehicleClass: string): Promise<RouteResult>;
  health(): Promise<ProviderHealth>;
}

export type RegistryStatus = 'VERIFIED' | 'EXPIRED' | 'NOT_FOUND' | 'MISMATCH' | 'UNAVAILABLE';

export interface VehicleRegistryResult {
  status: RegistryStatus;
  documents?: Partial<Record<'VEHICLE_RC' | 'VEHICLE_INSURANCE' | 'VEHICLE_FITNESS' | 'VEHICLE_PERMIT' | 'VEHICLE_PUC', string>>; // type -> valid_to (YYYY-MM-DD)
  vehicleClass?: string;
  rawHash: string;
  latencyMs: number;
}

export interface ComplianceGsp {
  readonly name: string;
  verifyVehicle(regNo: string, declared?: Record<string, string | null>): Promise<VehicleRegistryResult>;
  verifyDriver(dlNumber: string, declaredValidTo?: string | null): Promise<{ status: RegistryStatus; validTo?: string; hazmat?: boolean; rawHash: string; latencyMs: number }>;
  verifyGstin(gstin: string): Promise<{ status: RegistryStatus; legalName?: string; stateCode?: string; rawHash: string }>;
  verifyPan(pan: string, name: string): Promise<{ status: RegistryStatus; rawHash: string }>;
  ewbGenerate(input: { reference: string; fromGstin: string | null; toGstin: string | null; hsnCode: string | null; taxableMinor: number; distanceKm: number; shipToGstinMandatory: boolean }): Promise<{ ok: true; ewbNumber: string } | { ok: false; errorCode: string; retryable: boolean }>;
  ewbUpdatePartB(input: { ewbNumber: string; vehicleNo: string; distanceKm: number }): Promise<{ ok: true; validUntil: string; txId: string } | { ok: false; errorCode: string; retryable: boolean }>;
  health(): Promise<ProviderHealth>;
}

export interface Messaging {
  readonly name: string;
  send(channel: 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PUSH', to: string, text: string): Promise<{ providerId: string }>;
  health(): Promise<ProviderHealth>;
}

export interface Storage {
  readonly name: string;
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(keys: string[]): Promise<void>;
  health(): Promise<ProviderHealth>;
}

export interface ProviderHealth {
  provider: string;
  status: 'UP' | 'DEGRADED' | 'DOWN';
  detail?: string;
}

// FASTag issuer bank (NETC): tag status, balance and wallet top-up. Toll debits arrive as issuer notifications.
export interface FastagIssuer {
  readonly name: string;
  tagStatus(tagId: string): Promise<{ status: 'ACTIVE' | 'LOW_BALANCE' | 'BLACKLISTED' | 'HOTLISTED' | 'CLOSED'; reason?: string } | { status: 'UNAVAILABLE' }>;
  recharge(tagId: string, amountMinor: number, reference: string): Promise<{ ok: true; issuerRef: string } | { ok: false; error: string }>;
  raiseDispute(tagId: string, readerRef: string, reason: string): Promise<{ ok: true; disputeRef: string } | { ok: false; error: string }>;
  health(): Promise<ProviderHealth>;
}

// Customs EDI (ICEGATE): shipping bill / bill of entry processing status.
export interface CustomsGateway {
  readonly name: string;
  documentStatus(type: 'SHIPPING_BILL' | 'BILL_OF_ENTRY', number: string, filedAt: string): Promise<{ status: 'FILED' | 'ASSESSED' | 'DUTY_PAID' | 'CLEARED' | 'QUERY'; authorityRef?: string; at?: string } | { status: 'UNAVAILABLE' }>;
  health(): Promise<ProviderHealth>;
}

// Container movement feed (Logistics Data Bank RFID reads / port community system).
export interface ContainerTracking {
  readonly name: string;
  track(containerNo: string, plan: { direction: 'EXPORT' | 'IMPORT'; portCode: string; etd?: string | null; eta?: string | null; createdAt: string }): Promise<Array<{ event: string; at: string; location: string }> | null>;
  health(): Promise<ProviderHealth>;
}

// Traffic enforcement (Parivahan e-challan) lookup by registration number.
export interface Enforcement {
  readonly name: string;
  challans(regNo: string): Promise<Array<{ challanNo: string; offence: string; section: string; amountMinor: number; issuedAt: string; place: string; state: string; status: 'PENDING' | 'PAID' | 'VIRTUAL_COURT' }> | null>;
  health(): Promise<ProviderHealth>;
}

export interface Adapters {
  payments: PaymentRail;
  maps: MapsRouting;
  gsp: ComplianceGsp;
  messaging: Messaging;
  storage: Storage;
  fastag: FastagIssuer;
  customs: CustomsGateway;
  containers: ContainerTracking;
  enforcement: Enforcement;
}

// Fault injection for business-continuity drills (dev/test only): ULIP_504, GSP_503, EWB_5002, PA_PAYOUT_FAIL, MAPS_DOWN,
// FASTAG_DOWN, ICEGATE_DOWN, LDB_DOWN, PARIVAHAN_DOWN.
export const faults = new Set<string>();
