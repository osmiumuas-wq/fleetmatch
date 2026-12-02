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

export interface Adapters {
  payments: PaymentRail;
  maps: MapsRouting;
  gsp: ComplianceGsp;
  messaging: Messaging;
  storage: Storage;
}

// Fault injection for business-continuity drills (dev/test only): ULIP_504, GSP_503, EWB_5002, PA_PAYOUT_FAIL, MAPS_DOWN.
export const faults = new Set<string>();
