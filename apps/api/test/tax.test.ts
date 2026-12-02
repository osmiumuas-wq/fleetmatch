// Golden vectors from specs/001-phase1-foundation/spec.md (Antigravity) — exact to the paisa.

import { describe, expect, it } from 'vitest';
import { bpsOf, canonicalize } from '@fleetmatch/shared';
import { computeGst, computeTds, configHash, ewbRequired, EWB_SHIPTO_FLAG } from '../src/modules/tax.ts';
import { floorFee, marginFloorOk } from '../src/modules/pricing.ts';

describe('tax golden vectors', () => {
  it('Vector A: GTA 18% forward charge with ITC, ≤10-truck declaration → 0% TDS', () => {
    const gst = computeGst(1_000_000, 'GTA_FCM_18', true);
    const tds = computeTds(1_000_000, { panVerified: true, tdsCategory: 'COMPANY', ownedVehicles: 8, tdsDeclaration: true }, 0);
    expect(gst.mode).toBe('GTA_18_FCM_ITC');
    expect(gst.chargedMinor).toBe(180_000);
    expect(gst.irnExempt).toBe(true);
    expect(tds.section).toBe('IT2025_393_4_8_0PCT');
    expect(tds.tdsMinor).toBe(0);
    expect(1_000_000 + gst.chargedMinor - tds.tdsMinor).toBe(1_180_000);
  });

  it('Vector B: spot carrier without PAN, RCM 5% → 20% TDS (s.397(2))', () => {
    const gst = computeGst(4_500_000, 'GTA_RCM_5', true);
    const tds = computeTds(4_500_000, { panVerified: false, tdsCategory: 'INDIVIDUAL', ownedVehicles: 1, tdsDeclaration: false }, 0);
    expect(gst.mode).toBe('GTA_5_RCM');
    expect(gst.chargedMinor).toBe(0);
    expect(gst.reverseChargeMinor).toBe(225_000);
    expect(gst.rateBps).toBe(500);
    expect(tds.section).toBe('IT2025_397_2_20PCT');
    expect(tds.tdsMinor).toBe(900_000);
  });

  it('Vector C: company fleet crossing the ₹1,00,000 FY aggregate → 2%', () => {
    const tds = computeTds(2_500_000, { panVerified: true, tdsCategory: 'COMPANY', ownedVehicles: 14, tdsDeclaration: false }, 8_500_000);
    expect(tds.section).toBe('IT2025_393_1_6I_2PCT');
    expect(tds.tdsMinor).toBe(50_000);
  });

  it('below both thresholds there is no TDS; individuals pay 1%', () => {
    expect(computeTds(2_000_000, { panVerified: true, tdsCategory: 'COMPANY', ownedVehicles: 14, tdsDeclaration: false }, 0).tdsMinor).toBe(0);
    expect(computeTds(4_000_000, { panVerified: true, tdsCategory: 'INDIVIDUAL', ownedVehicles: 14, tdsDeclaration: false }, 0).tdsMinor).toBe(40_000);
  });

  it('Vector D: e-way bill threshold and the Ship-To GSTIN flag hash', () => {
    expect(ewbRequired(5_000_000)).toBe(false);
    expect(ewbRequired(5_000_001)).toBe(true);
    expect(canonicalize(EWB_SHIPTO_FLAG.config)).toBe('{"blocked_codes":["5002","2323","2325","3039"],"enabled":false}');
    expect(configHash(EWB_SHIPTO_FLAG.config)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('intrastate GST splits into CGST + SGST that sum exactly', () => {
    const g = computeGst(1_234_567, 'GTA_FCM_18', false);
    expect(g.igstMinor).toBe(0);
    expect(g.cgstMinor + g.sgstMinor).toBe(g.chargedMinor);
    expect(g.chargedMinor).toBe(Number(bpsOf(1_234_567n, 1800)));
  });
});

describe('P12 contribution-margin floor', () => {
  it('rejects fee 5000 / COGS 700 (700/4300 = 16.3% > 15%)', () => {
    expect(marginFloorOk(5000, 700)).toBe(false);
  });
  it('accepts the computed floor fee and rejects one paisa less', () => {
    for (const cogs of [600, 700, 10_600, 55_555]) {
      const f = floorFee(cogs);
      expect(marginFloorOk(f, cogs)).toBe(true);
      expect(marginFloorOk(Math.ceil((cogs * 115) / 15) - 1, cogs)).toBe(false);
    }
  });
});
