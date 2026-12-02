// Milestones (driver app, proxy dispatcher, ops) and zero-login consignee proof of delivery (F09).
//
// Evidence grades for delivery: E5 = consignee co-signs (dock PIN or offline code from the driver's device),
// E3 = driver photo of the signed paper LR, settled only after 72 h without consignee objection (documented override).

import { offlineDeliveryCode, type TripState } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { safeEqualHex } from '../lib/crypto.ts';
import type { Actor } from '../platform/actor.ts';
import { emit } from '../platform/events.ts';
import { notify } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { appendServerEvidence, issueShareToken, participants, pinDigest, podSessionSecret, raiseException, tokenDigest, transitionTrip, tripEvent, type EventActor, type TripRow } from './exec.ts';

export const MILESTONES = ['TRIP_STARTED', 'ARRIVED_PICKUP', 'LOAD_PHOTO', 'SEAL_RECORDED', 'LOADING_COMPLETE', 'GATE_OUT', 'ARRIVED_DELIVERY', 'UNLOAD_PHOTO', 'POD_PAPER_LR', 'POD_OFFLINE_CODE', 'HALT_REASON', 'SOS', 'NOTE', 'WEIGHMENT', 'EXPENSE_RECEIPT'] as const;

export async function applyMilestone(sql: Sql, tripId: string, eventType: string, payload: Record<string, unknown>, who: EventActor & { lat?: number | null; lon?: number | null }) {
  const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [tripId]);
  const move = async (to: TripState, reason?: string) => transitionTrip(sql, tripId, to, { ...who, reason, lat: who.lat, lon: who.lon, bypassLoadProof: who.actorType !== 'DRIVER' });
  switch (eventType) {
    case 'TRIP_STARTED':
      if (t.state === 'DISPATCH_CLEARED') await move('EN_ROUTE_PICKUP');
      break;
    case 'ARRIVED_PICKUP':
      if (t.state === 'DISPATCH_CLEARED' || t.state === 'EN_ROUTE_PICKUP') await move('AT_PICKUP_LOADING');
      break;
    case 'GATE_OUT':
      if (t.state === 'AT_PICKUP_LOADING') await move('IN_TRANSIT', 'Gate-out with load proof');
      break;
    case 'ARRIVED_DELIVERY':
      if (t.state === 'IN_TRANSIT') {
        await move('UNLOADING_DOCK');
        await issuePodLink(sql, t);
      }
      break;
    case 'POD_PAPER_LR':
      if (t.state === 'UNLOADING_DOCK') {
        await sql.query(`UPDATE exec.trips SET pod_grade = 'E3', pod_method = 'PAPER_LR', delivery_outcome = $2 WHERE id = $1`, [tripId, JSON.stringify({ outcome: 'FULL', source: 'PAPER_LR', awaitingConsignee: true })]);
        await move('DELIVERED_CLEAN', 'Signed paper LR captured (E3); awaiting consignee confirmation for E5');
      }
      break;
    case 'HALT_REASON': {
      const reason = String(payload.reason ?? 'OTHER');
      await raiseException(sql, tripId, { kind: 'HALT', severity: reason === 'MECHANICAL_BREAKDOWN' || reason === 'ACCIDENT' ? 'HIGH' : 'LOW', title: `Halt: ${reason.replace(/_/g, ' ').toLowerCase()}`, reason, lat: who.lat, lon: who.lon, detail: { note: payload.note ?? null } });
      // A justified halt resolves the dwell prompt it answers.
      await sql.query(`UPDATE exec.exceptions SET status = 'RESOLVED', resolved_at = now(), resolution = $2 WHERE trip_id = $1 AND kind = 'DWELL_ANOMALY' AND status <> 'RESOLVED'`, [tripId, `Driver reported: ${reason}`]);
      break;
    }
    case 'SOS':
      await raiseException(sql, tripId, { kind: 'SOS', severity: 'CRITICAL', title: `SOS: ${String(payload.kind ?? 'EMERGENCY').toLowerCase()}`, lat: who.lat, lon: who.lon, detail: payload });
      break;
    default:
      await tripEvent(sql, tripId, { kind: 'MILESTONE', title: eventType.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()), ...who, detail: payload });
  }
}

