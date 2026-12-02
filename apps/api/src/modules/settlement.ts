// Settlement, payouts, advances, disputes and reconciliation (Division 15 + Dispute Resolution Ω + Reconciliation Ω).
//
// PA_ESCROW life-cycle for one trip:
//   capture     Dr @escrow:pa_omnibus            / Cr @escrow:trip:<t>:held                      (shipper pays into escrow)
//   settle      Dr @escrow:trip:<t>:held         / Cr carrier payable, TDS, GST (net of ITC), advance recovery, commission
//   stage       Dr @carrier:<c>:pa_payable       / Cr @carrier:<c>:pa_payout_pending
//   paid        Dr @carrier:<c>:pa_payout_pending / Cr @escrow:pa_omnibus                         (money leaves escrow)
// Advances live on their own track; recovery is two same-track entries linked by transfer_ref (zero commingling).

import { financialYear, type SettlementTrack, type TripState } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { flag } from '../platform/bootstrap.ts';
import { emit, on } from '../platform/events.ts';
import { enqueue, registerJob } from '../platform/jobs.ts';
import { notify, notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { ACC, balance, postEntry } from './ledger.ts';
import { computeGst, computeTds, isInterstate, TAX_RULES } from './tax.ts';
import { carrierTaxProfile } from './freight.ts';
import { participants, transitionTrip, tripEvent, type TripRow } from './exec.ts';
import { ref } from '@fleetmatch/shared';

// ---------------------------------------------------------------- amounts
interface LegTotals {
  envelopeId: string;
  payerOrgId: string;
  payeeOrgId: string;
  baseMinor: number;
  amendmentsMinor: number;
  taxableMinor: number;
  gstRegime: string;
  gstMode: string;
  gstMinor: number;
  reverseChargeMinor: number;
  totalMinor: number;
}

async function legTotals(sql: Sql, trip: TripRow, leg: 'SHIPPER_PLATFORM' | 'PLATFORM_CARRIER'): Promise<LegTotals | null> {
  const env = await sql.maybe<{ id: string; payer_org_id: string; payee_org_id: string; amount_minor: number; gst_regime: string }>(`SELECT * FROM freight.envelopes WHERE trip_id = $1 AND leg = $2`, [trip.id, leg]);
  if (!env) return null;
  const am = await sql.one<{ s: number }>(`SELECT coalesce(sum(amount_minor), 0)::bigint AS s FROM freight.envelope_amendments WHERE envelope_id = $1 AND status = 'APPROVED'`, [env.id]);
  const taxable = Math.max(0, Number(env.amount_minor) + Number(am.s));
  const gst = computeGst(taxable, env.gst_regime as never, isInterstate(trip.load.origin.state, trip.load.destination.state));
  return { envelopeId: env.id, payerOrgId: env.payer_org_id, payeeOrgId: env.payee_org_id, baseMinor: Number(env.amount_minor), amendmentsMinor: Number(am.s), taxableMinor: taxable, gstRegime: env.gst_regime, gstMode: gst.mode, gstMinor: gst.chargedMinor, reverseChargeMinor: gst.reverseChargeMinor, totalMinor: taxable + gst.chargedMinor };
}

async function nextNumber(sql: Sql, series: string): Promise<string> {
  const fy = financialYear();
  const key = `${series}/${fy}`;
  const r = await sql.one<{ value: number }>(`INSERT INTO core.counters (series, value) VALUES ($1, 1) ON CONFLICT (series) DO UPDATE SET value = core.counters.value + 1 RETURNING value`, [key]);
  return `FM/${series}/${fy}/${String(r.value).padStart(6, '0')}`;
}

// ---------------------------------------------------------------- escrow collection (INFLIGHT pattern)
registerJob('payment.collect', async (p) => {
  const tripId = String(p.tripId);
  const topUp = Boolean(p.topUp);
  const pending = await S.db.system(async (sql) => {
    const t = await sql.maybe<TripRow & { shipper_org_id: string }>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    if (!t) return null;
    const totals = await legTotals(sql, t, 'SHIPPER_PLATFORM');
    if (!totals) return null;
    const held = await balance(sql, ACC.tripHeld(tripId));
    const due = totals.totalMinor - held;
    if (due <= 0) return null;
    if (!topUp) {
      const existing = await sql.maybe(`SELECT 1 FROM ledger.payments WHERE trip_id = $1 AND status IN ('CREATED','CAPTURED')`, [tripId]);
      if (existing) return null;
    }
    const pay = await sql.one<{ id: string }>(`INSERT INTO ledger.payments (org_id, trip_id, shipment_id, track, amount_minor, method, status) VALUES ($1, $2, $3, 'PA_ESCROW', $4, 'UPI_AUTOPAY', 'CREATED') RETURNING id`, [t.shipper_org_id, tripId, t.shipment_id, due]);
    return { paymentId: pay.id, amount: due, shipperOrgId: t.shipper_org_id, ref: t.ref };
  });
  if (!pending) return;
  const r = await S.adapters.payments.createCollection({ reference: pending.paymentId, amountMinor: pending.amount, currency: 'INR', payerOrgId: pending.shipperOrgId });
  if (r.status === 'CAPTURED') await capturePayment(pending.paymentId, r.providerOrderId, r.providerPaymentId ?? null);
});

export async function capturePayment(paymentId: string, providerOrderId: string, providerPaymentId: string | null) {
  await S.db.system(async (sql) => {
    const pay = await sql.maybe<{ id: string; trip_id: string; org_id: string; amount_minor: number; status: string }>(`SELECT * FROM ledger.payments WHERE id = $1 FOR UPDATE`, [paymentId]);
    if (!pay || pay.status === 'CAPTURED') return;
    const entry = await postEntry(sql, {
      track: 'PA_ESCROW',
      kind: 'ESCROW_CAPTURE',
      description: 'Shipper payment captured into PA escrow',
      tripId: pay.trip_id,
      idempotencyKey: `capture:${paymentId}`,
      externalRef: providerOrderId,
      postings: [
        { code: ACC.escrowOmnibus, direction: 'D', amountMinor: Number(pay.amount_minor) },
        { code: ACC.tripHeld(pay.trip_id), direction: 'C', amountMinor: Number(pay.amount_minor) },
      ],
    });
    await sql.query(`UPDATE ledger.payments SET status = 'CAPTURED', provider_order_id = $2, provider_payment_id = $3, entry_id = $4, captured_at = now() WHERE id = $1`, [paymentId, providerOrderId, providerPaymentId, entry.id]);
    await tripEvent(sql, pay.trip_id, { kind: 'NOTE', title: 'Freight payment secured in RBI-regulated escrow', actorType: 'SYSTEM' });
    await notify(sql, { orgId: pay.org_id, template: 'payment.captured', title: 'Payment secured in escrow', body: `₹${Math.round(Number(pay.amount_minor) / 100).toLocaleString('en-IN')} held until proof of delivery.`, severity: 'SUCCESS', link: `/trips/${pay.trip_id}` });
  });
}

// ---------------------------------------------------------------- invoices + 3-way audit
on('trip.state_changed', 'settlement.on_delivery', async (evt) => {
  const to = evt.payload.to as TripState;
  if (['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'CANCELLED_ABORTED'].includes(to)) {
    await S.db.system((sql) => enqueue(sql, 'settlement.invoice', { tripId: evt.payload.tripId }, { dedupeKey: `invoice:${evt.payload.tripId}` }));
  }
  if (to === 'CANCELLED') await S.db.system((sql) => enqueue(sql, 'settlement.cancelled', { tripId: evt.payload.tripId }, { dedupeKey: `cancel-close:${evt.payload.tripId}` }));
  if (to === 'AUDITED_3WAY') await S.db.system((sql) => enqueue(sql, 'settlement.settle', { tripId: evt.payload.tripId }, { dedupeKey: `settle:${evt.payload.tripId}` }));
});

registerJob('settlement.invoice', async (p) => {
  await S.db.system(async (sql) => {
    const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [p.tripId]);
    if (t.state === 'CANCELLED_ABORTED') {
      // Partial distance: the stranded carrier is paid for the verified share of the run.
      const env = await sql.maybe<{ id: string; payer_org_id: string; payee_org_id: string; amount_minor: number }>(`SELECT * FROM freight.envelopes WHERE trip_id = $1 AND leg = 'PLATFORM_CARRIER'`, [t.id]);
      const done = await sql.maybe(`SELECT 1 FROM freight.envelope_amendments WHERE trip_id = $1 AND kind = 'EXTRA_KM'`, [t.id]);
      if (env && !done) {
        const share = Math.min(1, Math.max(0, Number(t.progress_pct) / 100));
        const deduction = -Math.round(Number(env.amount_minor) * (1 - share));
        await sql.query(`INSERT INTO freight.envelope_amendments (envelope_id, trip_id, payer_org_id, payee_org_id, kind, amount_minor, reason, status, proposed_by_org_id, decided_at) VALUES ($1, $2, $3, $4, 'EXTRA_KM', $5, $6, 'APPROVED', $3, now())`, [env.id, t.id, env.payer_org_id, env.payee_org_id, deduction, `Aborted at ${share * 100}% of the route: pro-rata payout`]);
      }
    }
    await issueTripInvoices(sql, t);
  });
  await runAudit(String(p.tripId), null);
});

export async function issueTripInvoices(sql: Sql, t: TripRow) {
  const existing = await sql.query<{ kind: string }>(`SELECT kind FROM ledger.invoices WHERE trip_id = $1 AND kind IN ('FREIGHT','CARRIER_BILL') AND status <> 'CANCELLED'`, [t.id]);
  const has = new Set(existing.map((e) => e.kind));
  const shipper = await legTotals(sql, t, 'SHIPPER_PLATFORM');
  const carrier = await legTotals(sql, t, 'PLATFORM_CARRIER');
  if (shipper && !has.has('FREIGHT')) {
    const gst = computeGst(shipper.taxableMinor, shipper.gstRegime as never, isInterstate(t.load.origin.state, t.load.destination.state));
    await sql.query(
      `INSERT INTO ledger.invoices (number, kind, issuer_org_id, recipient_org_id, trip_id, shipment_id, envelope_id, taxable_minor, gst_regime, gst_rate_bps, igst_minor, cgst_minor, sgst_minor, reverse_charge, total_minor, place_of_supply, irn_exempt, tax_snapshot_code, lines, due_at)
       VALUES ($1, 'FREIGHT', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now() + interval '15 days')`,
      [await nextNumber(sql, 'F'), shipper.payeeOrgId, shipper.payerOrgId, t.id, t.shipment_id, shipper.envelopeId, shipper.taxableMinor, gst.mode, gst.rateBps, gst.igstMinor, gst.cgstMinor, gst.sgstMinor, gst.reverseCharge, shipper.totalMinor, t.load.destination.state ?? null, gst.irnExempt, TAX_RULES.code,
        JSON.stringify([{ description: `Freight ${t.load.origin.name} → ${t.load.destination.name} (${t.ref})`, sac: '996511', amountMinor: shipper.baseMinor }, ...(shipper.amendmentsMinor ? [{ description: 'Approved adjustments', amountMinor: shipper.amendmentsMinor }] : [])])],
    );
  }
  if (carrier && !has.has('CARRIER_BILL')) {
    const profile = await carrierTaxProfile(sql, carrier.payeeOrgId);
    const acc = await sql.maybe<{ total_minor: number }>(`SELECT total_minor FROM compliance.tds_accumulators WHERE payer_org_id = $1 AND payee_org_id = $2 AND fy = $3`, [S.platformOrgId, carrier.payeeOrgId, financialYear()]);
    const tds = computeTds(carrier.taxableMinor, profile, Number(acc?.total_minor ?? 0));
    const gst = computeGst(carrier.taxableMinor, carrier.gstRegime as never, isInterstate(t.load.origin.state, t.load.destination.state));
    await sql.query(
      `INSERT INTO ledger.invoices (number, kind, issuer_org_id, recipient_org_id, trip_id, shipment_id, envelope_id, taxable_minor, gst_regime, gst_rate_bps, igst_minor, cgst_minor, sgst_minor, reverse_charge, total_minor, tds_section, tds_minor, place_of_supply, irn_exempt, tax_snapshot_code, lines, due_at)
       VALUES ($1, 'CARRIER_BILL', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, true, $18, $19, now() + interval '2 days')`,
      [await nextNumber(sql, 'CB'), carrier.payeeOrgId, carrier.payerOrgId, t.id, t.shipment_id, carrier.envelopeId, carrier.taxableMinor, gst.mode, gst.rateBps, gst.igstMinor, gst.cgstMinor, gst.sgstMinor, gst.reverseCharge, carrier.totalMinor, tds.section, tds.tdsMinor, t.load.destination.state ?? null, TAX_RULES.code,
        JSON.stringify([{ description: `Road transport ${t.load.origin.name} → ${t.load.destination.name} (${t.ref}) · self-billed on carrier's behalf`, sac: '996511', amountMinor: carrier.baseMinor }, ...(carrier.amendmentsMinor ? [{ description: 'Approved adjustments', amountMinor: carrier.amendmentsMinor }] : [])])],
    );
  }
  await emit(sql, { type: 'invoice.issued', aggregateType: 'trip', aggregateId: t.id, orgIds: [t.shipper_org_id, t.carrier_org_id], payload: { tripId: t.id } });
}

// Rate (contract envelope) × Proof (evidence grade) × Invoice (tax-correct document) must all agree (P4).
export async function runAudit(tripId: string, override: { actor: Actor; note: string } | null): Promise<{ result: string; details: Record<string, unknown> }> {
  return S.db.system(async (sql) => {
    const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [tripId]);
    if (!['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'CANCELLED_ABORTED', 'DISPUTED_HOLD'].includes(t.state)) return { result: 'SKIPPED', details: { state: t.state } };
    const openDispute = await sql.maybe(`SELECT 1 FROM risk.disputes WHERE trip_id = $1 AND status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO')`, [tripId]);
    if (openDispute) return { result: 'HELD', details: { reason: 'OPEN_DISPUTE' } };
    const shipper = await legTotals(sql, t, 'SHIPPER_PLATFORM');
    const carrier = await legTotals(sql, t, 'PLATFORM_CARRIER');
    const inv = await sql.query<{ kind: string; taxable_minor: number; total_minor: number; igst_minor: number; cgst_minor: number; sgst_minor: number; tax_snapshot_code: string | null }>(`SELECT kind, taxable_minor, total_minor, igst_minor, cgst_minor, sgst_minor, tax_snapshot_code FROM ledger.invoices WHERE trip_id = $1 AND kind IN ('FREIGHT','CARRIER_BILL') AND status <> 'CANCELLED'`, [tripId]);
    const fi = inv.find((i) => i.kind === 'FREIGHT');
    const ci = inv.find((i) => i.kind === 'CARRIER_BILL');
    const rateOk = !!shipper && !!carrier && !!fi && !!ci && Number(fi.taxable_minor) === shipper.taxableMinor && Number(ci.taxable_minor) === carrier.taxableMinor;
    const invoiceOk = inv.length === 2 && inv.every((i) => Number(i.total_minor) === Number(i.taxable_minor) + Number(i.igst_minor) + Number(i.cgst_minor) + Number(i.sgst_minor) && !!i.tax_snapshot_code);
    const grade = t.pod_grade ?? 'E0';
    const agedE3 = grade === 'E3' && t.delivered_at && Date.now() - new Date(t.delivered_at).getTime() > 72 * 3_600_000;
    let proofOk = ['E4', 'E5'].includes(grade) || t.state === 'CANCELLED_ABORTED';
    let result: 'PASS' | 'FAIL' | 'OVERRIDE' = 'FAIL';
    const details: Record<string, unknown> = { rateOk, proofOk, invoiceOk, podGrade: grade, shipperTaxable: shipper?.taxableMinor, carrierTaxable: carrier?.taxableMinor };
    if (rateOk && invoiceOk && proofOk) result = 'PASS';
    else if (rateOk && invoiceOk && (override || agedE3)) {
      // Documented E3 release: consignee did not respond within 72 h, or Ops reviewed the evidence.
      proofOk = true;
      result = 'OVERRIDE';
      details.override = override ? { by: override.actor.name, note: override.note } : { reason: 'Consignee non-response > 72 h with E3 paper proof' };
    }
    await sql.query(`INSERT INTO ledger.audits (trip_id, rate_ok, proof_ok, invoice_ok, result, details, audited_by) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (trip_id) DO UPDATE SET rate_ok = EXCLUDED.rate_ok, proof_ok = EXCLUDED.proof_ok, invoice_ok = EXCLUDED.invoice_ok, result = EXCLUDED.result, details = EXCLUDED.details, audited_by = EXCLUDED.audited_by, audited_at = now()`, [tripId, rateOk, proofOk, invoiceOk, result, JSON.stringify(details), override?.actor.userId ?? null]);
    if (result !== 'FAIL') {
      await transitionTrip(sql, tripId, 'AUDITED_3WAY', { actorType: override ? 'OPS' : 'SYSTEM', actor: override?.actor ?? null, reason: `3-way audit ${result}`, detail: details });
    } else if (!rateOk || !invoiceOk) {
      await notifyOrg(sql, S.platformOrgId, { template: 'audit.failed', title: `${t.ref}: 3-way audit mismatch`, body: JSON.stringify(details), severity: 'WARNING', link: `/ops/finance` });
    }
    return { result, details };
  });
}

// ---------------------------------------------------------------- settlement split
registerJob('settlement.settle', async (p) => {
  const tripId = String(p.tripId);
  const needTopUp = await S.db.system(async (sql) => {
    const t = await sql.one<TripRow & { shipment_id: string }>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [tripId]);
    if (t.state !== 'AUDITED_3WAY') return false;
    const ship = await sql.one<{ settlement_track: SettlementTrack }>(`SELECT settlement_track FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
    const shipper = (await legTotals(sql, t, 'SHIPPER_PLATFORM'))!;
    const carrier = (await legTotals(sql, t, 'PLATFORM_CARRIER'))!;
    const ci = await sql.one<{ tds_minor: number; tds_section: string }>(`SELECT tds_minor, tds_section FROM ledger.invoices WHERE trip_id = $1 AND kind = 'CARRIER_BILL' AND status <> 'CANCELLED'`, [tripId]);
    const tds = Number(ci.tds_minor);
    const advances = await sql.query<{ id: string; amount_minor: number }>(`SELECT id, amount_minor FROM ledger.advances WHERE trip_id = $1 AND status = 'DISBURSED'`, [tripId]);
    const advTotal = advances.reduce((s, a) => s + Number(a.amount_minor), 0);
    const carrierNet = carrier.totalMinor - tds - advTotal;
    if (carrierNet < 0) throw new AppError(409, 'ADVANCE_EXCEEDS_PAYOUT', 'Advances exceed the carrier payout; manual recovery required');
    const commission = shipper.taxableMinor - carrier.taxableMinor;
    const gstNet = shipper.gstMinor - carrier.gstMinor;
    if (commission < 0 || gstNet < 0) throw new AppError(409, 'NEGATIVE_MARGIN', 'Settlement would be loss-making; finance review required (P12)');

    if (ship.settlement_track === 'PA_ESCROW') {
      const held = await balance(sql, ACC.tripHeld(tripId));
      if (held < shipper.totalMinor) {
        await enqueue(sql, 'payment.collect', { tripId, topUp: true }, { dedupeKey: `topup:${tripId}` });
        return true;
      }
      const refund = held - shipper.totalMinor;
      await postEntry(sql, {
        track: 'PA_ESCROW',
        kind: 'SETTLEMENT_SPLIT',
        description: `Settlement ${t.ref}: carrier, TDS, GST (net of ITC), advance recovery, platform commission`,
        tripId,
        idempotencyKey: `settle:${tripId}`,
        taxSnapshotCode: TAX_RULES.code,
        postings: [
          { code: ACC.tripHeld(tripId), direction: 'D', amountMinor: held },
          { code: ACC.carrierPayable(t.carrier_org_id), direction: 'C', amountMinor: carrierNet },
          { code: ACC.paTds, direction: 'C', amountMinor: tds },
          { code: ACC.paGst, direction: 'C', amountMinor: gstNet },
          { code: ACC.paAdvanceRecovery, direction: 'C', amountMinor: advTotal },
          { code: ACC.paCommission, direction: 'C', amountMinor: commission },
          { code: ACC.shipperRefund(t.shipper_org_id), direction: 'C', amountMinor: refund },
        ],
      });
      if (refund > 0) await sql.query(`INSERT INTO ledger.payouts (org_id, trip_id, track, amount_minor, status) VALUES ($1, $2, 'PA_ESCROW', $3, 'PENDING')`, [t.shipper_org_id, tripId, refund]);
      await sql.query(`UPDATE ledger.invoices SET status = 'PAID', paid_at = now() WHERE trip_id = $1 AND kind = 'FREIGHT'`, [tripId]);
    } else {
      await postEntry(sql, {
        track: 'OFF_ESCROW_UTR',
        kind: 'OFF_ESCROW_ACCRUAL',
        description: `Off-escrow accrual ${t.ref}`,
        tripId,
        idempotencyKey: `settle:${tripId}`,
        taxSnapshotCode: TAX_RULES.code,
        postings: [
          { code: ACC.offShipperReceivable(t.shipper_org_id), direction: 'D', amountMinor: shipper.totalMinor },
          { code: ACC.offCarrierPayable(t.carrier_org_id), direction: 'C', amountMinor: carrierNet + advTotal },
          { code: ACC.offTds, direction: 'C', amountMinor: tds },
          { code: ACC.offGst, direction: 'C', amountMinor: gstNet },
          { code: ACC.offFeeRevenue, direction: 'C', amountMinor: commission },
        ],
      });
    }
    // Advance recovery: two same-track entries linked by a transfer reference (DEC-004).
    if (advTotal > 0) {
      const transferRef = `ADVREC-${tripId.slice(0, 8)}`;
      if (ship.settlement_track === 'OFF_ESCROW_UTR') {
        await postEntry(sql, { track: 'OFF_ESCROW_UTR', kind: 'ADVANCE_RECOVERY_MEMO', description: 'Advance recovered from off-escrow carrier payable', tripId, idempotencyKey: `advrec-off:${tripId}`, transferRef, postings: [{ code: ACC.offCarrierPayable(t.carrier_org_id), direction: 'D', amountMinor: advTotal }, { code: ACC.offCurrent, direction: 'C', amountMinor: advTotal }] });
      }
      await postEntry(sql, { track: 'WORKING_CAPITAL_ADVANCE', kind: 'ADVANCE_RECOVERY', description: 'Trip advance recovered at settlement', tripId, idempotencyKey: `advrec:${tripId}`, transferRef, postings: [{ code: ACC.advPool, direction: 'D', amountMinor: advTotal }, { code: ACC.advTrip(tripId), direction: 'C', amountMinor: advTotal }] });
      await sql.query(`UPDATE ledger.advances SET status = 'RECOVERED', recovered_at = now(), recovery_ref = $2 WHERE trip_id = $1 AND status = 'DISBURSED'`, [tripId, transferRef]);
      if (ship.settlement_track === 'PA_ESCROW') await enqueue(sql, 'treasury.transfer', { purpose: 'ADVANCE_RECOVERY', tripId, amountMinor: advTotal, transferRef });
    }
    await sql.query(
      `INSERT INTO compliance.tds_accumulators (payer_org_id, payee_org_id, fy, total_minor) VALUES ($1, $2, $3, $4)
       ON CONFLICT (payer_org_id, payee_org_id, fy) DO UPDATE SET total_minor = compliance.tds_accumulators.total_minor + EXCLUDED.total_minor, updated_at = now()`,
      [S.platformOrgId, t.carrier_org_id, financialYear(), carrier.taxableMinor],
    );
    if (carrierNet > 0) await sql.query(`INSERT INTO ledger.payouts (org_id, trip_id, track, amount_minor, status) VALUES ($1, $2, $3, $4, 'PENDING')`, [t.carrier_org_id, tripId, ship.settlement_track, carrierNet]);
    await tripEvent(sql, tripId, { kind: 'NOTE', title: `Settlement posted · carrier net ₹${Math.round(carrierNet / 100).toLocaleString('en-IN')} queued for payout`, actorType: 'SYSTEM' });
    await emit(sql, { type: 'settlement.completed', aggregateType: 'trip', aggregateId: tripId, orgIds: [t.shipper_org_id, t.carrier_org_id], payload: { tripId } });
    await enqueue(sql, 'payout.process', {}, { dedupeKey: 'payout-run' });
    return false;
  });
  if (needTopUp) await S.db.system((sql) => enqueue(sql, 'settlement.settle', { tripId }, { runAt: new Date(Date.now() + 30_000), dedupeKey: `settle-retry:${tripId}` }));
});

// Pre-pickup cancellation close-out: refund escrow minus the disclosed cancellation fee; compensate the carrier.
registerJob('settlement.cancelled', async (p) => {
  const tripId = String(p.tripId);
  await S.db.system(async (sql) => {
    const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    const held = await balance(sql, ACC.tripHeld(tripId));
    if (held <= 0) return;
    const fee = await sql.one<{ s: number }>(`SELECT coalesce(sum(amount_minor), 0)::bigint AS s FROM freight.envelope_amendments a JOIN freight.envelopes e ON e.id = a.envelope_id WHERE a.trip_id = $1 AND e.leg = 'SHIPPER_PLATFORM' AND a.status = 'APPROVED'`, [tripId]);
    const tonu = await sql.one<{ s: number }>(`SELECT coalesce(sum(amount_minor), 0)::bigint AS s FROM freight.envelope_amendments a JOIN freight.envelopes e ON e.id = a.envelope_id WHERE a.trip_id = $1 AND e.leg = 'PLATFORM_CARRIER' AND a.status = 'APPROVED'`, [tripId]);
    const feeAmt = Math.min(held, Math.max(0, Number(fee.s)));
    const carrierAmt = Math.min(feeAmt, Math.max(0, Number(tonu.s)));
    await postEntry(sql, {
      track: 'PA_ESCROW', kind: 'CANCELLATION_CLOSE', description: `Cancellation close-out ${t.ref}`, tripId, idempotencyKey: `cancel-close:${tripId}`,
      postings: [
        { code: ACC.tripHeld(tripId), direction: 'D', amountMinor: held },
        { code: ACC.shipperRefund(t.shipper_org_id), direction: 'C', amountMinor: held - feeAmt },
        { code: ACC.carrierPayable(t.carrier_org_id), direction: 'C', amountMinor: carrierAmt },
        { code: ACC.paCommission, direction: 'C', amountMinor: feeAmt - carrierAmt },
      ],
    });
    if (held - feeAmt > 0) await sql.query(`INSERT INTO ledger.payouts (org_id, trip_id, track, amount_minor, status) VALUES ($1, $2, 'PA_ESCROW', $3, 'PENDING')`, [t.shipper_org_id, tripId, held - feeAmt]);
    if (carrierAmt > 0) await sql.query(`INSERT INTO ledger.payouts (org_id, trip_id, track, amount_minor, status) VALUES ($1, $2, 'PA_ESCROW', $3, 'PENDING')`, [t.carrier_org_id, tripId, carrierAmt]);
    await enqueue(sql, 'payout.process', {}, { dedupeKey: 'payout-run' });
  });
});

// ---------------------------------------------------------------- payouts (P4: approvals + BEC lock)
async function payoutHoldReason(sql: Sql, payout: { org_id: string; trip_id: string | null; track: string; quickpay_at?: Date | null }): Promise<{ reason: string | null; account: { id: string; holder_name: string; ifsc: string | null; account_last4: string | null; vpa: string | null } | null }> {
  if (payout.trip_id) {
    const d = await sql.maybe(`SELECT 1 FROM risk.disputes WHERE trip_id = $1 AND status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO')`, [payout.trip_id]);
    if (d) return { reason: 'DISPUTE_HOLD', account: null };
  }
  // Off-escrow: the platform pays the carrier only after the shipper's UTR is matched (no unfunded exposure),
  // unless the carrier took QuickPay — then the platform funds it within its QuickPay exposure limits.
  if (payout.track === 'OFF_ESCROW_UTR' && payout.trip_id && !payout.quickpay_at) {
    const inv = await sql.maybe<{ status: string }>(`SELECT status FROM ledger.invoices WHERE trip_id = $1 AND kind = 'FREIGHT' AND status <> 'CANCELLED' ORDER BY issued_at DESC LIMIT 1`, [payout.trip_id]);
    if (!inv || inv.status !== 'PAID') return { reason: 'AWAITING_SHIPPER_UTR', account: null };
  }
  // Shipper refunds return to the original payment source (RBI PA rules), so no payee account is involved.
  if (!(await isCarrier(sql, payout.org_id))) return { reason: null, account: { id: '', holder_name: 'Original payment source', ifsc: null, account_last4: null, vpa: null } };
  const acc = await sql.maybe<{ id: string; holder_name: string; ifsc: string | null; account_last4: string | null; vpa: string | null; status: string; cooldown_until: Date; approved_at: Date | null; penny_drop_status: string }>(
    `SELECT * FROM ledger.payee_accounts WHERE org_id = $1 AND is_primary AND status <> 'DISABLED' ORDER BY created_at DESC LIMIT 1`,
    [payout.org_id],
  );
  if (!acc) return { reason: 'NO_PAYEE_ACCOUNT', account: null };
  if (new Date(acc.cooldown_until).getTime() > Date.now()) return { reason: 'PAYEE_BANK_COOLDOWN_LOCK', account: null };
  if (!acc.approved_at || acc.status !== 'ACTIVE') return { reason: 'PAYEE_APPROVAL_PENDING', account: null };
  if (acc.penny_drop_status !== 'VERIFIED') return { reason: 'PENNY_DROP_UNVERIFIED', account: null };
  if (payout.track === 'PA_ESCROW') {
    const org = await sql.one<{ type: string; settings: Record<string, unknown> }>(`SELECT type, settings FROM core.orgs WHERE id = $1`, [payout.org_id]);
    if (org.type === 'CARRIER' && !org.settings?.paKycVerified) return { reason: 'PA_KYC_PENDING', account: null };
  }
  return { reason: null, account: acc };
}

export async function processPayouts(): Promise<number> {
  const instant = await flag('instant_settlement');
  const candidates = await S.db.system(async (sql) => {
    const rows = await sql.query<{ id: string; org_id: string; trip_id: string | null; track: SettlementTrack; amount_minor: number; created_at: Date; status: string; quickpay_at: Date | null }>(
      `SELECT * FROM ledger.payouts WHERE status IN ('PENDING','ON_HOLD') ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED`,
    );
    const ready: Array<{ id: string; org_id: string; trip_id: string | null; track: SettlementTrack; amount: number; account: NonNullable<Awaited<ReturnType<typeof payoutHoldReason>>['account']> }> = [];
    for (const p of rows) {
      // T+1 batching unless the instant-settlement flag is on or the carrier took QuickPay.
      if (!instant.enabled && !p.quickpay_at && Date.now() - new Date(p.created_at).getTime() < 20 * 3_600_000) continue;
      const { reason, account } = await payoutHoldReason(sql, p);
      if (reason) {
        if (p.status !== 'ON_HOLD') await sql.query(`UPDATE ledger.payouts SET status = 'ON_HOLD', hold_reason = $2 WHERE id = $1`, [p.id, reason]);
        else await sql.query(`UPDATE ledger.payouts SET hold_reason = $2 WHERE id = $1`, [p.id, reason]);
        continue;
      }
      const carrier = await isCarrier(sql, p.org_id);
      let stageId: string | null = null;
      if (carrier) {
        // Refunds skip staging: they leave escrow straight from the refund-payable account.
        const stage = await postEntry(sql, {
          track: p.track,
          kind: 'PAYOUT_STAGE',
          description: 'Payout staged for bank transfer',
          tripId: p.trip_id,
          idempotencyKey: `stage:${p.id}`,
          postings: p.track === 'PA_ESCROW'
            ? [{ code: ACC.carrierPayable(p.org_id), direction: 'D', amountMinor: Number(p.amount_minor) }, { code: ACC.carrierPayoutPending(p.org_id), direction: 'C', amountMinor: Number(p.amount_minor) }]
            : [{ code: ACC.offCarrierPayable(p.org_id), direction: 'D', amountMinor: Number(p.amount_minor) }, { code: ACC.offCurrent, direction: 'C', amountMinor: Number(p.amount_minor) }],
        });
        stageId = stage.id;
      }
      await sql.query(`UPDATE ledger.payouts SET status = 'BATCHED', hold_reason = NULL, payee_account_id = $2, entry_id = $3 WHERE id = $1`, [p.id, account!.id || null, stageId]);
      ready.push({ id: p.id, org_id: p.org_id, trip_id: p.trip_id, track: p.track, amount: Number(p.amount_minor), account: account! });
    }
    return ready;
  });
  for (const p of candidates) {
    const r = await S.adapters.payments.payout({ reference: p.id, amountMinor: p.amount, currency: 'INR', beneficiary: { holderName: p.account.holder_name, ifsc: p.account.ifsc, accountLast4: p.account.account_last4, vpa: p.account.vpa } });
    await S.db.system(async (sql) => {
      if (r.status !== 'PAID') {
        await sql.query(`UPDATE ledger.payouts SET status = 'ON_HOLD', hold_reason = $2 WHERE id = $1`, [p.id, `BANK_${r.failureReason ?? 'FAILED'}`]);
        return;
      }
      const carrier = await isCarrier(sql, p.org_id);
      if (p.track === 'PA_ESCROW') {
        await postEntry(sql, {
          track: 'PA_ESCROW', kind: 'PAYOUT_COMPLETE', description: `Payout paid (UTR ${r.utr})`, tripId: p.trip_id, idempotencyKey: `paid:${p.id}`, externalRef: r.utr ?? null,
          postings: [{ code: carrier ? ACC.carrierPayoutPending(p.org_id) : ACC.shipperRefund(p.org_id), direction: 'D', amountMinor: p.amount }, { code: ACC.escrowOmnibus, direction: 'C', amountMinor: p.amount }],
        });
      }
      await sql.query(`UPDATE ledger.payouts SET status = 'PAID', utr = $2, paid_at = now() WHERE id = $1`, [p.id, r.utr ?? null]);
      if (carrier && p.trip_id) await sql.query(`UPDATE ledger.invoices SET status = 'PAID', paid_at = now() WHERE trip_id = $1 AND kind = 'CARRIER_BILL' AND status = 'ISSUED'`, [p.trip_id]);
      await notify(sql, { orgId: p.org_id, template: 'payout.paid', title: `Payout of ₹${Math.round(p.amount / 100).toLocaleString('en-IN')} sent`, body: `UTR ${r.utr} · ${p.account.holder_name}`, severity: 'SUCCESS', link: '/finance' });
      await emit(sql, { type: 'payout.completed', aggregateType: 'payout', aggregateId: p.id, orgIds: [p.org_id], payload: { payoutId: p.id, tripId: p.trip_id, utr: r.utr } });
      if (p.trip_id && carrier) {
        const remaining = await sql.maybe(`SELECT 1 FROM ledger.payouts WHERE trip_id = $1 AND org_id = $2 AND status <> 'PAID'`, [p.trip_id, p.org_id]);
        const t = await sql.maybe<{ state: string }>(`SELECT state FROM exec.trips WHERE id = $1`, [p.trip_id]);
        if (!remaining && t?.state === 'AUDITED_3WAY') await transitionTrip(sql, p.trip_id, 'SETTLED', { actorType: 'SYSTEM', reason: `Carrier paid, UTR ${r.utr}` });
      }
    });
  }
  return candidates.length;
}

async function isCarrier(sql: Sql, orgId: string) {
  const o = await sql.one<{ type: string }>(`SELECT type FROM core.orgs WHERE id = $1`, [orgId]);
  return o.type === 'CARRIER' || o.type === 'BROKER';
}

registerJob('payout.process', async () => {
  await processPayouts();
});

// Real money movement out of escrow (commission sweep, tax remittance, advance recovery) — adapter call outside tx.
registerJob('treasury.transfer', async (p) => {
  const { purpose, amountMinor, transferRef, tripId } = p as { purpose: 'ADVANCE_RECOVERY' | 'COMMISSION_SWEEP' | 'TAX_REMITTANCE'; amountMinor: number; transferRef: string; tripId?: string };
  const r = await S.adapters.payments.transferOut({ reference: transferRef, amountMinor, purpose });
  await S.db.system((sql) =>
    postEntry(sql, {
      track: 'PA_ESCROW', kind: purpose, description: `${purpose.replace(/_/g, ' ').toLowerCase()} out of escrow (${r.ref})`, tripId: tripId ?? null, idempotencyKey: `treasury:${transferRef}`, transferRef, externalRef: r.ref,
      postings: [{ code: purpose === 'ADVANCE_RECOVERY' ? ACC.paAdvanceRecovery : purpose === 'COMMISSION_SWEEP' ? ACC.paCommission : ACC.paTds, direction: 'D', amountMinor }, { code: ACC.escrowOmnibus, direction: 'C', amountMinor }],
    }),
  );
});

export async function sweepCommission(actor: Actor) {
  const amt = await S.db.system((sql) => balance(sql, ACC.paCommission));
  if (amt <= 0) return { sweptMinor: 0 };
  await S.db.system(async (sql) => {
    await enqueue(sql, 'treasury.transfer', { purpose: 'COMMISSION_SWEEP', amountMinor: amt, transferRef: ref('SWP', 8) });
    await audit(sql, actor, { action: 'treasury.commission_sweep', data: { amountMinor: amt } });
  });
  return { sweptMinor: amt };
}

// ---------------------------------------------------------------- advances (WORKING_CAPITAL_ADVANCE)
export async function disburseAdvance(sql: Sql, actor: Actor, tripId: string, b: { kind: 'FUEL' | 'BATA' | 'TOLL' | 'OTHER'; amountMinor: number; driverId?: string }) {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
  if (!t || (t.carrier_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
  if (!['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT'].includes(t.state)) throw conflict('INVALID_STATE', 'Advances are available once the trip is cleared and before delivery');
  const env = await sql.one<{ amount_minor: number }>(`SELECT amount_minor FROM freight.envelopes WHERE trip_id = $1 AND leg = 'PLATFORM_CARRIER'`, [tripId]);
  const prior = await sql.one<{ s: number }>(`SELECT coalesce(sum(amount_minor), 0)::bigint AS s FROM ledger.advances WHERE trip_id = $1 AND status = 'DISBURSED'`, [tripId]);
  const cap = Math.floor(Number(env.amount_minor) * 0.5);
  if (Number(prior.s) + b.amountMinor > cap) throw unprocessable('ADVANCE_LIMIT', `Advances are capped at 50% of the trip payout (₹${Math.floor(cap / 100).toLocaleString('en-IN')})`);
  const entry = await postEntry(sql, {
    track: 'WORKING_CAPITAL_ADVANCE', kind: 'ADVANCE_DISBURSE', description: `${b.kind} advance for ${t.ref}`, tripId,
    postings: [{ code: ACC.advTrip(tripId), direction: 'D', amountMinor: b.amountMinor }, { code: ACC.advPool, direction: 'C', amountMinor: b.amountMinor }],
  });
  const row = await sql.one<{ id: string }>(`INSERT INTO ledger.advances (trip_id, org_id, driver_id, kind, amount_minor, entry_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [tripId, t.carrier_org_id, b.driverId ?? t.driver_id, b.kind, b.amountMinor, entry.id, actor.userId]);
  await sql.query(`INSERT INTO care.earnings (org_id, driver_id, trip_id, kind, amount_minor, note) VALUES ($1, $2, $3, 'ADVANCE', $4, $5)`, [t.carrier_org_id, b.driverId ?? t.driver_id, tripId, b.amountMinor, `${b.kind} advance`]);
  await tripEvent(sql, tripId, { kind: 'NOTE', title: `${b.kind} advance of ₹${Math.round(b.amountMinor / 100).toLocaleString('en-IN')} disbursed`, actorType: 'USER', actor });
  await emit(sql, { type: 'advance.disbursed', aggregateType: 'trip', aggregateId: tripId, orgIds: [t.carrier_org_id], payload: { tripId, advanceId: row.id, kind: b.kind } });
  return { advanceId: row.id };
}

// ---------------------------------------------------------------- off-escrow UTR matching
export async function recordUtr(sql: Sql, actor: Actor, tripId: string, b: { utr: string; amountMinor: number; paidOn: string }) {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
  if (!t || t.shipper_org_id !== actor.orgId) throw notFound('Trip');
  const ship = await sql.one<{ settlement_track: string }>(`SELECT settlement_track FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
  if (ship.settlement_track !== 'OFF_ESCROW_UTR') throw badRequest('WRONG_TRACK', 'This trip settles through escrow; no UTR is needed');
  const inv = await sql.maybe<{ total_minor: number }>(`SELECT total_minor FROM ledger.invoices WHERE trip_id = $1 AND kind = 'FREIGHT'`, [tripId]);
  const matched = !!inv && b.amountMinor >= Number(inv.total_minor);
  await sql.query(`INSERT INTO ledger.utr_records (trip_id, org_id, counterparty_org_id, amount_minor, utr, paid_on, status, confirmed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 = 'MATCHED' THEN now() END)`, [tripId, actor.orgId, S.platformOrgId, b.amountMinor, b.utr.toUpperCase(), b.paidOn, matched ? 'MATCHED' : 'MISMATCH']);
  if (matched) {
    await postEntry(sql, { track: 'OFF_ESCROW_UTR', kind: 'OFF_ESCROW_UTR_RECEIPT', description: `Shipper paid via UTR ${b.utr}`, tripId, idempotencyKey: `utr:${tripId}:${b.utr}`, externalRef: b.utr, postings: [{ code: ACC.offCurrent, direction: 'D', amountMinor: Number(inv!.total_minor) }, { code: ACC.offShipperReceivable(t.shipper_org_id), direction: 'C', amountMinor: Number(inv!.total_minor) }] });
    await sql.query(`UPDATE ledger.invoices SET status = 'PAID', paid_at = now() WHERE trip_id = $1 AND kind = 'FREIGHT'`, [tripId]);
  }
  return { status: matched ? 'MATCHED' : 'MISMATCH' };
}

// ---------------------------------------------------------------- payee accounts (BEC defence)
export async function addPayeeAccount(sql: Sql, actor: Actor, b: { holderName: string; bankName?: string; ifsc: string; accountNumber: string; vpa?: string }) {
  const ifsc = b.ifsc.toUpperCase();
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw badRequest('INVALID_IFSC', 'IFSC must look like HDFC0001234');
  if (!/^\d{9,18}$/.test(b.accountNumber)) throw badRequest('INVALID_ACCOUNT', 'Account number must be 9–18 digits');
  const { vaultPut } = await import('../platform/vault.ts');
  const ref = await vaultPut(sql, actor.orgId, 'BANK_ACCOUNT', b.accountNumber);
  await sql.query(`UPDATE ledger.payee_accounts SET is_primary = false WHERE org_id = $1`, [actor.orgId]);
  const row = await sql.one<{ id: string; cooldown_until: Date }>(
    `INSERT INTO ledger.payee_accounts (org_id, holder_name, bank_name, ifsc, account_last4, account_vault_id, vpa, is_primary) VALUES ($1, $2, $3, $4, $5, $6, $7, true) RETURNING id, cooldown_until`,
    [actor.orgId, b.holderName, b.bankName ?? null, ifsc, b.accountNumber.slice(-4), ref.id, b.vpa ?? null],
  );
  await audit(sql, actor, { action: 'payee.added', entityType: 'payee_account', entityId: row.id, data: { ifsc, last4: b.accountNumber.slice(-4) } });
  await notifyOrg(sql, actor.orgId, { template: 'payee.changed', title: 'Payout bank account changed', body: `Payouts pause for 48 hours (until ${new Date(row.cooldown_until).toUTCString()}) and need FleetMatch approval. If you did not make this change, contact support immediately.`, severity: 'CRITICAL', link: '/finance' }, ['OWNER', 'ADMIN', 'FINANCE']);
  await notifyOrg(sql, S.platformOrgId, { template: 'payee.review', title: 'Payee bank change to review', body: `${actor.orgName}: ${b.holderName}, ${ifsc} ••${b.accountNumber.slice(-4)}`, severity: 'WARNING', link: '/ops/finance' }, ['ADMIN', 'FINANCE']);
  return { id: row.id, cooldownUntil: row.cooldown_until, penny: { ifsc, accountNumber: b.accountNumber, holderName: b.holderName } };
}

export async function approvePayee(sql: Sql, actor: Actor, payeeId: string, approve: boolean, note: string) {
  const p = await sql.maybe<{ id: string; org_id: string; penny_drop_status: string }>(`SELECT * FROM ledger.payee_accounts WHERE id = $1 FOR UPDATE`, [payeeId]);
  if (!p) throw notFound('Payee account');
  if (approve && p.penny_drop_status !== 'VERIFIED') throw unprocessable('PENNY_DROP_UNVERIFIED', 'Penny-drop name match must succeed before approval');
  await sql.query(`UPDATE ledger.payee_accounts SET status = $2, approved_by = $3, approved_at = CASE WHEN $2 = 'ACTIVE' THEN now() END WHERE id = $1`, [payeeId, approve ? 'ACTIVE' : 'REJECTED', actor.userId]);
  await audit(sql, actor, { action: approve ? 'payee.approved' : 'payee.rejected', entityType: 'payee_account', entityId: payeeId, orgId: p.org_id, data: { note } });
  await notifyOrg(sql, p.org_id, { template: 'payee.reviewed', title: `Bank account ${approve ? 'approved' : 'rejected'}`, body: approve ? 'Payouts resume once the 48-hour cool-down ends.' : note, severity: approve ? 'SUCCESS' : 'CRITICAL', link: '/finance' });
}

// ---------------------------------------------------------------- disputes (Dispute Resolution Ω)
export async function openDispute(sql: Sql, actor: Actor, tripId: string, b: { type: string; claimedMinor: number; description: string }) {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [tripId]);
  if (!t) throw notFound('Trip');
  const orgs = await participants(sql, tripId);
  if (!orgs.includes(actor.orgId) || actor.isPlatform) throw forbidden('Only the shipper or carrier on this trip can raise a dispute');
  const against = actor.orgId === t.shipper_org_id ? t.carrier_org_id : t.shipper_org_id;
  const dup = await sql.maybe(`SELECT 1 FROM risk.disputes WHERE trip_id = $1 AND raised_by_org_id = $2 AND type = $3 AND status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO')`, [tripId, actor.orgId, b.type]);
  if (dup) throw conflict('DISPUTE_ALREADY_OPEN', 'You already have an open dispute of this type on the trip');
  const carrierEnv = await sql.maybe<{ amount_minor: number }>(`SELECT amount_minor FROM freight.envelopes WHERE trip_id = $1 AND leg = 'PLATFORM_CARRIER'`, [tripId]);
  const held = Math.min(b.claimedMinor, Number(carrierEnv?.amount_minor ?? b.claimedMinor));
  const row = await sql.one<{ id: string; ref: string }>(
    `INSERT INTO risk.disputes (ref, trip_id, shipment_id, raised_by_org_id, against_org_id, raised_by_user_id, type, claimed_minor, held_minor, description, sla_due_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + interval '7 days') RETURNING id, ref`,
    [ref('DSP'), tripId, t.shipment_id, actor.orgId, against, actor.userId, b.type, b.claimedMinor, held, b.description],
  );
  if (['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY'].includes(t.state)) {
    await transitionTrip(sql, tripId, 'DISPUTED_HOLD', { actorType: 'USER', actor, reason: `${b.type} dispute ${row.ref}` });
  }
  await sql.query(`UPDATE ledger.payouts SET status = 'ON_HOLD', hold_reason = 'DISPUTE_HOLD' WHERE trip_id = $1 AND status = 'PENDING'`, [tripId]);
  await sql.query(`INSERT INTO risk.dispute_messages (dispute_id, raised_by_org_id, against_org_id, author_org_id, author_user_id, body) VALUES ($1, $2, $3, $2, $4, $5)`, [row.id, actor.orgId, against, actor.userId, b.description]);
  await emit(sql, { type: 'dispute.opened', aggregateType: 'dispute', aggregateId: row.id, orgIds: [actor.orgId, against], payload: { disputeId: row.id, tripId, type: b.type } });
  await notifyOrg(sql, against, { template: 'dispute.opened', title: `Dispute ${row.ref} raised on ${t.ref}`, body: `${b.type}: ${b.description.slice(0, 140)}`, severity: 'WARNING', link: `/disputes/${row.id}` });
  await notifyOrg(sql, S.platformOrgId, { template: 'dispute.triage', title: `New ${b.type} dispute ${row.ref}`, body: `Claimed ₹${Math.round(b.claimedMinor / 100).toLocaleString('en-IN')} · SLA 7 days`, severity: 'INFO', link: `/ops/disputes` }, ['ADMIN', 'OPS', 'FINANCE']);
  await audit(sql, actor, { action: 'dispute.opened', entityType: 'dispute', entityId: row.id, data: { tripId, type: b.type, claimedMinor: b.claimedMinor } });
  return { id: row.id, ref: row.ref };
}

// Differential credit (signed < 0) or debit (signed > 0) notes against a settled trip's latest invoices on both legs.
export async function issueDifferentialNotes(sql: Sql, t: { id: string; shipment_id: string }, signed: number, description: string) {
  const amount = Math.abs(signed);
  for (const kindInv of ['FREIGHT', 'CARRIER_BILL'] as const) {
    const orig = await sql.maybe<{ id: string; issuer_org_id: string; recipient_org_id: string; gst_regime: string; gst_rate_bps: number }>(`SELECT * FROM ledger.invoices WHERE trip_id = $1 AND kind = $2 AND status <> 'CANCELLED' ORDER BY created_at DESC LIMIT 1`, [t.id, kindInv]);
    if (!orig) continue;
    const gst = orig.gst_regime === 'GTA_5_RCM' ? 0 : Math.round((amount * orig.gst_rate_bps) / 10000);
    await sql.query(
      `INSERT INTO ledger.invoices (number, kind, issuer_org_id, recipient_org_id, trip_id, shipment_id, parent_invoice_id, taxable_minor, gst_regime, gst_rate_bps, igst_minor, total_minor, tax_snapshot_code, lines)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [await nextNumber(sql, signed < 0 ? 'CN' : 'DN'), signed < 0 ? 'CREDIT_NOTE' : 'DEBIT_NOTE', orig.issuer_org_id, orig.recipient_org_id, t.id, t.shipment_id, orig.id, amount, orig.gst_regime, orig.gst_rate_bps, gst, amount + gst, TAX_RULES.code, JSON.stringify([{ description, amountMinor: amount }])],
    );
  }
}

export async function resolveDispute(sql: Sql, actor: Actor, disputeId: string, b: { outcome: 'IN_FAVOUR_RAISER' | 'IN_FAVOUR_RESPONDENT' | 'SPLIT' | 'REJECTED'; amountMinor?: number; note: string }) {
  const d = await sql.maybe<{ id: string; ref: string; trip_id: string; type: string; raised_by_org_id: string; against_org_id: string; claimed_minor: number; status: string }>(`SELECT * FROM risk.disputes WHERE id = $1 FOR UPDATE`, [disputeId]);
  if (!d) throw notFound('Dispute');
  if (['RESOLVED', 'REJECTED', 'WITHDRAWN'].includes(d.status)) throw conflict('DISPUTE_CLOSED', 'Dispute is already closed');
  const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [d.trip_id]);
  const amount = b.outcome === 'IN_FAVOUR_RAISER' ? Number(d.claimed_minor) : b.outcome === 'SPLIT' ? Math.min(Number(d.claimed_minor), b.amountMinor ?? Math.round(Number(d.claimed_minor) / 2)) : 0;
  const shipperRaised = d.raised_by_org_id === t.shipper_org_id;
  if (amount > 0) {
    // Differential amendments on BOTH legs keep the platform margin neutral and the history immutable (P6).
    const kind = d.type === 'DETENTION' ? 'DETENTION' : d.type === 'SHORTAGE' ? 'SHORTAGE_DEDUCTION' : d.type === 'DAMAGE' ? 'DAMAGE_DEDUCTION' : d.type === 'DELAY' ? 'LATE_PENALTY' : 'DISPUTE_SETTLEMENT';
    const signed = shipperRaised ? -amount : amount;
    for (const leg of ['SHIPPER_PLATFORM', 'PLATFORM_CARRIER'] as const) {
      const env = await sql.one<{ id: string; payer_org_id: string; payee_org_id: string }>(`SELECT id, payer_org_id, payee_org_id FROM freight.envelopes WHERE trip_id = $1 AND leg = $2`, [t.id, leg]);
      await sql.query(`INSERT INTO freight.envelope_amendments (envelope_id, trip_id, payer_org_id, payee_org_id, kind, amount_minor, reason, status, proposed_by_org_id, decided_by, decided_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'APPROVED', $8, $9, now())`, [env.id, t.id, env.payer_org_id, env.payee_org_id, kind, signed, `Dispute ${d.ref}: ${b.note}`, d.raised_by_org_id, actor.userId]);
    }
    const settled = await sql.maybe(`SELECT 1 FROM ledger.entries WHERE idempotency_key = $1`, [`settle:${t.id}`]);
    if (!settled) {
      // Not yet settled: void the unpaid originals; settlement.reissue issues corrected invoices.
      await sql.query(`UPDATE ledger.invoices SET status = 'CANCELLED' WHERE trip_id = $1 AND kind IN ('FREIGHT','CARRIER_BILL') AND status <> 'PAID'`, [t.id]);
    } else {
      // Already settled: issue differential credit/debit notes against the paid originals (never edit them).
      await issueDifferentialNotes(sql, t, signed, `Dispute ${d.ref} (${d.type}) resolution`);
      // Post-settlement shipper credit is funded from unswept platform commission (goodwill), recovered from the carrier later.
      if (shipperRaised) {
        const available = await balance(sql, ACC.paCommission);
        const credit = Math.min(available, amount);
        if (credit > 0) {
          await postEntry(sql, { track: 'PA_ESCROW', kind: 'MEMO', description: `Dispute ${d.ref} credit to shipper (post-settlement memo)`, tripId: t.id, idempotencyKey: `dispute-memo:${disputeId}`, postings: [{ code: ACC.paCommission, direction: 'D', amountMinor: credit }, { code: ACC.shipperRefund(t.shipper_org_id), direction: 'C', amountMinor: credit }] });
          await sql.query(`INSERT INTO ledger.payouts (org_id, trip_id, track, amount_minor, status) VALUES ($1, $2, 'PA_ESCROW', $3, 'PENDING')`, [t.shipper_org_id, t.id, credit]);
          await enqueue(sql, 'payout.process', {}, { dedupeKey: 'payout-run' });
        }
      }
    }
  }
  const status = b.outcome === 'REJECTED' ? 'REJECTED' : 'RESOLVED';
  await sql.query(`UPDATE risk.disputes SET status = $2, resolution = $3, resolved_minor = $4, resolved_at = now(), resolved_by = $5, updated_at = now() WHERE id = $1`, [disputeId, status, b.outcome, amount, actor.userId]);
  await sql.query(`INSERT INTO risk.dispute_messages (dispute_id, raised_by_org_id, against_org_id, author_org_id, author_user_id, body) VALUES ($1, $2, $3, $4, $5, $6)`, [disputeId, d.raised_by_org_id, d.against_org_id, actor.orgId, actor.userId, `Resolution: ${b.outcome.replace(/_/g, ' ').toLowerCase()}${amount ? ` · ₹${Math.round(amount / 100).toLocaleString('en-IN')}` : ''}. ${b.note}`]);
  // Losing a dispute is an explainable, appealable TrustGraph event.
  if (amount > 0) {
    const loser = shipperRaised ? t.carrier_org_id : t.shipper_org_id;
    await sql.query(`INSERT INTO trust.trust_events (org_id, subject_type, subject_id, kind, delta, reason, ref_type, ref_id) VALUES ($1, 'ORG', $1, 'DISPUTE_LOST', -3, $2, 'dispute', $3)`, [loser, `Dispute ${d.ref} (${d.type}) resolved against you`, disputeId]);
  }
  const stillOpen = await sql.maybe(`SELECT 1 FROM risk.disputes WHERE trip_id = $1 AND status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO')`, [t.id]);
  if (!stillOpen && t.state === 'DISPUTED_HOLD') {
    await sql.query(`UPDATE ledger.payouts SET status = 'PENDING', hold_reason = NULL WHERE trip_id = $1 AND status = 'ON_HOLD' AND hold_reason = 'DISPUTE_HOLD'`, [t.id]);
    await sql.query(`DELETE FROM ledger.audits WHERE trip_id = $1`, [t.id]);
    await enqueue(sql, 'settlement.reissue', { tripId: t.id }, { dedupeKey: `reissue:${t.id}` });
  }
  await emit(sql, { type: 'dispute.resolved', aggregateType: 'dispute', aggregateId: disputeId, orgIds: [d.raised_by_org_id, d.against_org_id], payload: { disputeId, outcome: b.outcome, amountMinor: amount } });
  for (const org of [d.raised_by_org_id, d.against_org_id]) await notifyOrg(sql, org, { template: 'dispute.resolved', title: `Dispute ${d.ref} resolved`, body: `${b.outcome.replace(/_/g, ' ').toLowerCase()} · ${b.note}`, severity: 'INFO', link: `/disputes/${disputeId}` });
  await audit(sql, actor, { action: 'dispute.resolved', entityType: 'dispute', entityId: disputeId, data: { outcome: b.outcome, amount } });
  return { status, amountMinor: amount };
}

// After a dispute closes: re-issue tax-correct invoices for the adjusted envelopes and re-run the audit.
registerJob('settlement.reissue', async (p) => {
  const tripId = String(p.tripId);
  await S.db.system(async (sql) => {
    const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    await issueTripInvoices(sql, t);
  });
  const r = await runAudit(tripId, null);
  if (r.result === 'FAIL') {
    // Proof is still the original grade; disputes resolved by Ops count as reviewed evidence.
    const ops = await S.db.query<{ resolved_by: string }>(`SELECT resolved_by FROM risk.disputes WHERE trip_id = $1 AND resolved_by IS NOT NULL ORDER BY resolved_at DESC LIMIT 1`, [tripId]);
    if (ops.length) await runAudit(tripId, { actor: { userId: ops[0]!.resolved_by, name: 'Dispute review', orgId: S.platformOrgId, isPlatform: true } as Actor, note: 'Evidence reviewed during dispute resolution' });
  }
});

// ---------------------------------------------------------------- 4-way reconciliation + dead-man switch
export async function runReconciliation(trigger: 'SCHEDULED' | 'MANUAL' = 'SCHEDULED') {
  const bank = await S.adapters.payments.escrowStatement();
  return S.db.system(async (sql) => {
    const liab = await sql.one<{ s: number }>(`SELECT coalesce(sum(balance_minor), 0)::bigint AS s FROM ledger.accounts WHERE track = 'PA_ESCROW' AND kind IN ('LIABILITY','REVENUE')`);
    const omnibus = await balance(sql, ACC.escrowOmnibus);
    const unbalanced = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM (SELECT p.entry_id FROM ledger.postings p GROUP BY p.entry_id HAVING sum(CASE WHEN direction = 'D' THEN amount_minor ELSE 0 END) <> sum(CASE WHEN direction = 'C' THEN amount_minor ELSE 0 END)) x`);
    const crossTrack = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM ledger.postings p JOIN ledger.entries e ON e.id = p.entry_id WHERE p.track <> e.track`);
    const billing = await sql.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger.invoices i JOIN freight.envelopes e ON e.id = i.envelope_id
        WHERE i.kind IN ('FREIGHT','CARRIER_BILL') AND i.status <> 'CANCELLED'
          AND i.taxable_minor + coalesce((SELECT sum(CASE WHEN n.kind = 'DEBIT_NOTE' THEN n.taxable_minor ELSE -n.taxable_minor END) FROM ledger.invoices n WHERE n.parent_invoice_id = i.id AND n.kind IN ('DEBIT_NOTE','CREDIT_NOTE') AND n.status <> 'CANCELLED'), 0)
              <> greatest(0, e.amount_minor + coalesce((SELECT sum(a.amount_minor) FROM freight.envelope_amendments a WHERE a.envelope_id = e.id AND a.status = 'APPROVED'), 0))`,
    );
    const custody = await sql.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM exec.trips t LEFT JOIN ledger.audits a ON a.trip_id = t.id
        WHERE t.state IN ('AUDITED_3WAY','SETTLED') AND coalesce(t.pod_grade, 'E0') NOT IN ('E4','E5') AND coalesce(a.result, 'FAIL') <> 'OVERRIDE' AND t.parent_trip_id IS NULL AND t.delivered_at IS NOT NULL`,
    );
    const unapplied = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM ledger.payments WHERE status = 'CAPTURED' AND entry_id IS NULL`);
    const drift = bank.balanceMinor - Number(liab.s);
    const checks = [
      { name: 'Escrow coverage (bank ≥ PA liabilities)', ok: drift >= 0, value: drift, severity: 'P1' },
      { name: 'Ledger omnibus = bank statement', ok: omnibus === bank.balanceMinor, value: omnibus - bank.balanceMinor, severity: 'P1' },
      { name: 'Balanced journal entries', ok: unbalanced.n === 0, value: unbalanced.n, severity: 'P1' },
      { name: 'Cross-track postings (off-escrow touching PA escrow)', ok: crossTrack.n === 0, value: crossTrack.n, severity: 'P1' },
      { name: 'Invoices match envelopes + amendments', ok: billing.n === 0, value: billing.n, severity: 'P2' },
      { name: 'Custody proof for audited/settled trips (E4/E5 or documented override)', ok: custody.n === 0, value: custody.n, severity: 'P2' },
      { name: 'Captured payments posted to ledger', ok: unapplied.n === 0, value: unapplied.n, severity: 'P1' },
    ];
    const status = checks.every((c) => c.ok) ? 'HEALTHY' : 'DRIFT';
    const run = await sql.one<{ id: string }>(
      `INSERT INTO ledger.recon_runs (trigger, status, drift_minor, sources, checks, finished_at) VALUES ($1, $2, $3, $4, $5, now()) RETURNING id`,
      [trigger, status, drift, JSON.stringify({ bankEscrowMinor: bank.balanceMinor, bankAsOf: bank.asOf, ledgerPaLiabilitiesMinor: Number(liab.s), ledgerOmnibusMinor: omnibus }), JSON.stringify(checks)],
    );
    if (status === 'DRIFT') {
      await emit(sql, { type: 'recon.drift', aggregateType: 'recon', aggregateId: run.id, orgIds: [S.platformOrgId], payload: { runId: run.id, driftMinor: drift, failed: checks.filter((c) => !c.ok).map((c) => c.name) } });
      await notifyOrg(sql, S.platformOrgId, { template: 'recon.drift', title: 'P1: reconciliation drift detected', body: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.value}`).join('; '), severity: 'CRITICAL', link: '/ops/finance' }, ['ADMIN', 'FINANCE']);
    }
    return { id: run.id, status, driftMinor: drift, checks };
  });
}

export async function reconStatus(sql: Sql) {
  const last = await sql.maybe<{ id: string; status: string; drift_minor: number; finished_at: Date; checks: unknown; sources: unknown }>(`SELECT * FROM ledger.recon_runs ORDER BY started_at DESC LIMIT 1`);
  const lastOk = await sql.maybe<{ finished_at: Date }>(`SELECT finished_at FROM ledger.recon_runs WHERE status = 'HEALTHY' ORDER BY started_at DESC LIMIT 1`);
  const age = lastOk ? Math.round((Date.now() - new Date(lastOk.finished_at).getTime()) / 1000) : 999999;
  const history = await sql.query(`SELECT id, status, drift_minor, trigger, finished_at FROM ledger.recon_runs ORDER BY started_at DESC LIMIT 48`);
  return {
    status: !last ? 'NEVER_RUN' : last.status === 'DRIFT' ? 'P1_DRIFT_DETECTED' : age > 4200 ? 'DEAD_MAN_ALERT' : 'HEALTHY_ZERO_DRIFT',
    lastRun: last,
    lastSuccessAgeSeconds: age,
    deadManThresholdSeconds: 4200,
    history,
  };
}
