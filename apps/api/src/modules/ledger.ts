// Double-entry ledger service (Division 15). Balance, track-isolation and immutability invariants are
// enforced by PostgreSQL triggers (migration 004); this module builds well-formed entries on top.
//
// Chart of accounts (tri-track custody, DEC-004):
//   PA_ESCROW                @escrow:pa_omnibus (A, mirrors the RBI-regulated escrow bank balance)
//                            @escrow:trip:<trip>:held, @carrier:<org>:pa_payable, @carrier:<org>:pa_payout_pending,
//                            @shipper:<org>:pa_refund_payable, @clearing:pa_escrow:{tds,gst,advance_recovery},
//                            @platform:pa_commission_unswept (all L)
//   OFF_ESCROW_UTR           @off:shipper:<org>:receivable (A) ↔ @off:carrier:<org>:payable (L), platform fee accruals
//   WORKING_CAPITAL_ADVANCE  @advance:funding_pool (A), @advance:trip:<trip> (A), @advance:platform_capital (L)
//   MARKETPLACE              @market:settlement_bank (A), @market:buyer:<org>:receivable (A),
//                            @market:partner:<org>:payable (L), @market:commission (R), @market:gst (L)

import type { LedgerTrack } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';

type Kind = 'ASSET' | 'LIABILITY' | 'REVENUE' | 'EXPENSE';

interface AccountSpec {
  track: LedgerTrack;
  kind: Kind;
  name: string;
  orgId?: string | null;
  allowNegative?: boolean;
}

export const ACC = {
  escrowOmnibus: '@escrow:pa_omnibus',
  tripHeld: (tripId: string) => `@escrow:trip:${tripId}:held`,
  carrierPayable: (orgId: string) => `@carrier:${orgId}:pa_payable`,
  carrierPayoutPending: (orgId: string) => `@carrier:${orgId}:pa_payout_pending`,
  shipperRefund: (orgId: string) => `@shipper:${orgId}:pa_refund_payable`,
  paTds: '@clearing:pa_escrow:tds',
  paGst: '@clearing:pa_escrow:gst',
  paAdvanceRecovery: '@clearing:pa_escrow:advance_recovery',
  paCommission: '@platform:pa_commission_unswept',
  offShipperReceivable: (orgId: string) => `@off:shipper:${orgId}:receivable`,
  offCarrierPayable: (orgId: string) => `@off:carrier:${orgId}:payable`,
  offFeeReceivable: (orgId: string) => `@off:platform:fee_receivable:${orgId}`,
  offFeeRevenue: '@off:platform:fee_revenue',
  offGst: '@off:clearing:gst',
  offTds: '@off:clearing:tds',
  offCurrent: '@off:platform:current_account',
  advPool: '@advance:funding_pool',
  advCapital: '@advance:platform_capital',
  advTrip: (tripId: string) => `@advance:trip:${tripId}`,
  mktBank: '@market:settlement_bank',
  mktBuyer: (orgId: string) => `@market:buyer:${orgId}:receivable`,
  mktPartner: (orgId: string) => `@market:partner:${orgId}:payable`,
  mktCommission: '@market:commission',
  mktGst: '@market:gst',
};