// Proxy (Mode B) or ops milestone: recorded on the server-sealed evidence chain at grade E2.
export async function proxyMilestone(sql: Sql, actor: Actor, tripId: string, b: { event: string; note?: string; lat?: number; lon?: number; fileId?: string; seal?: string; packages?: number; reason?: string }) {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
  if (!t || (t.carrier_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
  const payload = { note: b.note ?? null, seal: b.seal ?? null, packages: b.packages ?? null, reason: b.reason ?? null, by: actor.name };
  await appendServerEvidence(sql, tripId, b.event, payload, actor.isPlatform ? 'OPS' : 'PROXY', 'E2', b.fileId ?? null);
  await applyMilestone(sql, tripId, b.event, payload, { actorType: actor.isPlatform ? 'OPS' : 'PROXY', actor, lat: b.lat ?? null, lon: b.lon ?? null });
}

// ---------------------------------------------------------------- consignee POD link + PIN
export async function issuePodLink(sql: Sql, t: TripRow) {
  const { token, pin } = await issueShareToken(sql, t.id, 'POD', new Date(Date.now() + 72 * 3_600_000), 'Consignee proof of delivery');
  const ship = await sql.one<{ consignee: { name?: string; phoneVaultId?: string; phoneMasked?: string; email?: string } }>(`SELECT consignee FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
  const link = `${S.cfg.apiBaseUrl}/c/p/${token}`;
  // PIN goes to the consignee and the shipper — never to the driver (the driver must not self-confirm).
  await notify(sql, {
    orgId: t.shipper_org_id,
    template: 'pod.link',
    title: `${t.ref}: truck at the dock`,
    body: `Consignee confirmation link ${link} · Dock PIN ${pin}. Share only with the receiving dock.`,
    link: `/trips/${t.id}`,
    severity: 'INFO',
    channels: ['IN_APP', 'SMS'],
    recipientVaultId: ship.consignee?.phoneVaultId ?? null,
    recipientMasked: ship.consignee?.phoneMasked ?? null,
    data: S.cfg.exposeDevSecrets ? { devPodUrl: link, devPin: pin } : {},
  });
  await tripEvent(sql, t.id, { kind: 'POD', title: `Proof-of-delivery link sent to consignee ${ship.consignee?.name ?? ''} ${ship.consignee?.phoneMasked ?? ''}`.trim(), actorType: 'SYSTEM' });
  return { token, pin, link };
}

interface TokenRow {
  id: string;
  trip_id: string;
  kind: string;
  token_hash: string;
  pin_hash: string | null;
  pin_attempts: number;
  locked_at: Date | null;
  session_hash: string | null;
  session_expires_at: Date | null;
  consumed_at: Date | null;
  expires_at: Date;
  revoked_at: Date | null;
}

export async function lookupToken(sql: Sql, token: string, kind: 'TRACK' | 'POD' | 'FAMILY'): Promise<TokenRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await sql.maybe<TokenRow>(`SELECT * FROM exec.share_tokens WHERE token_hash = $1 FOR UPDATE`, [tokenDigest(token)]);
  if (!row || row.kind !== kind || row.revoked_at || new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

export async function unlockPod(sql: Sql, token: string, pin: string): Promise<{ ok: true; session: string } | { ok: false; code: string; attemptsLeft?: number }> {
  const row = await lookupToken(sql, token, 'POD');
  if (!row) return { ok: false, code: 'LINK_INVALID' };
  if (row.consumed_at) return { ok: false, code: 'ALREADY_CONFIRMED' };
  if (row.locked_at || row.pin_attempts >= 5) return { ok: false, code: 'DOCK_PIN_LOCKED' };
  const ok = !!row.pin_hash && /^\d{6}$/.test(pin) && safeEqualHex(row.pin_hash, pinDigest(row.token_hash, pin));
  if (!ok) {
    const attempts = row.pin_attempts + 1;
    await sql.query(`UPDATE exec.share_tokens SET pin_attempts = $2, locked_at = CASE WHEN $2 >= 5 THEN now() END WHERE id = $1`, [row.id, attempts]);
    if (attempts >= 5) {
      await raiseException(sql, row.trip_id, { kind: 'PIN_LOCKOUT', severity: 'HIGH', title: 'Consignee dock PIN locked after 5 failed attempts', dedupe: true });
      return { ok: false, code: 'DOCK_PIN_LOCKED' };
    }
    return { ok: false, code: 'PIN_INVALID', attemptsLeft: 5 - attempts };
  }
  const session = (await import('../lib/crypto.ts')).randomToken(24);
  await sql.query(`UPDATE exec.share_tokens SET session_hash = $2, session_expires_at = now() + interval '30 minutes', pin_attempts = 0 WHERE id = $1`, [row.id, tokenDigest(session)]);
  return { ok: true, session };
}

export async function podSessionValid(sql: Sql, token: string, session: string | undefined): Promise<TokenRow | null> {
  const row = await lookupToken(sql, token, 'POD');
  if (!row || !session || !row.session_hash || !row.session_expires_at) return null;
  if (new Date(row.session_expires_at).getTime() < Date.now()) return null;
  return safeEqualHex(row.session_hash, tokenDigest(session)) ? row : null;
}

export interface PodOutcome {
  outcome: 'FULL' | 'SHORTAGE' | 'DAMAGE';
  deliveredPackages?: number | null;
  shortPackages?: number | null;
  damagedPackages?: number | null;
  remarks?: string | null;
  receiverName?: string | null;
  offlineCode?: string | null;
}

// Tripartite proof (E5): consignee confirmation through the PIN-unlocked session. Single use.
export async function confirmPod(sql: Sql, row: TokenRow, o: PodOutcome) {
  if (row.consumed_at) throw conflict('ALREADY_CONFIRMED', 'Delivery was already confirmed');
  const t = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [row.trip_id]);
  const exception = o.outcome !== 'FULL';
  const outcome = { ...o, source: 'CONSIGNEE_PIN', confirmedAt: new Date().toISOString() };
  await sql.query(`UPDATE exec.share_tokens SET consumed_at = now(), session_hash = NULL WHERE id = $1`, [row.id]);
  await appendServerEvidence(sql, t.id, 'POD_CONSIGNEE', outcome as Record<string, unknown>, 'CONSIGNEE', 'E5');
  const who: EventActor = { actorType: 'CONSIGNEE' };
  if (t.state === 'UNLOADING_DOCK') {
    await sql.query(`UPDATE exec.trips SET pod_grade = 'E5', pod_method = 'CONSIGNEE_PIN', delivery_outcome = $2 WHERE id = $1`, [t.id, JSON.stringify(outcome)]);
    await transitionTrip(sql, t.id, exception ? 'DELIVERED_EXCEPTION' : 'DELIVERED_CLEAN', { ...who, reason: exception ? `${o.outcome.toLowerCase()} reported by consignee` : 'Consignee confirmed full delivery (E5)' });
  } else if (['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY'].includes(t.state)) {
    // Late confirmation upgrades an E3 paper-LR delivery to E5.
    await sql.query(`UPDATE exec.trips SET pod_grade = 'E5', pod_method = 'CONSIGNEE_PIN', delivery_outcome = $2 WHERE id = $1`, [t.id, JSON.stringify(outcome)]);
    await tripEvent(sql, t.id, { ...who, kind: 'POD', title: exception ? `Consignee reported ${o.outcome.toLowerCase()} after delivery` : 'Consignee confirmed delivery — proof upgraded to E5' });
  } else {
    throw conflict('INVALID_STATE', 'This trip is not awaiting delivery confirmation');
  }
  if (exception) {
    await raiseException(sql, t.id, { kind: o.outcome === 'SHORTAGE' ? 'SHORTAGE' : 'DAMAGE', severity: 'HIGH', title: `Consignee reported ${o.outcome.toLowerCase()}: ${o.shortPackages ?? o.damagedPackages ?? '?'} package(s)`, detail: outcome as Record<string, unknown> });
  }
  await emit(sql, { type: 'pod.completed', aggregateType: 'trip', aggregateId: t.id, orgIds: await participants(sql, t.id), payload: { tripId: t.id, outcome: o.outcome, grade: 'E5' } });
  return { tripRef: t.ref, outcome: o.outcome };
}

// Offline dock handshake: the driver's device shows a 6-digit code derived from the trip's POD session secret.
export async function verifyOfflineCode(sql: Sql, tripId: string, nonceHex: string, code: string): Promise<boolean> {
  const t = await sql.one<{ fencing_token: number }>(`SELECT fencing_token FROM exec.trips WHERE id = $1`, [tripId]);
  const expected = await offlineDeliveryCode(podSessionSecret(tripId, t.fencing_token), tripId, nonceHex);
  return expected === code;
}

export class PodError extends AppError {}
