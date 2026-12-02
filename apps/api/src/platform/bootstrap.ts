// Idempotent platform bootstrap: platform operator org, feature flags, tax rule snapshot, base ledger accounts.

import { EWB_SHIPTO_FLAG, TAX_RULES, configHash } from '../modules/tax.ts';
import { ACC, ensureAccount } from '../modules/ledger.ts';
import { S } from './services.ts';

export const PLATFORM_SLUG = 'fleetmatch-platform';

export async function ensurePlatformBootstrap(): Promise<string> {
  return S.db.system(async (sql) => {
    let org = await sql.maybe<{ id: string }>(`SELECT id FROM core.orgs WHERE slug = $1`, [PLATFORM_SLUG]);
    if (!org) {
      org = await sql.one<{ id: string }>(
        `INSERT INTO core.orgs (type, name, legal_name, slug, gstin, city, state, place_code, kyc_status, trust_score, settings)
         VALUES ('PLATFORM', 'FleetMatch Ω Operations', 'FleetMatch Logistics Technologies Pvt Ltd', $1, '29AAICF1234M1Z5', 'Bengaluru', 'KA', 'BLR', 'VERIFIED', 100, '{}') RETURNING id`,
        [PLATFORM_SLUG],
      );
    }
    const flags: Array<[string, boolean, unknown, string]> = [
      [EWB_SHIPTO_FLAG.key, false, EWB_SHIPTO_FLAG.config, 'GSTN July 2026 advisory: Ship-To GSTIN validation (5002/2323/2325/3039) on hold'],
      ['instant_settlement', true, { payoutDelayMinutes: 0 }, 'Run payout batches immediately instead of T+1 (demo/dev convenience)'],
      ['auto_escalation', true, { stepBps: 300, everyMinutes: 30 }, 'Raise open spot offers toward the ceiling as pickup approaches'],
      ['backhaul_matching', true, { radiusKm: 75 }, 'Suggest return loads near trip destinations'],
      ['voice_assist', false, { capPerTripMinor: 500 }, 'Phase 2: PTT Indic voice assistant (≤ ₹5 per trip)'],
    ];
    for (const [key, enabled, config, description] of flags) {
      await sql.query(`INSERT INTO core.feature_flags (key, enabled, config, config_hash, description) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key) DO NOTHING`, [key, enabled, JSON.stringify(config), configHash(config), description]);
    }
    await sql.query(
      `INSERT INTO compliance.tax_rule_snapshots (code, effective_from, rules, config_hash) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING`,
      [TAX_RULES.code, TAX_RULES.effectiveFrom, JSON.stringify(TAX_RULES.rules), configHash(TAX_RULES.rules)],
    );
    for (const code of [ACC.escrowOmnibus, ACC.paTds, ACC.paGst, ACC.paCommission, ACC.paAdvanceRecovery, ACC.advPool, ACC.advCapital, ACC.mktBank, ACC.mktCommission, ACC.mktGst, ACC.offFeeRevenue, ACC.offGst]) {
      await ensureAccount(sql, code);
    }
    return org.id;
  });
}

export async function flag<T = Record<string, unknown>>(key: string): Promise<{ enabled: boolean; config: T }> {
  const row = (await S.db.query<{ enabled: boolean; config: T }>(`SELECT enabled, config FROM core.feature_flags WHERE key = $1`, [key]))[0];
  return row ?? { enabled: false, config: {} as T };
}
