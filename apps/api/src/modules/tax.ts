// India tax engine (Trade & Compliance Network, Division 17). Pure functions, integer minor units,
// half-up basis-point rounding. Golden vectors live in test/tax.test.ts.
//
//   GST — 56th GST Council (effective 22 Sep 2025): GTA road freight 5% without ITC (RCM or FCM) or 18% with
//         full ITC; GTA supplies are exempt from IRP e-invoicing (CGST Rule 48(4)); platform services 18%.
//   TDS — Income-tax Act 2025 (effective 1 Apr 2026): s.393(1) Table 6(i) 1% individual/HUF, 2% others when a
//         single payment exceeds ₹30,000 or the FY aggregate exceeds ₹1,00,000; s.393(4) Table 8: 0% for
//         contractors owning ≤ 10 goods carriages with PAN + declaration; s.397(2): 20% without PAN.
//   EWB — NIC e-way bill required above ₹50,000 consignment value; Ship-To GSTIN validation behind a flag
//         (GSTN July 2026 advisory put codes 5002/2323/2325/3039 on hold).

import { bpsOf, canonicalize, type GstRegime } from '@fleetmatch/shared';
import { sha256Hex } from '../lib/crypto.ts';

export const TDS_SINGLE_THRESHOLD_MINOR = 3_000_000; // ₹30,000
export const TDS_AGGREGATE_THRESHOLD_MINOR = 10_000_000; // ₹1,00,000
export const EWB_THRESHOLD_MINOR = 5_000_000; // ₹50,000

export type TdsCategory = 'INDIVIDUAL' | 'HUF' | 'COMPANY' | 'FIRM' | 'OTHER';

export interface PayeeTaxProfile {
  panVerified: boolean;
  tdsCategory: TdsCategory;
  ownedVehicles: number;
  tdsDeclaration: boolean; // s.393(4) declaration on file
}

export interface TdsResult {
  section: string;
  rateBps: number;
  tdsMinor: number;
  thresholdCrossed: boolean;
}

export function computeTds(amountMinor: number, payee: PayeeTaxProfile, fyCumulativeBeforeMinor: number): TdsResult {
  const crossed = amountMinor > TDS_SINGLE_THRESHOLD_MINOR || fyCumulativeBeforeMinor + amountMinor > TDS_AGGREGATE_THRESHOLD_MINOR;
  if (payee.panVerified && payee.tdsDeclaration && payee.ownedVehicles <= 10) {
    return { section: 'IT2025_393_4_8_0PCT', rateBps: 0, tdsMinor: 0, thresholdCrossed: crossed };
  }
  if (!crossed) return { section: 'IT2025_BELOW_THRESHOLD', rateBps: 0, tdsMinor: 0, thresholdCrossed: false };
  if (!payee.panVerified) {
    return { section: 'IT2025_397_2_20PCT', rateBps: 2000, tdsMinor: Number(bpsOf(BigInt(amountMinor), 2000)), thresholdCrossed: true };
  }
  const individual = payee.tdsCategory === 'INDIVIDUAL' || payee.tdsCategory === 'HUF';
  const rateBps = individual ? 100 : 200;
  return { section: individual ? 'IT2025_393_1_6I_1PCT' : 'IT2025_393_1_6I_2PCT', rateBps, tdsMinor: Number(bpsOf(BigInt(amountMinor), rateBps)), thresholdCrossed: true };
}

export type TaxableRegime = GstRegime | 'PLATFORM_18' | 'GOODS_5' | 'GOODS_18' | 'EXEMPT';

export interface GstResult {
  mode: string;
  rateBps: number;
  chargedMinor: number; // GST charged on the invoice by the supplier
  reverseChargeMinor: number; // GST payable by the recipient under RCM
  igstMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  reverseCharge: boolean;
  irnExempt: boolean;
}

export function computeGst(taxableMinor: number, regime: TaxableRegime, interstate: boolean, supplierAatoAbove5Cr = true): GstResult {
  let mode = regime as string;
  let rateBps = 0;
  let reverseCharge = false;
  let irnExempt = true;
  switch (regime) {
    case 'GTA_RCM_5':
      mode = 'GTA_5_RCM';
      rateBps = 500;
      reverseCharge = true;
      break;
    case 'GTA_FCM_5':
      mode = 'GTA_5_FCM_NO_ITC';
      rateBps = 500;
      break;
    case 'GTA_FCM_18':
      mode = 'GTA_18_FCM_ITC';
      rateBps = 1800;
      break;
    case 'EXEMPT_NON_GTA':
    case 'EXEMPT':
      mode = 'EXEMPT';
      rateBps = 0;
      break;
    case 'PLATFORM_18':
    case 'GOODS_18':
      rateBps = 1800;
      irnExempt = !supplierAatoAbove5Cr;
      break;
    case 'GOODS_5':
      rateBps = 500;
      irnExempt = !supplierAatoAbove5Cr;
      break;
  }
  const gst = Number(bpsOf(BigInt(taxableMinor), rateBps));
  const charged = reverseCharge ? 0 : gst;
  const cgst = interstate ? 0 : Math.floor(charged / 2);
  return {
    mode,
    rateBps,
    chargedMinor: charged,
    reverseChargeMinor: reverseCharge ? gst : 0,
    igstMinor: interstate ? charged : 0,
    cgstMinor: cgst,
    sgstMinor: interstate ? 0 : charged - cgst,
    reverseCharge,
    irnExempt,
  };
}

export function ewbRequired(cargoValueMinor: number): boolean {
  return cargoValueMinor > EWB_THRESHOLD_MINOR;
}

// Immutable rule snapshot pinned onto every invoice and settlement entry (P6: terms never change silently).
export const TAX_RULES = {
  code: 'IN-GST56-IT2025-v1',
  effectiveFrom: '2026-04-01',
  rules: {
    eway_threshold_inr_paise: EWB_THRESHOLD_MINOR,
    gst_mode: '56TH_COUNCIL_DUAL_RATE',
    tds_194c_huf_ind_bps: 100,
    tds_194c_other_bps: 200,
  },
};

export function configHash(config: unknown): string {
  return sha256Hex(canonicalize(config));
}

export const EWB_SHIPTO_FLAG = {
  key: 'ewb_shipto_mandatory',
  config: { blocked_codes: ['5002', '2323', '2325', '3039'], enabled: false },
};

// Interstate supply when origin and destination states differ (IGST vs CGST+SGST).
export function isInterstate(originState: string | null | undefined, destState: string | null | undefined): boolean {
  return !!originState && !!destState && originState !== destState;
}
