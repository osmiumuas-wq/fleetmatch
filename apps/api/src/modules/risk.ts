// Fraud & Risk Intelligence Ω: rule-based, explainable signals raised from domain events.
// Signals inform humans; they never auto-punish (TrustGraph deltas only after an analyst confirms).

import type { Sql } from '../db/client.ts';
import { notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { on } from '../platform/events.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { ref } from '@fleetmatch/shared';

export interface SignalInput {
  rule: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  score: number;
  subjectType: string;
  subjectId: string;
  orgId?: string | null;
  tripId?: string | null;
  shipmentId?: string | null;
  title: string;
  explanation: string;
  evidence?: Record<string, unknown>;
  dedupeKey: string;
}

export async function raiseSignal(sql: Sql, s: SignalInput): Promise<boolean> {
  const row = await sql.maybe<{ id: string }>(
    `INSERT INTO risk.signals (rule, severity, score, subject_type, subject_id, org_id, trip_id, shipment_id, title, explanation, evidence, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [s.rule, s.severity, s.score, s.subjectType, s.subjectId, s.orgId ?? null, s.tripId ?? null, s.shipmentId ?? null, s.title, s.explanation, JSON.stringify(s.evidence ?? {}), s.dedupeKey],
  );
  if (row && (s.severity === 'HIGH' || s.severity === 'CRITICAL')) {
    await notifyOrg(sql, S.platformOrgId, { template: 'risk.signal', title: `Risk: ${s.title}`, body: s.explanation.slice(0, 200), severity: s.severity === 'CRITICAL' ? 'CRITICAL' : 'WARNING', link: '/ops/risk' }, ['ADMIN', 'RISK']);
  }
  return !!row;
}

// Duplicate booking: same shipper, lane, weight and pickup window within 24 h.
on('shipment.created', 'risk.duplicate_booking', async (evt) => {
  await S.db.system(async (sql) => {
    const s = await sql.maybe<{ id: string; ref: string; org_id: string; origin_code: string | null; dest_code: string | null; weight_kg: number; pickup_from: Date; group_ref: string | null }>(`SELECT id, ref, org_id, origin_code, dest_code, weight_kg, pickup_from, group_ref FROM freight.shipments WHERE id = $1`, [evt.payload.shipmentId]);
    if (!s || !s.origin_code) return;
    const dup = await sql.query<{ id: string; ref: string }>(
      `SELECT id, ref FROM freight.shipments WHERE org_id = $1 AND id <> $2 AND origin_code = $3 AND dest_code = $4 AND abs(weight_kg - $5) <= $5 * 0.05
          AND abs(extract(epoch FROM pickup_from - $6::timestamptz)) < 7200 AND created_at > now() - interval '24 hours' AND status NOT IN ('CANCELLED') AND (group_ref IS NULL OR group_ref IS DISTINCT FROM $7)`,
      [s.org_id, s.id, s.origin_code, s.dest_code, s.weight_kg, new Date(s.pickup_from).toISOString(), s.group_ref],
    );
    if (dup.length) {
      await raiseSignal(sql, { rule: 'DUPLICATE_BOOKING', severity: 'MEDIUM', score: 55, subjectType: 'SHIPMENT', subjectId: s.id, orgId: s.org_id, shipmentId: s.id, title: `Possible duplicate booking ${s.ref}`, explanation: `Same lane ${s.origin_code}→${s.dest_code}, weight within 5% and pickup within 2 h of ${dup.map((d) => d.ref).join(', ')} created in the last 24 h.`, evidence: { duplicates: dup }, dedupeKey: `dup:${s.id}` });
    }
  });
});

// Award-time checks: new carrier on high-value cargo, recent payout-account change, off-market rate.
on('tender.awarded', 'risk.award_checks', async (evt) => {
  await S.db.system(async (sql) => {
    const tripId = String(evt.payload.tripId);
    const carrierId = String(evt.payload.carrierOrgId);
    const t = await sql.maybe<{ ref: string; shipment_id: string; distance_km: number; load: { vehicleClass: string; cargoValueMinor?: number } }>(`SELECT ref, shipment_id, distance_km, load FROM exec.trips WHERE id = $1`, [tripId]);
    if (!t) return;
    const carrier = await sql.one<{ name: string; created_at: Date; kyc_status: string }>(`SELECT name, created_at, kyc_status FROM core.orgs WHERE id = $1`, [carrierId]);
    const ageDays = (Date.now() - new Date(carrier.created_at).getTime()) / 86400_000;
    const value = Number(t.load.cargoValueMinor ?? 0);
    if (ageDays < 14 && value > 100_000_000) {
      await raiseSignal(sql, { rule: 'NEW_CARRIER_HIGH_VALUE', severity: 'HIGH', score: 72, subjectType: 'ORG', subjectId: carrierId, orgId: carrierId, tripId, title: `${carrier.name} (${Math.floor(ageDays)} days old) won high-value load ${t.ref}`, explanation: `Cargo value ₹${Math.round(value / 100).toLocaleString('en-IN')} exceeds ₹10 lakh and the carrier joined ${Math.floor(ageDays)} days ago${carrier.kyc_status !== 'VERIFIED' ? ' without completed KYC' : ''}. Verify identity and vehicle at pickup.`, dedupeKey: `newcarrier:${tripId}` });
    }
    const payee = await sql.maybe<{ created_at: Date }>(`SELECT created_at FROM ledger.payee_accounts WHERE org_id = $1 AND created_at > now() - interval '72 hours' ORDER BY created_at DESC LIMIT 1`, [carrierId]);
    if (payee) {
      await raiseSignal(sql, { rule: 'PAYEE_CHANGED_RECENTLY', severity: 'HIGH', score: 70, subjectType: 'ORG', subjectId: carrierId, orgId: carrierId, tripId, title: `Payout bank changed < 72 h before award (${carrier.name})`, explanation: 'Classic business-e-mail-compromise pattern. The 48 h payee lock already blocks payouts; confirm the change out-of-band before approval.', dedupeKey: `payee:${carrierId}:${new Date(payee.created_at).toISOString().slice(0, 10)}` });
    }
    const payout = Number(evt.payload.payoutMinor ?? 0);
    const ix = await sql.maybe<{ median_per_km_minor: number; samples: number }>(`SELECT median_per_km_minor, samples FROM intel.rate_index WHERE vehicle_class = $1 AND samples >= 5 ORDER BY as_of DESC LIMIT 1`, [t.load.vehicleClass]);
    if (ix && payout > 0) {
      const ratio = payout / (ix.median_per_km_minor * t.distance_km);
      if (ratio < 0.6 || ratio > 1.6) {
        await raiseSignal(sql, { rule: 'RATE_ANOMALY', severity: 'MEDIUM', score: 50, subjectType: 'TRIP', subjectId: tripId, orgId: carrierId, tripId, title: `Payout ${Math.round(ratio * 100)}% of market on ${t.ref}`, explanation: `Awarded ₹${Math.round(payout / 100).toLocaleString('en-IN')} vs market median ₹${Math.round((ix.median_per_km_minor * t.distance_km) / 100).toLocaleString('en-IN')} for ${t.distance_km} km. Off-market rates can indicate fake loads, collusion or data errors.`, evidence: { ratio }, dedupeKey: `rate:${tripId}` });
      }
    }
  });
});

const EXCEPTION_RULES: Record<string, { rule: string; severity: SignalInput['severity']; score: number; explain: string }> = {
  ROUTE_DEVIATION: { rule: 'ROUTE_DEVIATION', severity: 'HIGH', score: 68, explain: 'Vehicle left the planned corridor. Cross-check with driver call and police/no-entry reports before escalating.' },
  GPS_ANOMALY: { rule: 'GPS_SPOOFING_SUSPECTED', severity: 'MEDIUM', score: 58, explain: 'Telemetry jumped faster than a truck can travel — typical of GPS spoofing apps or device swaps.' },
  PIN_LOCKOUT: { rule: 'POD_PIN_BRUTE_FORCE', severity: 'MEDIUM', score: 55, explain: 'Five wrong dock PINs locked the consignee link — possible attempt to fake delivery.' },
  OVERLOAD: { rule: 'OVERLOAD_SAFETY', severity: 'HIGH', score: 66, explain: 'Weighbridge gross exceeds the vehicle GVW: safety and legal risk (Motor Vehicles Act s.194).' },
  WEIGHT_DISCREPANCY: { rule: 'WEIGHT_DISCREPANCY', severity: 'MEDIUM', score: 50, explain: 'Net weight differs from declared weight by more than 2% — check for pilferage or mis-declaration.' },
  SOS: { rule: 'DRIVER_SOS', severity: 'CRITICAL', score: 90, explain: 'Driver raised SOS. Safety first: call the driver and the fleet, dispatch help.' },
};

on('trip.exception', 'risk.exception_rules', async (evt) => {
  const kind = String(evt.payload.kind);
  const tripId = String(evt.payload.tripId);
  await S.db.system(async (sql) => {
    const t = await sql.maybe<{ ref: string; carrier_org_id: string }>(`SELECT ref, carrier_org_id FROM exec.trips WHERE id = $1`, [tripId]);
    if (!t) return;
    if (kind === 'DWELL_ANOMALY' && evt.payload.severity === 'HIGH') {
      await raiseSignal(sql, { rule: 'NIGHT_UNPLANNED_STOP', severity: 'HIGH', score: 74, subjectType: 'TRIP', subjectId: tripId, orgId: t.carrier_org_id, tripId, title: `Unplanned night halt on ${t.ref}`, explanation: 'Stationary > 30 min between 23:00 and 05:00 IST away from known parking — a common cargo-theft pattern. Call the driver.', dedupeKey: `night:${tripId}:${new Date().toISOString().slice(0, 13)}` });
      return;
    }
    const r = EXCEPTION_RULES[kind];
    if (!r) return;
    await raiseSignal(sql, { rule: r.rule, severity: r.severity, score: r.score, subjectType: 'TRIP', subjectId: tripId, orgId: t.carrier_org_id, tripId, title: `${r.rule.replace(/_/g, ' ').toLowerCase()} · ${t.ref}`, explanation: r.explain, evidence: evt.payload, dedupeKey: `${r.rule}:${tripId}:${evt.payload.exceptionId}` });
  });
});

// Repeated E1 quarantines on one trip suggest deliberate tampering rather than a blurry photo.
on('evidence.quarantined', 'risk.tamper_pattern', async (evt) => {
  await S.db.system(async (sql) => {
    const tripId = String(evt.payload.tripId);
    const n = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM exec.evidence WHERE trip_id = $1 AND ack_state = 'QUARANTINED_E1'`, [tripId]);
    const reasons = (evt.payload.reasons as string[]) ?? [];
    const integrity = reasons.some((r) => r.includes('HASH') || r.includes('SIGNATURE'));
    if (n.n >= 3 || integrity) {
      const t = await sql.one<{ ref: string; carrier_org_id: string }>(`SELECT ref, carrier_org_id FROM exec.trips WHERE id = $1`, [tripId]);
      await raiseSignal(sql, { rule: 'EVIDENCE_TAMPERING', severity: integrity ? 'HIGH' : 'MEDIUM', score: integrity ? 80 : 60, subjectType: 'TRIP', subjectId: tripId, orgId: t.carrier_org_id, tripId, title: `Evidence integrity issue on ${t.ref}`, explanation: integrity ? 'A submitted entry failed hash-chain or signature verification — the device chain may have been altered.' : `${n.n} evidence entries quarantined on one trip.`, evidence: { reasons }, dedupeKey: `tamper:${tripId}:${integrity ? 'integrity' : n.n >= 3 ? 'volume' : ''}` });
    }
  });
});

