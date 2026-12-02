// Control Tower execution graph (Division 4): trips, capacity leases, timeline, evidence chain, telemetry,
// exceptions and zero-login share tokens. The execution graph never stores prices (P7).

import {
  ACTIVE_TRIP_STATES, PENALTY_EXEMPT_REASONS, TRIP_STATE_LABEL, canTransition, canonicalize, distanceToSegmentKm, entryHash,
  genesisHash, haversineKm, roadKm, transitMinutes, vehicleClass, type HaltReason, type TripState,
} from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { hmacHex, numericCode, randomToken, verifyDeviceSignature } from '../lib/crypto.ts';
import { AppError, conflict, notFound, unprocessable } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { emit } from '../platform/events.ts';
import { notify, notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';

export interface TripRow {
  id: string;
  ref: string;
  shipment_id: string;
  tender_id: string;
  shipper_org_id: string;
  carrier_org_id: string;
  vehicle_id: string;
  driver_id: string;
  state: TripState;
  execution_mode: 'A' | 'B';
  fencing_token: number;
  device_session_seq: number;
  load: Record<string, unknown> & { origin: { name: string; lat: number; lon: number; state?: string }; destination: { name: string; lat: number; lon: number; state?: string }; vehicleClass: string; weightKg: number; packages?: number; commodity?: string; cargoType: string; hazmat?: string | null; ewbRequired?: boolean; cargoValueMinor?: number };
  origin_lat: number;
  origin_lon: number;
  dest_lat: number;
  dest_lon: number;
  distance_km: number;
  planned_pickup_at: Date;
  planned_delivery_at: Date;
  eta_at: Date | null;
  clearance_status: string;
  ewb_status: string;
  last_lat: number | null;
  last_lon: number | null;
  last_ping_at: Date | null;
  progress_pct: number;
  pod_grade: string | null;
  sla: Record<string, unknown>;
  delivered_at: Date | null;
  arrived_pickup_at: Date | null;
  arrived_delivery_at: Date | null;
  departed_at: Date | null;
  created_at: Date;
}

export const tripLeaseWindow = (pickupFrom: Date, plannedDelivery: Date) => ({
  start: new Date(pickupFrom.getTime() - 2 * 3_600_000),
  end: new Date(plannedDelivery.getTime() + 6 * 3_600_000),
});

export async function lockTrip(sql: Sql, tripId: string): Promise<TripRow> {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [tripId]);
  if (!t) throw notFound('Trip');
  return t;
}

export async function participants(sql: Sql, tripId: string): Promise<string[]> {
  return (await sql.query<{ org_id: string }>(`SELECT org_id FROM exec.trip_participants WHERE trip_id = $1`, [tripId])).map((r) => r.org_id);
}

export interface EventActor {
  actorType: 'USER' | 'DRIVER' | 'SYSTEM' | 'CONSIGNEE' | 'OPS' | 'PROXY';
  actor?: Actor | null;
}