// Infers the account spec from its code so callers never hand-roll polarity.
export function specFor(code: string): AccountSpec {
  const orgOf = (re: RegExp) => re.exec(code)?.[1] ?? null;
  if (code === ACC.escrowOmnibus) return { track: 'PA_ESCROW', kind: 'ASSET', name: 'PA escrow omnibus (bank mirror)', allowNegative: true };
  if (code.startsWith('@escrow:trip:')) return { track: 'PA_ESCROW', kind: 'LIABILITY', name: 'Trip escrow held' };
  if (code.startsWith('@carrier:') && code.endsWith(':pa_payable')) return { track: 'PA_ESCROW', kind: 'LIABILITY', name: 'Carrier payable (escrow)', orgId: orgOf(/^@carrier:([^:]+):/) };
  if (code.startsWith('@carrier:') && code.endsWith(':pa_payout_pending')) return { track: 'PA_ESCROW', kind: 'LIABILITY', name: 'Carrier payout pending', orgId: orgOf(/^@carrier:([^:]+):/) };
  if (code.startsWith('@shipper:') && code.endsWith(':pa_refund_payable')) return { track: 'PA_ESCROW', kind: 'LIABILITY', name: 'Shipper refund payable', orgId: orgOf(/^@shipper:([^:]+):/) };
  if (code.startsWith('@clearing:pa_escrow:')) return { track: 'PA_ESCROW', kind: 'LIABILITY', name: `Escrow clearing (${code.split(':').pop()})` };
  if (code === ACC.paCommission) return { track: 'PA_ESCROW', kind: 'LIABILITY', name: 'Platform commission (unswept)' };
  if (code.startsWith('@off:shipper:')) return { track: 'OFF_ESCROW_UTR', kind: 'ASSET', name: 'Shipper receivable (off-escrow memo)', orgId: orgOf(/^@off:shipper:([^:]+):/), allowNegative: true };
  if (code.startsWith('@off:carrier:')) return { track: 'OFF_ESCROW_UTR', kind: 'LIABILITY', name: 'Carrier payable (off-escrow memo)', orgId: orgOf(/^@off:carrier:([^:]+):/) };
  if (code.startsWith('@off:platform:fee_receivable:')) return { track: 'OFF_ESCROW_UTR', kind: 'ASSET', name: 'Platform fee receivable', orgId: code.split(':').pop() ?? null, allowNegative: true };
  if (code === ACC.offFeeRevenue) return { track: 'OFF_ESCROW_UTR', kind: 'REVENUE', name: 'Platform fee revenue (off-escrow)' };
  if (code === ACC.offGst) return { track: 'OFF_ESCROW_UTR', kind: 'LIABILITY', name: 'GST payable (off-escrow)' };
  if (code === ACC.offTds) return { track: 'OFF_ESCROW_UTR', kind: 'LIABILITY', name: 'TDS payable (off-escrow)' };
  if (code === ACC.offCurrent) return { track: 'OFF_ESCROW_UTR', kind: 'ASSET', name: 'Platform current account (non-escrow)', allowNegative: true };
  if (code === ACC.advPool) return { track: 'WORKING_CAPITAL_ADVANCE', kind: 'ASSET', name: 'Advance funding pool', allowNegative: true };
  if (code === ACC.advCapital) return { track: 'WORKING_CAPITAL_ADVANCE', kind: 'LIABILITY', name: 'Platform working capital' };
  if (code.startsWith('@advance:trip:')) return { track: 'WORKING_CAPITAL_ADVANCE', kind: 'ASSET', name: 'Trip advance receivable', allowNegative: true };
  if (code === ACC.mktBank) return { track: 'MARKETPLACE', kind: 'ASSET', name: 'Marketplace settlement bank', allowNegative: true };
  if (code.startsWith('@market:buyer:')) return { track: 'MARKETPLACE', kind: 'ASSET', name: 'Fleet account receivable', orgId: orgOf(/^@market:buyer:([^:]+):/), allowNegative: true };
  if (code.startsWith('@market:partner:')) return { track: 'MARKETPLACE', kind: 'LIABILITY', name: 'Partner payable', orgId: orgOf(/^@market:partner:([^:]+):/) };
  if (code === ACC.mktCommission) return { track: 'MARKETPLACE', kind: 'REVENUE', name: 'Marketplace commission' };
  if (code === ACC.mktGst) return { track: 'MARKETPLACE', kind: 'LIABILITY', name: 'Marketplace GST payable' };
  throw new Error(`Unknown ledger account code ${code}`);
}

export async function ensureAccount(sql: Sql, code: string): Promise<string> {
  const existing = await sql.maybe<{ id: string }>(`SELECT id FROM ledger.accounts WHERE code = $1`, [code]);
  if (existing) return existing.id;
  const s = specFor(code);
  const normal = s.kind === 'ASSET' || s.kind === 'EXPENSE' ? 'D' : 'C';
  const row = await sql.one<{ id: string }>(
    `INSERT INTO ledger.accounts (code, name, org_id, track, kind, normal_side, allow_negative) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code RETURNING id`,
    [code, s.name, s.orgId ?? null, s.track, s.kind, normal, s.allowNegative ?? false],
  );
  return row.id;
}

export interface PostingInput {
  code: string;
  direction: 'D' | 'C';
  amountMinor: number;
  description?: string;
}

export interface EntryInput {
  track: LedgerTrack;
  kind: string;
  description: string;
  tripId?: string | null;
  refType?: string;
  refId?: string;
  idempotencyKey?: string;
  status?: 'INFLIGHT' | 'COMMITTED';
  reversesEntryId?: string | null;
  parentEntryId?: string | null;
  transferRef?: string | null;
  externalRef?: string | null;
  taxSnapshotCode?: string | null;
  createdBy?: string | null;
  postings: PostingInput[];
}

