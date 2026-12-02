// Background schedule. Every task is idempotent and safe to run on several instances
// (row claims use FOR UPDATE SKIP LOCKED; ledger writes are idempotency-keyed).

import { drainOutbox } from './platform/events.ts';
import { schedule } from './platform/jobs.ts';
import { S } from './platform/services.ts';
import { escalateOffers } from './modules/freight.ts';
import { processPayouts, runAudit, runReconciliation } from './modules/settlement.ts';
import { credentialExpiryScan } from './modules/compliance.ts';
import { recomputeTrustScores } from './modules/trust.ts';
import { forecastDemand, recomputeRateIndex } from './modules/intel.ts';
import { raiseException } from './modules/exec.ts';
import { scanTollCrossings, settleTollDisputes, syncTagStatuses } from './modules/tolls.ts';
import { eximWatch } from './modules/exim.ts';
import { syncChallans } from './modules/paperwork.ts';
import { fatigueWatch, scanDetention } from './modules/insights.ts';

async function podAging() {
  // E3 (paper LR) deliveries with no consignee response for 72 h get a documented audit override.
  const due = await S.db.query<{ id: string }>(`SELECT t.id FROM exec.trips t LEFT JOIN ledger.audits a ON a.trip_id = t.id WHERE t.state IN ('DELIVERED_CLEAN','DELIVERED_EXCEPTION') AND t.pod_grade = 'E3' AND t.delivered_at < now() - interval '72 hours' AND a.trip_id IS NULL LIMIT 50`);
  for (const t of due) await runAudit(t.id, null);
}

async function gpsGapScan() {
  await S.db.system(async (sql) => {
    const gaps = await sql.query<{ id: string; ref: string }>(`SELECT id, ref FROM exec.trips WHERE state = 'IN_TRANSIT' AND last_ping_at < now() - interval '2 hours'`);
    for (const g of gaps) await raiseException(sql, g.id, { kind: 'GPS_GAP', severity: 'MEDIUM', title: 'No location update for over 2 hours (dead zone or device off)', dedupe: true });
  });
}

async function housekeeping() {
  await S.db.system(async (sql) => {
    await sql.query(`DELETE FROM core.sessions WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`);
    await sql.query(`DELETE FROM core.otp_challenges WHERE expires_at < now() - interval '1 day'`);
    await sql.query(`DELETE FROM core.idempotency_keys WHERE expires_at < now()`);
    await sql.query(`DELETE FROM core.outbox WHERE status = 'DONE' AND processed_at < now() - interval '7 days'`);
    await sql.query(`DELETE FROM core.jobs WHERE status = 'DONE' AND finished_at < now() - interval '7 days'`);
    await sql.query(`UPDATE freight.quotes SET status = 'EXPIRED' WHERE status = 'ISSUED' AND valid_until < now()`);
    await sql.query(`UPDATE exec.capacity_leases SET status = 'EXPIRED' WHERE status IN ('HOLD','COMMITTED') AND upper(during) < now() - interval '1 day'`);
  });
}

export function backgroundLoops(): Array<{ everyMs: number; fn: () => Promise<unknown> }> {
  schedule('tender.escalate', 5 * 60_000, async () => void (await escalateOffers()));
  schedule('payouts.process', 60_000, async () => void (await processPayouts()));
  schedule('recon.hourly', 60 * 60_000, async () => void (await runReconciliation('SCHEDULED')));
  schedule('pod.aging', 15 * 60_000, podAging);
  schedule('gps.gap', 10 * 60_000, gpsGapScan);
  schedule('credentials.scan', 6 * 3_600_000, async () => void (await credentialExpiryScan()));
  schedule('trust.recompute', 30 * 60_000, async () => void (await recomputeTrustScores()));
  schedule('intel.rates', 6 * 3_600_000, async () => void (await recomputeRateIndex()));
  schedule('intel.forecast', 12 * 3_600_000, async () => void (await forecastDemand()));
  schedule('housekeeping', 3_600_000, housekeeping);
  schedule('tolls.crossings', 2 * 60_000, async () => void (await scanTollCrossings()));
  schedule('tolls.tag-status', 3_600_000, async () => void (await syncTagStatuses()));
  schedule('tolls.disputes', 6 * 3_600_000, async () => void (await settleTollDisputes()));
  schedule('exim.watch', 15 * 60_000, async () => void (await eximWatch()));
  schedule('challans.sync', 12 * 3_600_000, async () => void (await syncChallans()));
  schedule('detention.scan', 10 * 60_000, async () => void (await scanDetention()));
  schedule('fatigue.watch', 10 * 60_000, async () => void (await fatigueWatch()));
  const loops: Array<{ everyMs: number; fn: () => Promise<unknown> }> = [{ everyMs: 2000, fn: () => drainOutbox() }];
  if (S.cfg.simulator) loops.push({ everyMs: 15_000, fn: async () => (await import('./sim/simulator.ts')).tick() });
  return loops;
}