export async function tripEvent(sql: Sql, tripId: string, e: EventActor & { kind: string; title: string; fromState?: string | null; toState?: string | null; detail?: Record<string, unknown>; lat?: number | null; lon?: number | null }) {
  await sql.query(
    `INSERT INTO exec.trip_events (trip_id, kind, from_state, to_state, actor_type, actor_user_id, actor_org_id, title, detail, lat, lon) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [tripId, e.kind, e.fromState ?? null, e.toState ?? null, e.actorType, e.actor?.userId ?? null, e.actor?.orgId ?? null, e.title, JSON.stringify(e.detail ?? {}), e.lat ?? null, e.lon ?? null],
  );
}

// ---------------------------------------------------------------- state machine with interlocks
export interface TransitionOptions extends EventActor {
  reason?: string;
  detail?: Record<string, unknown>;
  lat?: number | null;
  lon?: number | null;
  bypassLoadProof?: boolean;
}

async function assertGateOutAllowed(sql: Sql, t: TripRow, opts: TransitionOptions) {
  // P3: never move cargo without authorisation.
  const reasons: string[] = [];
  if (!['CLEARED_E3', 'PROVISIONAL_E2'].includes(t.clearance_status)) reasons.push(`COMPLIANCE_${t.clearance_status}`);
  if (!['NOT_REQUIRED', 'ACTIVE'].includes(t.ewb_status)) reasons.push('EWB_PART_B_PENDING');
  const lease = await sql.maybe(`SELECT 1 FROM exec.capacity_leases WHERE trip_id = $1 AND resource_type = 'VEHICLE' AND status IN ('HOLD','COMMITTED') AND fencing_token = $2`, [t.id, t.fencing_token]);
  if (!lease) reasons.push('NO_ACTIVE_CAPACITY_LEASE');
  if (!opts.bypassLoadProof) {
    const proof = await sql.maybe(`SELECT 1 FROM exec.evidence WHERE trip_id = $1 AND ack_state = 'ACCEPTED' AND event_type IN ('LOAD_PHOTO','SEAL_RECORDED','LOADING_COMPLETE')`, [t.id]);
    if (!proof && t.execution_mode === 'A') reasons.push('LOAD_PROOF_MISSING');
  }
  if (reasons.length) {
    const legal = reasons.includes('EWB_PART_B_PENDING');
    throw unprocessable('GATE_OUT_BLOCKED', legal ? 'Red Legal Hold: e-way bill Part-B is not active for this vehicle' : 'Gate-out blocked until compliance and load proof are complete', { reasons });
  }
}

export async function transitionTrip(sql: Sql, tripId: string, to: TripState, opts: TransitionOptions): Promise<TripRow> {
  const t = await lockTrip(sql, tripId);
  if (t.state === to) return t;
  if (!canTransition(t.state, to)) throw conflict('INVALID_TRANSITION', `Trip cannot move from ${t.state} to ${to}`, { from: t.state, to });
  if (to === 'IN_TRANSIT') await assertGateOutAllowed(sql, t, opts);

  const stamp: Partial<Record<TripState, string>> = {
    EN_ROUTE_PICKUP: 'started_at',
    AT_PICKUP_LOADING: 'arrived_pickup_at',
    IN_TRANSIT: 'departed_at',
    UNLOADING_DOCK: 'arrived_delivery_at',
    DELIVERED_CLEAN: 'delivered_at',
    DELIVERED_EXCEPTION: 'delivered_at',
    SETTLED: 'settled_at',
  };
  const col = stamp[to];
  const updated = await sql.one<TripRow>(
    `UPDATE exec.trips SET state = $2 ${col ? `, ${col} = coalesce(${col}, now())` : ''} ${to === 'IN_TRANSIT' ? ', progress_pct = greatest(progress_pct, 1)' : ''}
      ${['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION'].includes(to) ? ', progress_pct = 100' : ''} WHERE id = $1 RETURNING *`,
    [tripId, to],
  );

  if (to === 'DISPATCH_CLEARED') await sql.query(`UPDATE exec.capacity_leases SET status = 'COMMITTED' WHERE trip_id = $1 AND status = 'HOLD'`, [tripId]);
  if (['CANCELLED', 'CANCELLED_ABORTED', 'DELIVERED_CLEAN', 'DELIVERED_EXCEPTION'].includes(to)) {
    await sql.query(`UPDATE exec.capacity_leases SET status = 'RELEASED', released_at = now() WHERE trip_id = $1 AND status IN ('HOLD','COMMITTED')`, [tripId]);
  }
  const shipmentStatus: Partial<Record<TripState, string>> = { IN_TRANSIT: 'IN_TRANSIT', DELIVERED_CLEAN: 'DELIVERED', DELIVERED_EXCEPTION: 'DELIVERED', SETTLED: 'COMPLETED', CANCELLED_ABORTED: 'CANCELLED' };
  if (shipmentStatus[to]) await sql.query(`UPDATE freight.shipments SET status = $2 WHERE id = $1`, [t.shipment_id, shipmentStatus[to]]);

  await computeSla(sql, updated);
  await tripEvent(sql, tripId, { kind: 'STATE_CHANGE', fromState: t.state, toState: to, title: TRIP_STATE_LABEL[to], actorType: opts.actorType, actor: opts.actor, detail: { reason: opts.reason, ...(opts.detail ?? {}) }, lat: opts.lat, lon: opts.lon });
  const orgs = await participants(sql, tripId);
  await emit(sql, { type: 'trip.state_changed', aggregateType: 'trip', aggregateId: tripId, orgIds: orgs, payload: { tripId, ref: t.ref, from: t.state, to, shipmentId: t.shipment_id } });
  const notable: TripState[] = ['DISPATCH_CLEARED', 'IN_TRANSIT', 'UNLOADING_DOCK', 'DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'COMPLIANCE_HOLD', 'CANCELLED', 'CANCELLED_ABORTED', 'SETTLED'];
  if (notable.includes(to)) {
    const severity = ['COMPLIANCE_HOLD', 'CANCELLED_ABORTED', 'DELIVERED_EXCEPTION'].includes(to) ? 'WARNING' : to.startsWith('DELIVERED') || to === 'SETTLED' ? 'SUCCESS' : 'INFO';
    for (const org of [t.shipper_org_id, t.carrier_org_id]) {
      await notify(sql, { orgId: org, template: `trip.${to.toLowerCase()}`, title: `${t.ref}: ${TRIP_STATE_LABEL[to]}`, body: `${t.load.origin.name} → ${t.load.destination.name}${opts.reason ? ` · ${opts.reason}` : ''}`, link: `/trips/${tripId}`, severity });
    }
  }
  return updated;
}

// SLA intelligence: pickup/delivery punctuality net of penalty-exempt halts (P9).
async function computeSla(sql: Sql, t: TripRow) {
  const sla = { ...(t.sla ?? {}) } as Record<string, unknown>;
  const ship = await sql.maybe<{ pickup_to: Date; deliver_by: Date | null }>(`SELECT pickup_to, deliver_by FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
  if (!ship) return;
  if (t.arrived_pickup_at && sla.pickupOnTime === undefined) {
    const lateMin = Math.round((new Date(t.arrived_pickup_at).getTime() - new Date(ship.pickup_to).getTime()) / 60000);
    sla.pickupOnTime = lateMin <= 30;
    sla.pickupDelayMin = Math.max(0, lateMin);
  }
  const arrival = t.arrived_delivery_at ?? t.delivered_at;
  if (arrival && sla.deliveryOnTime === undefined) {
    const due = ship.deliver_by ?? t.planned_delivery_at;
    const exempt = await sql.one<{ m: number }>(
      `SELECT coalesce(sum(extract(epoch FROM (coalesce(resolved_at, now()) - opened_at)) / 60), 0)::int AS m FROM exec.exceptions WHERE trip_id = $1 AND penalty_exempt`,
      [t.id],
    );
    const lateMin = Math.round((new Date(arrival).getTime() - new Date(due).getTime()) / 60000) - exempt.m;
    sla.deliveryOnTime = lateMin <= 60;
    sla.deliveryDelayMin = Math.max(0, lateMin);
    sla.exemptMin = exempt.m;
  }
  await sql.query(`UPDATE exec.trips SET sla = $2 WHERE id = $1`, [t.id, JSON.stringify(sla)]);
}

// ---------------------------------------------------------------- exceptions
export async function raiseException(sql: Sql, tripId: string, e: { kind: string; severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'; title: string; reason?: string | null; detail?: Record<string, unknown>; lat?: number | null; lon?: number | null; dedupe?: boolean }) {
  if (e.dedupe) {
    const open = await sql.maybe(`SELECT 1 FROM exec.exceptions WHERE trip_id = $1 AND kind = $2 AND status <> 'RESOLVED'`, [tripId, e.kind]);
    if (open) return null;
  }
  const exempt = !!e.reason && PENALTY_EXEMPT_REASONS.includes(e.reason as HaltReason);
  const row = await sql.one<{ id: string }>(
    `INSERT INTO exec.exceptions (trip_id, kind, severity, reason, penalty_exempt, title, detail, lat, lon) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [tripId, e.kind, e.severity, e.reason ?? null, exempt, e.title, JSON.stringify(e.detail ?? {}), e.lat ?? null, e.lon ?? null],
  );
  await sql.query(`UPDATE exec.trips SET open_exceptions = open_exceptions + 1, risk_level = CASE WHEN $2 IN ('HIGH','CRITICAL') THEN 'HIGH' WHEN risk_level = 'LOW' THEN 'MEDIUM' ELSE risk_level END WHERE id = $1`, [tripId, e.severity]);
  await tripEvent(sql, tripId, { kind: 'EXCEPTION', title: e.title, actorType: 'SYSTEM', detail: { kind: e.kind, severity: e.severity, reason: e.reason }, lat: e.lat, lon: e.lon });
  const orgs = await participants(sql, tripId);
  await emit(sql, { type: 'trip.exception', aggregateType: 'trip', aggregateId: tripId, orgIds: orgs, payload: { tripId, exceptionId: row.id, kind: e.kind, severity: e.severity, reason: e.reason ?? null } });
  return row.id;
}

export async function resolveException(sql: Sql, actor: Actor, exceptionId: string, resolution: string) {
  const ex = await sql.maybe<{ trip_id: string; status: string }>(`SELECT trip_id, status FROM exec.exceptions WHERE id = $1 FOR UPDATE`, [exceptionId]);
  if (!ex) throw notFound('Exception');
  if (ex.status === 'RESOLVED') return;
  await sql.query(`UPDATE exec.exceptions SET status = 'RESOLVED', resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1`, [exceptionId, actor.userId, resolution]);
  await sql.query(`UPDATE exec.trips SET open_exceptions = greatest(0, open_exceptions - 1) WHERE id = $1`, [ex.trip_id]);
  await sql.query(`UPDATE exec.trips SET risk_level = 'LOW' WHERE id = $1 AND open_exceptions = 0`, [ex.trip_id]);
  await tripEvent(sql, ex.trip_id, { kind: 'NOTE', title: `Exception resolved: ${resolution}`, actorType: actor.isPlatform ? 'OPS' : 'USER', actor });
}

// ---------------------------------------------------------------- evidence chain (P5)
export interface EvidenceSubmission {
  deviceSessionSeq: number;
  seq: number;
  fencingToken: number;
  eventType: string;
  payloadSchemaVersion: number;
  createdUtc: string;
  mediaSha256: string | null;
  mediaFileId?: string | null;
  payload: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
  signature: string;
  lat?: number | null;
  lon?: number | null;
}

export interface EvidenceReceipt {
  seq: number;
  deviceSessionSeq: number;
  receiptId: string;
  ackState: 'ACCEPTED' | 'QUARANTINED_E1' | 'REJECTED_SUPERSEDED';
  grade: string;
  reason: string | null;
}

// Every validly-shaped submission is stored — quarantined ones as E1 tombstones — so the device chain
// never wedges on a bad photo and the next entry still links (prev_hash) to what the device actually sent.
export async function ingestEvidence(sql: Sql, trip: TripRow, device: { id: string | null; pubkey: string | null; alg: string | null }, entries: EvidenceSubmission[]): Promise<EvidenceReceipt[]> {
  const receipts: EvidenceReceipt[] = [];
  const sorted = [...entries].sort((a, b) => a.deviceSessionSeq - b.deviceSessionSeq || a.seq - b.seq);
  for (const e of sorted) {
    const dup = await sql.maybe<{ id: string; ack_state: EvidenceReceipt['ackState']; grade: string; quarantine_reason: string | null; entry_hash: string }>(
      `SELECT id, ack_state, grade, quarantine_reason, entry_hash FROM exec.evidence WHERE trip_id = $1 AND device_session_seq = $2 AND seq = $3`,
      [trip.id, e.deviceSessionSeq, e.seq],
    );
    if (dup) {
      // Idempotent replay of an already-received entry (flaky network retry).
      receipts.push({ seq: e.seq, deviceSessionSeq: e.deviceSessionSeq, receiptId: dup.id, ackState: dup.ack_state, grade: dup.grade, reason: dup.entry_hash === e.entryHash ? dup.quarantine_reason : 'DUPLICATE_SEQ_DIFFERENT_HASH' });
      continue;
    }
    const canonical = canonicalize(e.payload);
    const reasons: string[] = [];
    let ack: EvidenceReceipt['ackState'] = 'ACCEPTED';
    if (e.deviceSessionSeq !== trip.device_session_seq || e.fencingToken !== trip.fencing_token) {
      // Stale device after a handoff: keep the record, but it cannot drive the trip.
      ack = 'REJECTED_SUPERSEDED';
      reasons.push('FENCING_TOKEN_SUPERSEDED');
    }
    const prev = await sql.maybe<{ seq: number; entry_hash: string }>(`SELECT seq, entry_hash FROM exec.evidence WHERE trip_id = $1 AND device_session_seq = $2 ORDER BY seq DESC LIMIT 1`, [trip.id, e.deviceSessionSeq]);
    const expectedPrev = prev ? prev.entry_hash : await genesisHash(trip.id, e.deviceSessionSeq, e.fencingToken);
    const expectedSeq = (prev?.seq ?? 0) + 1;
    if (e.seq !== expectedSeq) reasons.push(`SEQ_GAP(expected ${expectedSeq})`);
    if (e.prevHash !== expectedPrev) reasons.push('PREV_HASH_MISMATCH');
    const recomputed = await entryHash({ tripId: trip.id, deviceSessionSeq: e.deviceSessionSeq, seq: e.seq, fencingToken: e.fencingToken, eventType: e.eventType, payloadSchemaVersion: e.payloadSchemaVersion, createdUtc: e.createdUtc, mediaSha256: e.mediaSha256, payload: e.payload, prevHash: e.prevHash }, canonical);
    if (recomputed !== e.entryHash) reasons.push('ENTRY_HASH_MISMATCH');
    if (!device.pubkey || !device.alg) reasons.push('DEVICE_NOT_REGISTERED');
    else if (!verifyDeviceSignature(device.alg, device.pubkey, e.entryHash, e.signature)) reasons.push('SIGNATURE_INVALID');
    let mediaFileId: string | null = null;
    if (e.mediaSha256) {
      const f = await sql.maybe<{ id: string }>(`SELECT id FROM core.files WHERE sha256 = $1 AND org_id = $2 ORDER BY created_at DESC LIMIT 1`, [e.mediaSha256, trip.carrier_org_id]);
      if (!f) reasons.push('MEDIA_NOT_UPLOADED');
      else mediaFileId = f.id;
    }
    if (typeof e.payload.photoQuality === 'number' && e.payload.photoQuality < 0.35) reasons.push('PHOTO_UNCLEAR');
    if (e.createdUtc > new Date(Date.now() + 5 * 60_000).toISOString()) reasons.push('DEVICE_CLOCK_AHEAD');
    if (ack === 'ACCEPTED' && reasons.length) ack = 'QUARANTINED_E1';
    const grade = ack === 'ACCEPTED' ? 'E3' : ack === 'QUARANTINED_E1' ? 'E1' : 'E0';
    const row = await sql.one<{ id: string }>(
      `INSERT INTO exec.evidence (trip_id, device_session_seq, seq, fencing_token, event_type, payload_schema_version, payload_canonical, created_utc, media_sha256, media_file_id, prev_hash, entry_hash, signature, alg, device_id, ack_state, grade, quarantine_reason, source, lat, lon)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'DRIVER_APP', $19, $20) RETURNING id`,
      [trip.id, e.deviceSessionSeq, e.seq, e.fencingToken, e.eventType, e.payloadSchemaVersion, canonical, e.createdUtc, e.mediaSha256, mediaFileId, e.prevHash, e.entryHash, e.signature, device.alg, device.id, ack, grade, reasons.join('; ') || null, e.lat ?? null, e.lon ?? null],
    );
    receipts.push({ seq: e.seq, deviceSessionSeq: e.deviceSessionSeq, receiptId: row.id, ackState: ack, grade, reason: reasons.join('; ') || null });
    if (ack === 'QUARANTINED_E1') {
      await raiseException(sql, trip.id, { kind: 'E1_QUARANTINE', severity: 'MEDIUM', title: `Evidence quarantined (${e.eventType}): ${reasons.join(', ')}`, detail: { evidenceId: row.id, seq: e.seq } });
      await emit(sql, { type: 'evidence.quarantined', aggregateType: 'trip', aggregateId: trip.id, orgIds: await participants(sql, trip.id), payload: { tripId: trip.id, evidenceId: row.id, reasons } });
    }
  }
  return receipts;
}

// Server-side chain for proxy (Mode B) and ops-entered milestones: session 0, HMAC-sealed, grade E2.
export async function appendServerEvidence(sql: Sql, tripId: string, eventType: string, payload: Record<string, unknown>, source: 'PROXY' | 'OPS' | 'CONSIGNEE' | 'SYSTEM', grade = 'E2', fileId: string | null = null) {
  const prev = await sql.maybe<{ seq: number; entry_hash: string }>(`SELECT seq, entry_hash FROM exec.evidence WHERE trip_id = $1 AND device_session_seq = 0 ORDER BY seq DESC LIMIT 1`, [tripId]);
  const seq = (prev?.seq ?? 0) + 1;
  const prevHash = prev?.entry_hash ?? (await genesisHash(tripId, 0, 0));
  const createdUtc = new Date().toISOString();
  const canonical = canonicalize(payload);
  const file = fileId ? await sql.maybe<{ sha256: string }>(`SELECT sha256 FROM core.files WHERE id = $1`, [fileId]) : null;
  const hash = await entryHash({ tripId, deviceSessionSeq: 0, seq, fencingToken: 0, eventType, payloadSchemaVersion: 1, createdUtc, mediaSha256: file?.sha256 ?? null, payload, prevHash }, canonical);
  const signature = hmacHex(S.cfg.tokenPepper, `server-evidence:${hash}`);
  await sql.query(
    `INSERT INTO exec.evidence (trip_id, device_session_seq, seq, fencing_token, event_type, payload_schema_version, payload_canonical, created_utc, media_sha256, media_file_id, prev_hash, entry_hash, signature, alg, ack_state, grade, source)
     VALUES ($1, 0, $2, 0, $3, 1, $4, $5, $6, $7, $8, $9, $10, 'HMAC-SERVER', 'ACCEPTED', $11, $12)`,
    [tripId, seq, eventType, canonical, createdUtc, file?.sha256 ?? null, fileId, prevHash, hash, signature, grade, source],
  );
}

export async function resolveQuarantine(sql: Sql, actor: Actor, evidenceId: string, resolution: 'ACCEPTED_AFTER_REVIEW' | 'RECAPTURED' | 'REJECTED', note: string) {
  const ev = await sql.maybe<{ trip_id: string; ack_state: string }>(`SELECT trip_id, ack_state FROM exec.evidence WHERE id = $1`, [evidenceId]);
  if (!ev) throw notFound('Evidence');
  if (ev.ack_state !== 'QUARANTINED_E1') throw conflict('NOT_QUARANTINED', 'Only quarantined evidence can be resolved');
  await sql.query(`INSERT INTO exec.evidence_resolutions (evidence_id, trip_id, resolution, note, resolved_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (evidence_id) DO NOTHING`, [evidenceId, ev.trip_id, resolution, note, actor.userId]);
  const ex = await sql.query<{ id: string }>(`SELECT id FROM exec.exceptions WHERE trip_id = $1 AND kind = 'E1_QUARANTINE' AND status <> 'RESOLVED' AND detail->>'evidenceId' = $2`, [ev.trip_id, evidenceId]);
  for (const x of ex) await resolveException(sql, actor, x.id, `E1 ${resolution.toLowerCase().replace(/_/g, ' ')}: ${note}`);
  await tripEvent(sql, ev.trip_id, { kind: 'EVIDENCE', title: `Quarantined evidence ${resolution.toLowerCase().replace(/_/g, ' ')}`, actorType: 'OPS', actor, detail: { evidenceId, note } });
}

// ---------------------------------------------------------------- telemetry
export interface Ping {
  lat: number;
  lon: number;
  recordedAt: string;
  speedKmh?: number | null;
  heading?: number | null;
  accuracyM?: number | null;
}

export async function ingestTelemetry(sql: Sql, trip: TripRow | null, vehicleId: string, orgId: string, pings: Ping[], source: string): Promise<{ accepted: number; quarantined: number }> {
  let accepted = 0;
  let quarantined = 0;
  const sorted = [...pings].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  let last = await sql.maybe<{ lat: number; lon: number; recorded_at: Date; stationary_since: Date | null }>(`SELECT lat, lon, recorded_at, stationary_since FROM exec.vehicle_positions WHERE vehicle_id = $1`, [vehicleId]);
  const maxFuture = Date.now() + 5 * 60_000;
  for (const p of sorted) {
    const ts = Date.parse(p.recordedAt);
    let reason: string | null = null;
    if (!Number.isFinite(ts)) reason = 'BAD_TIMESTAMP';
    else if (ts > maxFuture) reason = 'FUTURE_SKEW'; // pre-insert routing (no DEFAULT partition trap)
    else if (!(p.lat >= 6 && p.lat <= 37.5 && p.lon >= 68 && p.lon <= 97.5)) reason = 'OUT_OF_SERVICE_AREA';
    else if (last && ts > new Date(last.recorded_at).getTime()) {
      const hours = (ts - new Date(last.recorded_at).getTime()) / 3_600_000;
      const km = haversineKm(last, p);
      if (hours > 0 && km / hours > 150 && km > 2) reason = 'GPS_JUMP';
    }
    if (reason) {
      quarantined++;
      await sql.query(`INSERT INTO exec.telemetry_quarantine (trip_id, vehicle_id, recorded_at, lat, lon, speed_kmh, reason, raw) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [trip?.id ?? null, vehicleId, Number.isFinite(ts) ? new Date(ts).toISOString() : null, p.lat, p.lon, p.speedKmh ?? null, reason, JSON.stringify(p)]);
      if (reason === 'GPS_JUMP' && trip) await raiseException(sql, trip.id, { kind: 'GPS_ANOMALY', severity: 'MEDIUM', title: 'Implausible GPS jump (possible spoofing)', lat: p.lat, lon: p.lon, dedupe: true });
      continue;
    }
    await sql.query(`INSERT INTO exec.telemetry (trip_id, vehicle_id, recorded_at, lat, lon, speed_kmh, heading, accuracy_m, source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [trip?.id ?? null, vehicleId, new Date(ts).toISOString(), p.lat, p.lon, p.speedKmh ?? null, p.heading ?? null, p.accuracyM ?? null, source]);
    accepted++;
    const moving = (p.speedKmh ?? 0) > 3 || (last ? haversineKm(last, p) > 0.3 : true);
    const stationarySince = moving ? null : last?.stationary_since ?? new Date(ts);
    if (!last || ts >= new Date(last.recorded_at).getTime()) {
      await sql.query(
        `INSERT INTO exec.vehicle_positions (vehicle_id, org_id, trip_id, lat, lon, speed_kmh, heading, recorded_at, stationary_since) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (vehicle_id) DO UPDATE SET trip_id = EXCLUDED.trip_id, lat = EXCLUDED.lat, lon = EXCLUDED.lon, speed_kmh = EXCLUDED.speed_kmh, heading = EXCLUDED.heading, recorded_at = EXCLUDED.recorded_at, stationary_since = EXCLUDED.stationary_since`,
        [vehicleId, orgId, trip?.id ?? null, p.lat, p.lon, p.speedKmh ?? null, p.heading ?? null, new Date(ts).toISOString(), stationarySince ? new Date(stationarySince).toISOString() : null],
      );
      last = { lat: p.lat, lon: p.lon, recorded_at: new Date(ts), stationary_since: stationarySince ? new Date(stationarySince) : null };
    }
  }
  if (trip && last && accepted) await updateTripProgress(sql, trip, last);
  return { accepted, quarantined };
}

async function updateTripProgress(sql: Sql, trip: TripRow, pos: { lat: number; lon: number; recorded_at: Date; stationary_since: Date | null }) {
  const cls = vehicleClass(trip.load.vehicleClass);
  const dest = { lat: trip.dest_lat, lon: trip.dest_lon };
  const origin = { lat: trip.origin_lat, lon: trip.origin_lon };
  let progress = Number(trip.progress_pct);
  let eta: Date | null = trip.eta_at;
  if (trip.state === 'IN_TRANSIT') {
    const remaining = roadKm(pos, dest);
    progress = Math.max(progress, Math.min(99, Math.round((1 - remaining / Math.max(1, trip.distance_km)) * 1000) / 10));
    eta = new Date(Date.now() + transitMinutes(remaining, cls) * 60_000);
  } else if (trip.state === 'EN_ROUTE_PICKUP' || trip.state === 'DISPATCH_CLEARED') {
    const toPickup = roadKm(pos, origin);
    eta = new Date(Date.now() + (transitMinutes(toPickup, cls) + transitMinutes(trip.distance_km, cls) + 120) * 60_000);
  }
  await sql.query(`UPDATE exec.trips SET last_lat = $2, last_lon = $3, last_ping_at = $4, progress_pct = $5, eta_at = $6 WHERE id = $1`, [trip.id, pos.lat, pos.lon, pos.recorded_at.toISOString(), progress, eta?.toISOString() ?? null]);

  if (trip.state !== 'IN_TRANSIT') return;
  // Route deviation: far off the planned corridor.
  const offKm = distanceToSegmentKm(pos, origin, dest);
  if (offKm > Math.max(30, trip.distance_km * 0.12)) {
    await raiseException(sql, trip.id, { kind: 'ROUTE_DEVIATION', severity: 'HIGH', title: `Vehicle ${Math.round(offKm)} km off the planned corridor`, lat: pos.lat, lon: pos.lon, dedupe: true, detail: { offKm: Math.round(offKm) } });
  }
  // Unplanned dwell > 30 min triggers the 4-button justification prompt (F08).
  if (pos.stationary_since && Date.now() - new Date(pos.stationary_since).getTime() > 30 * 60_000) {
    const nearDest = haversineKm(pos, dest) < 3;
    const justified = await sql.maybe(`SELECT 1 FROM exec.exceptions WHERE trip_id = $1 AND kind = 'HALT' AND status <> 'RESOLVED'`, [trip.id]);
    if (!nearDest && !justified) {
      const hourIst = (new Date().getUTCHours() + 5.5) % 24;
      const night = hourIst >= 23 || hourIst < 5;
      const id = await raiseException(sql, trip.id, { kind: 'DWELL_ANOMALY', severity: night ? 'HIGH' : 'MEDIUM', title: `Unplanned halt over 30 min${night ? ' at night' : ''} — awaiting driver reason`, lat: pos.lat, lon: pos.lon, dedupe: true });
      if (id) await notifyOrg(sql, trip.carrier_org_id, { template: 'trip.dwell', title: `${trip.ref}: unplanned halt`, body: 'Driver has been stationary for over 30 minutes. Ask them to tap a halt reason.', link: `/trips/${trip.id}`, severity: 'WARNING' });
    }
  }
  // Proactive delay alert.
  if (eta && eta.getTime() > new Date(trip.planned_delivery_at).getTime() + 60 * 60_000) {
    const id = await raiseException(sql, trip.id, { kind: 'DELAY_RISK', severity: 'MEDIUM', title: `ETA ${eta.toISOString().slice(11, 16)} UTC is past the committed delivery time`, dedupe: true, detail: { eta: eta.toISOString() } });
    if (id) {
      for (const org of [trip.shipper_org_id, trip.carrier_org_id]) {
        await notify(sql, { orgId: org, template: 'trip.delay_risk', title: `${trip.ref}: delivery at risk`, body: `New ETA ${eta.toUTCString()}`, link: `/trips/${trip.id}`, severity: 'WARNING' });
      }
    }
  }
}

// ---------------------------------------------------------------- share tokens (consignee & family)
export const tokenDigest = (t: string) => hmacHex(S.cfg.tokenPepper, `share:${t}`);
export const pinDigest = (tokenHash: string, pin: string) => hmacHex(S.cfg.tokenPepper, `pin:${tokenHash}:${pin}`);

export async function issueShareToken(sql: Sql, tripId: string, kind: 'TRACK' | 'POD' | 'FAMILY', expiresAt: Date, label?: string) {
  const token = randomToken(18);
  const th = tokenDigest(token);
  let pin: string | null = null;
  if (kind === 'POD') {
    pin = numericCode(6);
    await sql.query(`UPDATE exec.share_tokens SET revoked_at = now() WHERE trip_id = $1 AND kind = 'POD' AND revoked_at IS NULL AND consumed_at IS NULL`, [tripId]);
  }
  await sql.query(`INSERT INTO exec.share_tokens (trip_id, kind, token_hash, pin_hash, expires_at, label) VALUES ($1, $2, $3, $4, $5, $6)`, [tripId, kind, th, pin ? pinDigest(th, pin) : null, expiresAt.toISOString(), label ?? null]);
  return { token, pin };
}

// Secret the driver device uses to sign the offline challenge QR (FMQR1) — rotates with the fencing token.
export function podSessionSecret(tripId: string, fencingToken: number) {
  return hmacHex(S.cfg.tokenPepper, `pod-session:${tripId}:${fencingToken}`);
}

export function stateLabel(s: string) {
  return TRIP_STATE_LABEL[s as TripState] ?? s;
}

export function isActive(state: string) {
  return ACTIVE_TRIP_STATES.includes(state as TripState);
}

export function assertAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