export async function reviewSignal(sql: Sql, actor: Actor, signalId: string, confirm: boolean, note: string) {
  const s = await sql.maybe<{ id: string; org_id: string | null; rule: string; title: string; severity: string; subject_type: string; subject_id: string }>(`SELECT * FROM risk.signals WHERE id = $1 FOR UPDATE`, [signalId]);
  if (!s) throw notFound('Signal');
  await sql.query(`UPDATE risk.signals SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4 WHERE id = $1`, [signalId, confirm ? 'CONFIRMED' : 'DISMISSED', actor.userId, note]);
  if (confirm && s.org_id) {
    // Confirmed findings become explainable, appealable TrustGraph events.
    await sql.query(`INSERT INTO trust.trust_events (org_id, subject_type, subject_id, kind, delta, reason, ref_type, ref_id) VALUES ($1, 'ORG', $1, 'RISK_CONFIRMED', $2, $3, 'risk_signal', $4)`, [s.org_id, s.severity === 'HIGH' || s.severity === 'CRITICAL' ? -5 : -2, `${s.title}: ${note}`, signalId]);
    if (s.severity === 'HIGH' || s.severity === 'CRITICAL') {
      await sql.query(`INSERT INTO risk.cases (ref, title, kind, severity, org_id, summary) VALUES ($1, $2, $3, $4, $5, $6)`, [ref('CASE'), s.title, s.rule, s.severity, s.org_id, note]);
    }
  }
  await audit(sql, actor, { action: confirm ? 'risk.signal_confirmed' : 'risk.signal_dismissed', entityType: 'risk_signal', entityId: signalId, orgId: s.org_id, data: { note } });
}