export async function postEntry(sql: Sql, e: EntryInput): Promise<{ id: string; replayed: boolean }> {
  if (e.idempotencyKey) {
    const prior = await sql.maybe<{ id: string }>(`SELECT id FROM ledger.entries WHERE idempotency_key = $1`, [e.idempotencyKey]);
    if (prior) return { id: prior.id, replayed: true };
  }
  // Net multiple legs per account so a single entry never transiently overdraws an account.
  const net = new Map<string, number>();
  for (const p of e.postings) {
    if (!Number.isSafeInteger(p.amountMinor) || p.amountMinor < 0) throw new Error(`Invalid posting amount ${p.amountMinor}`);
    if (p.amountMinor === 0) continue;
    net.set(p.code, (net.get(p.code) ?? 0) + (p.direction === 'D' ? p.amountMinor : -p.amountMinor));
  }
  const legs: Array<{ id: string; code: string; direction: 'D' | 'C'; amount: number; description?: string }> = [];
  for (const [code, signed] of net) {
    if (signed === 0) continue;
    const id = await ensureAccount(sql, code);
    legs.push({ id, code, direction: signed > 0 ? 'D' : 'C', amount: Math.abs(signed), description: e.postings.find((p) => p.code === code)?.description });
  }
  // Deterministic lock order (ORDER BY account_id) prevents deadlocks between concurrent settlements.
  legs.sort((a, b) => (a.id < b.id ? -1 : 1));
  const entry = await sql.one<{ id: string }>(
    `INSERT INTO ledger.entries (track, kind, status, description, trip_id, ref_type, ref_id, idempotency_key, reverses_entry_id, parent_entry_id, transfer_ref, external_ref, tax_snapshot_code, created_by, committed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, CASE WHEN $3 = 'COMMITTED' THEN now() END) RETURNING id`,
    [e.track, e.kind, e.status ?? 'COMMITTED', e.description, e.tripId ?? null, e.refType ?? null, e.refId ?? null, e.idempotencyKey ?? null, e.reversesEntryId ?? null, e.parentEntryId ?? null, e.transferRef ?? null, e.externalRef ?? null, e.taxSnapshotCode ?? null, e.createdBy ?? null],
  );
  for (const l of legs) {
    await sql.query(`INSERT INTO ledger.postings (entry_id, account_id, direction, amount_minor, description) VALUES ($1, $2, $3, $4, $5)`, [entry.id, l.id, l.direction, l.amount, l.description ?? null]);
  }
  return { id: entry.id, replayed: false };
}

export async function commitEntry(sql: Sql, entryId: string): Promise<void> {
  await sql.query(`UPDATE ledger.entries SET status = 'COMMITTED' WHERE id = $1 AND status = 'INFLIGHT'`, [entryId]);
}

export async function voidEntry(sql: Sql, entryId: string): Promise<void> {
  await sql.query(`UPDATE ledger.entries SET status = 'VOIDED' WHERE id = $1 AND status = 'INFLIGHT'`, [entryId]);
}

// Corrections never edit history: post the mirror image, linked to the original.
export async function reverseEntry(sql: Sql, entryId: string, reason: string, createdBy?: string | null): Promise<string> {
  const e = await sql.one<{ track: LedgerTrack; kind: string; trip_id: string | null }>(`SELECT track, kind, trip_id FROM ledger.entries WHERE id = $1 AND status = 'COMMITTED'`, [entryId]);
  const ps = await sql.query<{ code: string; direction: 'D' | 'C'; amount_minor: number }>(
    `SELECT a.code, p.direction, p.amount_minor FROM ledger.postings p JOIN ledger.accounts a ON a.id = p.account_id WHERE p.entry_id = $1`,
    [entryId],
  );
  const r = await postEntry(sql, {
    track: e.track,
    kind: 'REVERSAL',
    description: `Reversal of ${e.kind}: ${reason}`,
    tripId: e.trip_id,
    reversesEntryId: entryId,
    idempotencyKey: `reverse:${entryId}`,
    createdBy,
    postings: ps.map((p) => ({ code: p.code, direction: p.direction === 'D' ? 'C' : 'D', amountMinor: Number(p.amount_minor) })),
  });
  return r.id;
}

export async function balance(sql: Sql, code: string): Promise<number> {
  const r = await sql.maybe<{ balance_minor: number }>(`SELECT balance_minor FROM ledger.accounts WHERE code = $1`, [code]);
  return Number(r?.balance_minor ?? 0);
}

export async function trackLiabilities(sql: Sql, track: LedgerTrack): Promise<number> {
  const r = await sql.one<{ s: number }>(`SELECT coalesce(sum(balance_minor), 0)::bigint AS s FROM ledger.accounts WHERE track = $1 AND kind IN ('LIABILITY','REVENUE')`, [track]);
  return Number(r.s);
}
