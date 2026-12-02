// Shipper procurement (RFQ lane bidding that awards straight into rate contracts) and carrier QuickPay.

import { bidFeedback, placeByCode, quickPayQuote, rankBids, ref, roadKm, vehicleClass } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { flag } from '../platform/bootstrap.ts';
import { enqueue } from '../platform/jobs.ts';
import { notifyOrg } from '../platform/notify.ts';
import { ACC, postEntry } from './ledger.ts';
import { lookupBenchmark } from './pricing.ts';

type Row = Record<string, any>;
const DAY = 86_400_000;

// ---------------------------------------------------------------- RFQ
export interface RfqInput {
  title: string;
  closesAt: string;
  validFrom: string;
  validTo: string;
  paymentTermsDays?: number;
  invited?: string[];
  notes?: string;
  lanes: Array<{ originCode: string; destCode: string; vehicleClass: string; loadsPerMonth: number; targetRateMinor?: number | null }>;
}

const isCarrierOrg = (a: Actor) => a.orgType === 'CARRIER' || a.orgType === 'BROKER';
const effStatus = (r: Row) => (r.status === 'OPEN' && new Date(r.closes_at).getTime() <= Date.now() ? 'CLOSED' : r.status);

export async function createRfq(sql: Sql, actor: Actor, b: RfqInput) {
  if (actor.orgType !== 'SHIPPER') throw forbidden('Only shippers run RFQs');
  const closes = Date.parse(b.closesAt);
  if (!Number.isFinite(closes) || closes < Date.now() + 3_600_000) throw badRequest('CLOSES_TOO_SOON', 'Give carriers at least an hour to bid');
  if (b.validTo < b.validFrom) throw badRequest('BAD_VALIDITY', 'The contract must end after it starts');
  const seen = new Set<string>();
  for (const l of b.lanes) {
    if (!placeByCode(l.originCode) || !placeByCode(l.destCode)) throw badRequest('UNKNOWN_PLACE', `Unknown place ${l.originCode} or ${l.destCode}`);
    if (l.originCode === l.destCode) throw badRequest('SAME_PLACE', 'Origin and destination must differ');
    try { vehicleClass(l.vehicleClass); } catch { throw badRequest('UNKNOWN_CLASS', `Unknown vehicle class ${l.vehicleClass}`); }
    const k = `${l.originCode}>${l.destCode}>${l.vehicleClass}`;
    if (seen.has(k)) throw badRequest('DUPLICATE_LANE', `${l.originCode} to ${l.destCode} (${l.vehicleClass}) is listed twice`);
    seen.add(k);
  }
  const r = await sql.one<{ id: string; ref: string }>(
    `INSERT INTO freight.rfqs (ref, org_id, title, closes_at, valid_from, valid_to, payment_terms_days, invited, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, ref`,
    [ref('RFQ'), actor.orgId, b.title, new Date(closes).toISOString(), b.validFrom, b.validTo, b.paymentTermsDays ?? 30, b.invited ?? [], b.notes ?? null, actor.userId],
  );
  for (const l of b.lanes) {
    await sql.query(`INSERT INTO freight.rfq_lanes (org_id, rfq_id, origin_code, dest_code, vehicle_class, loads_per_month, target_rate_minor) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [actor.orgId, r.id, l.originCode, l.destCode, l.vehicleClass, l.loadsPerMonth, l.targetRateMinor ?? null]);
  }
  // Tell invited carriers (or, for an open RFQ, nobody individually: it shows on every carrier's bid inbox).
  for (const c of b.invited ?? []) await notifyOrg(sql, c, { template: 'rfq.invited', title: `Invitation to bid: ${b.title}`, body: `${b.lanes.length} lane(s), closes ${new Date(closes).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`, severity: 'INFO', link: `/rfqs/${r.id}` });
  await audit(sql, actor, { action: 'rfq.created', entityType: 'rfq', entityId: r.id, orgId: actor.orgId, summary: `${r.ref} ${b.title} · ${b.lanes.length} lanes` });
  return r;
}

async function benchmarkFor(sql: Sql, l: Row) {
  const o = placeByCode(l.origin_code)!;
  const d = placeByCode(l.dest_code)!;
  const km = Math.round(roadKm(o, d));
  const b = await lookupBenchmark(sql, { origin: { code: o.code, region: o.region } as never, dest: { code: d.code, region: d.region } as never, vehicleClass: l.vehicle_class }, km);
  return { km, lowMinor: b.lowMinor, medianMinor: b.medianMinor, highMinor: b.highMinor, source: b.source };
}

function canSee(actor: Actor, r: Row) {
  if (actor.isPlatform || r.org_id === actor.orgId) return true;
  return isCarrierOrg(actor) && (r.invited.length === 0 || r.invited.includes(actor.orgId));
}

export async function listRfqs(sql: Sql, actor: Actor) {
  if (actor.orgType === 'SHIPPER' || actor.isPlatform) {
    const rows = await sql.query<Row>(
      `SELECT r.*, (SELECT count(*)::int FROM freight.rfq_lanes l WHERE l.rfq_id = r.id) AS lanes, (SELECT count(DISTINCT b.org_id)::int FROM freight.rfq_bids b WHERE b.rfq_id = r.id AND b.status <> 'WITHDRAWN') AS bidders
         FROM freight.rfqs r WHERE ${actor.isPlatform ? 'true' : 'r.org_id = $1'} ORDER BY r.created_at DESC LIMIT 100`,
      actor.isPlatform ? [] : [actor.orgId],
    );
    return rows.map((r) => ({ ...r, status: effStatus(r) }));
  }
  if (!isCarrierOrg(actor)) return [];
  const rows = await sql.query<Row>(
    `SELECT r.*, o.name AS shipper, (SELECT count(*)::int FROM freight.rfq_lanes l WHERE l.rfq_id = r.id) AS lanes,
            (SELECT count(*)::int FROM freight.rfq_bids b WHERE b.rfq_id = r.id AND b.org_id = $1 AND b.status <> 'WITHDRAWN') AS my_bids
       FROM freight.rfqs r JOIN core.orgs o ON o.id = r.org_id
      WHERE (cardinality(r.invited) = 0 OR $1 = ANY(r.invited)) AND (r.status = 'OPEN' OR EXISTS (SELECT 1 FROM freight.rfq_bids b WHERE b.rfq_id = r.id AND b.org_id = $1))
      ORDER BY r.closes_at DESC LIMIT 100`,
    [actor.orgId],
  );
  return rows.map((r) => ({ ...r, invited: undefined, status: effStatus(r) }));
}

async function carrierStats(sql: Sql, orgIds: string[]) {
  if (!orgIds.length) return new Map<string, Row>();
  const rows = await sql.query<Row>(
    `SELECT o.id, o.name, o.trust_score,
            (SELECT round(100.0 * count(*) FILTER (WHERE t.delivered_at <= coalesce(t.planned_delivery_at, t.delivered_at)) / nullif(count(*), 0))
               FROM exec.trips t WHERE t.carrier_org_id = o.id AND t.delivered_at IS NOT NULL) AS on_time_pct,
            (SELECT count(*)::int FROM exec.trips t WHERE t.carrier_org_id = o.id AND t.delivered_at IS NOT NULL) AS delivered
       FROM core.orgs o WHERE o.id = ANY($1)`,
    [orgIds],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

export async function rfqDetail(sql: Sql, actor: Actor, id: string) {
  const r = await sql.maybe<Row>(`SELECT r.*, o.name AS shipper FROM freight.rfqs r JOIN core.orgs o ON o.id = r.org_id WHERE r.id = $1`, [id]);
  if (!r || !canSee(actor, r)) throw notFound('RFQ');
  const owner = actor.isPlatform || r.org_id === actor.orgId;
  const lanes = await sql.query<Row>(`SELECT * FROM freight.rfq_lanes WHERE rfq_id = $1 ORDER BY origin_code, dest_code`, [id]);
  const bids = await sql.query<Row>(`SELECT * FROM freight.rfq_bids WHERE rfq_id = $1 AND status <> 'WITHDRAWN'`, [id]);
  const stats = owner ? await carrierStats(sql, [...new Set(bids.map((b) => b.org_id))]) : new Map();
  const out = [];
  for (const l of lanes) {
    const lb = bids.filter((b) => b.lane_id === l.id);
    const bench = await benchmarkFor(sql, l);
    const base = { id: l.id, originCode: l.origin_code, destCode: l.dest_code, origin: placeByCode(l.origin_code)?.name, dest: placeByCode(l.dest_code)?.name, vehicleClass: l.vehicle_class, loadsPerMonth: l.loads_per_month, km: bench.km, benchmark: bench, awardedCarrierOrgId: l.awarded_carrier_org_id, awardedRateMinor: l.awarded_rate_minor === null ? null : Number(l.awarded_rate_minor), contractId: l.contract_id };
    if (owner) {
      const ranked = rankBids(lb.map((b) => ({ carrierOrgId: b.org_id, rateMinor: Number(b.rate_minor), capacityPerMonth: b.capacity_per_month, trustScore: stats.get(b.org_id)?.trust_score ?? null, onTimePct: stats.get(b.org_id)?.on_time_pct === null || stats.get(b.org_id)?.on_time_pct === undefined ? null : Number(stats.get(b.org_id).on_time_pct) })), l.loads_per_month);
      out.push({ ...base, targetRateMinor: l.target_rate_minor === null ? null : Number(l.target_rate_minor), bids: ranked.map((b) => ({ ...b, carrier: stats.get(b.carrierOrgId)?.name, delivered: stats.get(b.carrierOrgId)?.delivered ?? 0, note: lb.find((x) => x.org_id === b.carrierOrgId)?.note ?? null, status: lb.find((x) => x.org_id === b.carrierOrgId)?.status, vsBenchmarkPct: Math.round(((b.rateMinor - bench.medianMinor) / bench.medianMinor) * 1000) / 10 })) });
    } else {
      const mine = lb.find((b) => b.org_id === actor.orgId);
      out.push({ ...base, awardedCarrierOrgId: l.awarded_carrier_org_id === actor.orgId ? actor.orgId : l.awarded_carrier_org_id ? 'OTHER' : null, awardedRateMinor: l.awarded_carrier_org_id === actor.orgId ? base.awardedRateMinor : null, bidders: lb.length, mine: mine ? { rateMinor: Number(mine.rate_minor), capacityPerMonth: mine.capacity_per_month, note: mine.note, status: mine.status, ...bidFeedback(Number(mine.rate_minor), lb.map((b) => Number(b.rate_minor))) } : null });
    }
  }
  return { id: r.id, ref: r.ref, title: r.title, shipper: r.shipper, status: effStatus(r), closesAt: r.closes_at, validFrom: r.valid_from, validTo: r.valid_to, paymentTermsDays: r.payment_terms_days, notes: r.notes, owner, invited: owner ? r.invited : undefined, awardedAt: r.awarded_at, lanes: out };
}

export async function submitBids(sql: Sql, actor: Actor, id: string, bids: Array<{ laneId: string; rateMinor: number; capacityPerMonth: number; note?: string; withdraw?: boolean }>) {
  if (!isCarrierOrg(actor)) throw forbidden('Only carriers can bid');
  const r = await sql.maybe<Row>(`SELECT * FROM freight.rfqs WHERE id = $1 FOR UPDATE`, [id]);
  if (!r || !canSee(actor, r)) throw notFound('RFQ');
  if (effStatus(r) !== 'OPEN') throw conflict('RFQ_CLOSED', 'Bidding has closed');
  const lanes = new Set((await sql.query<{ id: string }>(`SELECT id FROM freight.rfq_lanes WHERE rfq_id = $1`, [id])).map((l) => l.id));
  for (const b of bids) {
    if (!lanes.has(b.laneId)) throw badRequest('UNKNOWN_LANE', 'That lane is not in this RFQ');
    if (b.withdraw) {
      await sql.query(`UPDATE freight.rfq_bids SET status = 'WITHDRAWN', updated_at = now() WHERE lane_id = $1 AND org_id = $2`, [b.laneId, actor.orgId]);
      continue;
    }
    await sql.query(
      `INSERT INTO freight.rfq_bids (org_id, rfq_id, lane_id, rate_minor, capacity_per_month, note, submitted_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (lane_id, org_id) DO UPDATE SET rate_minor = EXCLUDED.rate_minor, capacity_per_month = EXCLUDED.capacity_per_month, note = EXCLUDED.note, status = 'SUBMITTED', submitted_by = EXCLUDED.submitted_by, updated_at = now()`,
      [actor.orgId, id, b.laneId, b.rateMinor, b.capacityPerMonth, b.note ?? null, actor.userId],
    );
  }
  await audit(sql, actor, { action: 'rfq.bid', entityType: 'rfq', entityId: id, orgId: actor.orgId, summary: `${bids.length} lane bid(s) on ${r.ref}` });
  return rfqDetail(sql, actor, id);
}

export async function closeRfq(sql: Sql, actor: Actor, id: string, cancel: boolean) {
  const r = await sql.maybe<Row>(`SELECT * FROM freight.rfqs WHERE id = $1 FOR UPDATE`, [id]);
  if (!r || r.org_id !== actor.orgId) throw notFound('RFQ');
  if (!['OPEN', 'CLOSED'].includes(r.status)) throw conflict('RFQ_FINAL', `This RFQ is already ${String(r.status).toLowerCase()}`);
  await sql.query(`UPDATE freight.rfqs SET status = $2, closes_at = least(closes_at, now()) WHERE id = $1`, [id, cancel ? 'CANCELLED' : 'CLOSED']);
  await audit(sql, actor, { action: cancel ? 'rfq.cancelled' : 'rfq.closed', entityType: 'rfq', entityId: id, orgId: actor.orgId, summary: r.ref });
  return { ok: true };
}

// Awarding writes one rate contract per winning carrier (its lanes at its bid rates), so the awarded rates flow into
// the contract window of the load board and into instant quotes without re-keying.
export async function awardRfq(sql: Sql, actor: Actor, id: string, awards: Array<{ laneId: string; carrierOrgId: string }>) {
  const r = await sql.maybe<Row>(`SELECT * FROM freight.rfqs WHERE id = $1 FOR UPDATE`, [id]);
  if (!r || r.org_id !== actor.orgId) throw notFound('RFQ');
  if (effStatus(r) !== 'CLOSED') throw conflict(r.status === 'AWARDED' ? 'ALREADY_AWARDED' : 'RFQ_STILL_OPEN', r.status === 'AWARDED' ? 'This RFQ is already awarded' : 'Close bidding before awarding');
  if (!awards.length) throw badRequest('NO_AWARDS', 'Pick a carrier for at least one lane');
  const lanes = new Map((await sql.query<Row>(`SELECT * FROM freight.rfq_lanes WHERE rfq_id = $1`, [id])).map((l) => [l.id, l]));
  const bids = await sql.query<Row>(`SELECT b.*, o.name AS carrier FROM freight.rfq_bids b JOIN core.orgs o ON o.id = b.org_id WHERE b.rfq_id = $1 AND b.status <> 'WITHDRAWN'`, [id]);
  const byCarrier = new Map<string, Array<{ lane: Row; bid: Row }>>();
  const seenLanes = new Set<string>();
  for (const a of awards) {
    const lane = lanes.get(a.laneId);
    const bid = bids.find((b) => b.lane_id === a.laneId && b.org_id === a.carrierOrgId);
    if (!lane) throw badRequest('UNKNOWN_LANE', 'That lane is not in this RFQ');
    if (!bid) throw badRequest('NO_SUCH_BID', 'That carrier did not bid on this lane');
    if (seenLanes.has(a.laneId)) throw badRequest('DUPLICATE_LANE', 'Award each lane once');
    seenLanes.add(a.laneId);
    byCarrier.set(a.carrierOrgId, [...(byCarrier.get(a.carrierOrgId) ?? []), { lane, bid }]);
  }
  const contracts: Array<{ carrierOrgId: string; contractId: string; lanes: number }> = [];
  for (const [carrierOrgId, items] of byCarrier) {
    const c = await sql.one<{ id: string }>(
      `INSERT INTO freight.contracts (org_id, name, valid_from, valid_to, payment_terms_days, preferred_carriers, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [actor.orgId, `${r.ref} · ${items[0]!.bid.carrier}`, r.valid_from, r.valid_to, r.payment_terms_days, [carrierOrgId], actor.userId],
    );
    for (const { lane, bid } of items) {
      await sql.query(`INSERT INTO freight.contract_lanes (org_id, contract_id, origin_code, dest_code, vehicle_class, rate_minor) VALUES ($1, $2, $3, $4, $5, $6)`, [actor.orgId, c.id, lane.origin_code, lane.dest_code, lane.vehicle_class, bid.rate_minor]);
      await sql.query(`UPDATE freight.rfq_lanes SET awarded_carrier_org_id = $2, awarded_rate_minor = $3, contract_id = $4 WHERE id = $1`, [lane.id, carrierOrgId, bid.rate_minor, c.id]);
      await sql.query(`UPDATE freight.rfq_bids SET status = 'AWARDED', updated_at = now() WHERE id = $1`, [bid.id]);
    }
    contracts.push({ carrierOrgId, contractId: c.id, lanes: items.length });
    await notifyOrg(sql, carrierOrgId, { template: 'rfq.awarded', title: `You won ${items.length} lane(s) on ${r.title}`, body: `${items.map((i) => `${i.lane.origin_code}→${i.lane.dest_code}`).join(', ')} · contract valid ${r.valid_from.toISOString?.().slice(0, 10) ?? r.valid_from} to ${r.valid_to.toISOString?.().slice(0, 10) ?? r.valid_to}`, severity: 'SUCCESS', link: `/rfqs/${id}` });
  }
  // Everyone else hears the outcome with their gap to the winning rate, so they can price better next time.
  const losers = bids.filter((b) => b.status !== 'AWARDED' && !awards.some((a) => a.laneId === b.lane_id && a.carrierOrgId === b.org_id));
  await sql.query(`UPDATE freight.rfq_bids SET status = 'NOT_AWARDED', updated_at = now() WHERE rfq_id = $1 AND status = 'SUBMITTED'`, [id]);
  for (const org of new Set(losers.map((b) => b.org_id))) {
    const gaps = losers.filter((b) => b.org_id === org).map((b) => {
      const won = awards.find((a) => a.laneId === b.lane_id);
      const wb = won && bids.find((x) => x.lane_id === b.lane_id && x.org_id === won.carrierOrgId);
      return wb ? Math.round(((Number(b.rate_minor) - Number(wb.rate_minor)) / Number(wb.rate_minor)) * 100) : null;
    }).filter((g): g is number => g !== null);
    await notifyOrg(sql, org, { template: 'rfq.not_awarded', title: `${r.title}: not awarded this time`, body: gaps.length ? `Your rates were ${gaps.map((g) => (g > 0 ? `${g}% above` : `${-g}% below`)).join(', ')} the winning rate (winners were also scored on on-time record and capacity).` : 'Lanes you bid on were not awarded.', severity: 'INFO', link: `/rfqs/${id}` });
  }
  await sql.query(`UPDATE freight.rfqs SET status = 'AWARDED', awarded_at = now() WHERE id = $1`, [id]);
  await audit(sql, actor, { action: 'rfq.awarded', entityType: 'rfq', entityId: id, orgId: actor.orgId, summary: `${r.ref}: ${awards.length} lane(s) to ${byCarrier.size} carrier(s)` });
  return { contracts };
}

// ---------------------------------------------------------------- QuickPay
export interface QuickPayLimits { perShipperMinor: number; totalMinor: number }
const DEFAULT_LIMITS: QuickPayLimits = { perShipperMinor: 1_000_000_00, totalMinor: 5_000_000_00 }; // ₹10 lakh / ₹50 lakh
// Read outside any transaction (feature flags use their own connection); ops tune it with the 'quickpay' flag config.
export async function quickPayLimits(): Promise<QuickPayLimits> {
  return { ...DEFAULT_LIMITS, ...((await flag<Partial<QuickPayLimits>>('quickpay')).config ?? {}) };
}

// Money the platform has advanced on QuickPay that shippers have not yet paid (off-escrow only).
async function exposure(sql: Sql) {
  const rows = await sql.query<{ shipper_org_id: string; s: string }>(
    `SELECT t.shipper_org_id, sum(p.amount_minor + p.quickpay_fee_minor)::bigint AS s
       FROM ledger.payouts p JOIN exec.trips t ON t.id = p.trip_id
      WHERE p.quickpay_at IS NOT NULL AND p.track = 'OFF_ESCROW_UTR'
        AND NOT EXISTS (SELECT 1 FROM ledger.invoices i WHERE i.trip_id = p.trip_id AND i.kind = 'FREIGHT' AND i.status = 'PAID')
      GROUP BY t.shipper_org_id`,
  );
  const by = new Map(rows.map((r) => [r.shipper_org_id, Number(r.s)]));
  return { by, total: [...by.values()].reduce((a, b) => a + b, 0) };
}

async function quickPayCandidates(sql: Sql, orgId: string, payoutId?: string) {
  return sql.query<Row>(
    `SELECT p.*, t.ref AS trip_ref, t.shipper_org_id, so.name AS shipper, so.kyc_status AS shipper_kyc, so.trust_score AS shipper_trust,
            (SELECT i.due_at FROM ledger.invoices i WHERE i.trip_id = p.trip_id AND i.kind = 'FREIGHT' AND i.status <> 'CANCELLED' ORDER BY i.issued_at DESC LIMIT 1) AS shipper_due_at,
            EXISTS (SELECT 1 FROM risk.disputes d WHERE d.trip_id = p.trip_id AND d.status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO')) AS disputed
       FROM ledger.payouts p JOIN exec.trips t ON t.id = p.trip_id JOIN core.orgs so ON so.id = t.shipper_org_id
      WHERE p.org_id = $1 AND p.trip_id IS NOT NULL AND p.quickpay_at IS NULL AND p.status IN ('PENDING','ON_HOLD')
        AND (p.status = 'PENDING' OR p.hold_reason = 'AWAITING_SHIPPER_UTR') ${payoutId ? 'AND p.id = $2' : ''}
      ORDER BY p.created_at ${payoutId ? 'FOR UPDATE OF p' : ''}`,
    payoutId ? [orgId, payoutId] : [orgId],
  );
}

function offer(p: Row, exp: { by: Map<string, number>; total: number }, limits: QuickPayLimits) {
  const amount = Number(p.amount_minor);
  const escrow = p.track === 'PA_ESCROW';
  const standardAt = escrow ? new Date(new Date(p.created_at).getTime() + 20 * 3_600_000) : p.shipper_due_at ? new Date(p.shipper_due_at) : new Date(Date.now() + 30 * DAY);
  const daysToDue = Math.max(0, Math.ceil((standardAt.getTime() - Date.now()) / DAY));
  const q = quickPayQuote(amount, escrow ? 'PA_ESCROW' : 'OFF_ESCROW_UTR', daysToDue);
  let blocked: string | null = null;
  if (p.disputed) blocked = 'A dispute is open on this trip';
  else if (!escrow && p.shipper_kyc !== 'VERIFIED') blocked = 'The shipper is not KYC-verified yet';
  else if (!escrow && (exp.by.get(p.shipper_org_id) ?? 0) + amount > limits.perShipperMinor) blocked = 'QuickPay limit for this shipper is used up; try again after they pay';
  else if (!escrow && exp.total + amount > limits.totalMinor) blocked = 'QuickPay is fully used today; try again later';
  return { payoutId: p.id, tripId: p.trip_id, tripRef: p.trip_ref, shipper: p.shipper, track: p.track, amountMinor: amount, standardAt, daysToDue, ...q, blocked };
}

export async function quickPayOffers(sql: Sql, actor: Actor, limits: QuickPayLimits) {
  const exp = await exposure(sql);
  const rows = await quickPayCandidates(sql, actor.orgId);
  const used = await sql.query<Row>(`SELECT p.id, p.amount_minor, p.quickpay_fee_minor, p.quickpay_at, p.status, p.utr, t.ref AS trip_ref FROM ledger.payouts p LEFT JOIN exec.trips t ON t.id = p.trip_id WHERE p.org_id = $1 AND p.quickpay_at IS NOT NULL ORDER BY p.quickpay_at DESC LIMIT 20`, [actor.orgId]);
  return {
    offers: rows.map((p) => offer(p, exp, limits)),
    history: used.map((u) => ({ payoutId: u.id, tripRef: u.trip_ref, receivedMinor: Number(u.amount_minor), feeMinor: Number(u.quickpay_fee_minor), at: u.quickpay_at, status: u.status, utr: u.utr })),
  };
}

export async function acceptQuickPay(sql: Sql, actor: Actor, payoutId: string, expectedFeeMinor: number, limits: QuickPayLimits) {
  const [p] = await quickPayCandidates(sql, actor.orgId, payoutId);
  if (!p) throw notFound('Payout');
  const o = offer(p, await exposure(sql), limits);
  if (o.blocked) throw conflict('QUICKPAY_UNAVAILABLE', o.blocked);
  if (o.feeMinor !== expectedFeeMinor) throw new AppError(409, 'QUOTE_CHANGED', 'The fee changed since you looked. Check the new amount and try again.');
  const escrow = p.track === 'PA_ESCROW';
  // The fee is an early-payment discount on the carrier's payable, earned by the platform.
  await postEntry(sql, {
    track: p.track,
    kind: 'QUICKPAY_FEE',
    description: `QuickPay fee ${o.rateBps / 100}% on ${p.trip_ref}`,
    tripId: p.trip_id,
    idempotencyKey: `quickpay:${p.id}`,
    postings: escrow
      ? [{ code: ACC.carrierPayable(actor.orgId), direction: 'D', amountMinor: o.feeMinor }, { code: ACC.paCommission, direction: 'C', amountMinor: o.feeMinor }]
      : [{ code: ACC.offCarrierPayable(actor.orgId), direction: 'D', amountMinor: o.feeMinor }, { code: ACC.offFeeRevenue, direction: 'C', amountMinor: o.feeMinor }],
  });
  await sql.query(`UPDATE ledger.payouts SET amount_minor = $2, quickpay_fee_minor = $3, quickpay_at = now(), status = 'PENDING', hold_reason = NULL WHERE id = $1`, [p.id, o.receiveMinor, o.feeMinor]);
  await enqueue(sql, 'payout.process', {}, { dedupeKey: 'payout-run' });
  await audit(sql, actor, { action: 'quickpay.accepted', entityType: 'payout', entityId: p.id, orgId: actor.orgId, summary: `${p.trip_ref}: ₹${Math.round(o.receiveMinor / 100)} now, fee ₹${Math.round(o.feeMinor / 100)}` });
  return { payoutId: p.id, receiveMinor: o.receiveMinor, feeMinor: o.feeMinor };
}
