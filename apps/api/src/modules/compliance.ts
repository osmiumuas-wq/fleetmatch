// Trade & Compliance Network (Division 17): pre-dispatch clearance (VAHAN/SARATHI), e-way bills, manual E2
// gate clearance with a 24 h SLA, and credential expiry monitoring (P3, P10).
// Registry calls never run inside a database transaction (zero external I/O under lock).

import { VEHICLE_REQUIRED_CREDENTIALS, type TripState } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { flag } from '../platform/bootstrap.ts';
import { emit } from '../platform/events.ts';
import { registerJob, enqueue } from '../platform/jobs.ts';
import { notify, notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { appendServerEvidence, participants, raiseException, transitionTrip, tripEvent, type TripRow } from './exec.ts';
import { upsertCredential } from './fleet.ts';

interface CheckResult {
  check: string;
  provider: string;
  outcome: 'OK' | 'FAIL' | 'UNAVAILABLE';
  detail: Record<string, unknown>;
  latencyMs: number;
}

export async function runClearance(tripId: string): Promise<{ status: string; reasons: string[] }> {
  // 1. Snapshot inputs (short read transaction).
  const ctx = await S.db.system(async (sql) => {
    const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    if (!t) return null;
    const v = await sql.one<{ id: string; registration_no: string }>(`SELECT id, registration_no FROM fleet.vehicles WHERE id = $1`, [t.vehicle_id]);
    const d = await sql.one<{ id: string; name: string; dl_valid_to: string | null; hazmat_endorsed: boolean; dl_vault_id: string | null }>(`SELECT id, name, dl_valid_to, hazmat_endorsed, dl_vault_id FROM fleet.drivers WHERE id = $1`, [t.driver_id]);
    const vcreds = await sql.query<{ type: string; valid_to: string | null }>(`SELECT DISTINCT ON (type) type, valid_to FROM trust.credentials WHERE subject_type = 'VEHICLE' AND subject_id = $1 AND status <> 'REVOKED' ORDER BY type, created_at DESC`, [t.vehicle_id]);
    const ship = await sql.one<{ id: string; cargo_value_minor: number; hsn_code: string | null; consignee: { gstin?: string } }>(`SELECT id, cargo_value_minor, hsn_code, consignee FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
    const shipper = await sql.one<{ gstin: string | null }>(`SELECT gstin FROM core.orgs WHERE id = $1`, [t.shipper_org_id]);
    const clearance = await sql.maybe<{ status: string }>(`SELECT status FROM compliance.clearances WHERE trip_id = $1`, [tripId]);
    const ewb = await sql.maybe<{ status: string; ewb_number: string | null }>(`SELECT status, ewb_number FROM compliance.eway_bills WHERE trip_id = $1`, [tripId]);
    return { t, v, d, vcreds, ship, shipper, clearance, ewb };
  });
  if (!ctx) return { status: 'MISSING', reasons: ['TRIP_NOT_FOUND'] };
  const { t, v, d, vcreds, ship, shipper } = ctx;
  if (!['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(t.state)) return { status: ctx.clearance?.status ?? 'N/A', reasons: [] };

  // 2. External registry calls (VAHAN / SARATHI via ULIP) outside any transaction.
  const checks: CheckResult[] = [];
  const declared = Object.fromEntries(vcreds.map((c) => [c.type, c.valid_to]));
  const vr = await S.adapters.gsp.verifyVehicle(v.registration_no, declared);
  checks.push({ check: 'VAHAN', provider: S.adapters.gsp.name, outcome: vr.status === 'VERIFIED' ? 'OK' : vr.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'FAIL', detail: { status: vr.status, documents: vr.documents ?? null }, latencyMs: vr.latencyMs });
  const dr = await S.adapters.gsp.verifyDriver(d.id, d.dl_valid_to);
  checks.push({ check: 'SARATHI', provider: S.adapters.gsp.name, outcome: dr.status === 'VERIFIED' ? 'OK' : dr.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'FAIL', detail: { status: dr.status, validTo: dr.validTo ?? null }, latencyMs: dr.latencyMs });

  // Rules evaluated against the trip window (documents must stay valid until planned delivery).
  const reasons: string[] = [];
  const until = new Date(t.planned_delivery_at).toISOString().slice(0, 10);
  if (vr.status === 'VERIFIED' || vr.status === 'EXPIRED') {
    for (const type of VEHICLE_REQUIRED_CREDENTIALS) {
      const validTo = vr.documents?.[type as keyof NonNullable<typeof vr.documents>] ?? declared[type];
      if (!validTo) reasons.push(`MISSING_${type}`);
      else if (validTo < until) reasons.push(`CREDENTIAL_EXPIRED:${type}`);
    }
  } else if (vr.status === 'NOT_FOUND' || vr.status === 'MISMATCH') reasons.push(`VAHAN_${vr.status}`);
  if (dr.status === 'EXPIRED' || (dr.validTo && dr.validTo < until)) reasons.push('CREDENTIAL_EXPIRED:DRIVER_LICENSE');
  if (t.load.hazmat && !d.hazmat_endorsed) reasons.push('HAZMAT_ENDORSEMENT_MISSING');
  const unavailable = checks.some((c) => c.outcome === 'UNAVAILABLE');

  // E-way bill Part-A when consignment value exceeds the threshold.
  let ewbResult: { ok: boolean; ewbNumber?: string; errorCode?: string } | null = null;
  if (t.load.ewbRequired && ctx.ewb?.status !== 'PART_A_STAGED' && ctx.ewb?.status !== 'ACTIVE') {
    const shipTo = await flag('ewb_shipto_mandatory');
    const r = await S.adapters.gsp.ewbGenerate({ reference: t.id, fromGstin: shipper.gstin, toGstin: ship.consignee?.gstin ?? null, hsnCode: ship.hsn_code, taxableMinor: ship.cargo_value_minor, distanceKm: t.distance_km, shipToGstinMandatory: shipTo.enabled });
    ewbResult = r.ok ? { ok: true, ewbNumber: r.ewbNumber } : { ok: false, errorCode: r.errorCode };
    checks.push({ check: 'EWB_PART_A', provider: S.adapters.gsp.name, outcome: r.ok ? 'OK' : r.retryable ? 'UNAVAILABLE' : 'FAIL', detail: r.ok ? { ewbNumber: r.ewbNumber } : { errorCode: r.errorCode }, latencyMs: 0 });
  }

  // 3. Persist outcome atomically.
  return S.db.system(async (sql) => {
    for (const c of checks) {
      await sql.query(`INSERT INTO compliance.check_log (trip_id, subject_type, subject_id, check_name, provider, outcome, detail, latency_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [tripId, c.check === 'SARATHI' ? 'DRIVER' : c.check === 'VAHAN' ? 'VEHICLE' : 'TRIP', c.check === 'SARATHI' ? d.id : c.check === 'VAHAN' ? v.id : null, c.check, c.provider, c.outcome, JSON.stringify(c.detail), c.latencyMs]);
    }
    if (ewbResult?.ok) {
      await sql.query(`INSERT INTO compliance.eway_bills (trip_id, shipment_id, ewb_number, status, part_a) VALUES ($1, $2, $3, 'PART_A_STAGED', $4) ON CONFLICT (trip_id) DO UPDATE SET ewb_number = EXCLUDED.ewb_number, status = 'PART_A_STAGED', updated_at = now()`, [tripId, ship.id, ewbResult.ewbNumber, JSON.stringify({ hsn: ship.hsn_code, valueMinor: ship.cargo_value_minor })]);
      await sql.query(`UPDATE exec.trips SET ewb_status = 'PART_A_STAGED' WHERE id = $1`, [tripId]);
    } else if (ewbResult && !ewbResult.ok) {
      await sql.query(`INSERT INTO compliance.eway_bills (trip_id, shipment_id, status, last_error_code) VALUES ($1, $2, 'FAILED', $3) ON CONFLICT (trip_id) DO UPDATE SET status = 'FAILED', last_error_code = EXCLUDED.last_error_code, updated_at = now()`, [tripId, ship.id, ewbResult.errorCode]);
      await sql.query(`UPDATE exec.trips SET ewb_status = 'FAILED' WHERE id = $1`, [tripId]);
      reasons.push(`EWB_${ewbResult.errorCode}`);
    }
    // Registry confirmation upgrades credentials to platform-verified (E3) with a freshness TTL (P10).
    if (vr.status === 'VERIFIED') {
      for (const [type, validTo] of Object.entries(vr.documents ?? {})) {
        await upsertCredential(sql, t.carrier_org_id, { subjectType: 'VEHICLE', subjectId: v.id, type: type as never, validTo }, { tier: 'E3', source: 'ULIP_VAHAN', ttlDays: 7, evidence: vr.rawHash });
      }
    }
    if (dr.status === 'VERIFIED') await upsertCredential(sql, t.carrier_org_id, { subjectType: 'DRIVER', subjectId: d.id, type: 'DRIVER_LICENSE', validTo: dr.validTo }, { tier: 'E3', source: 'ULIP_SARATHI', ttlDays: 30, evidence: dr.rawHash });

    const current = await sql.one<{ status: string }>(`SELECT status FROM compliance.clearances WHERE trip_id = $1 FOR UPDATE`, [tripId]);
    const blocking = reasons.filter((r) => !r.startsWith('EWB_'));
    let status = current.status;
    if (blocking.length) status = 'BLOCKED';
    else if (unavailable) status = current.status === 'PROVISIONAL_E2' ? 'PROVISIONAL_E2' : 'PENDING';
    else status = 'CLEARED_E3';
    await sql.query(`UPDATE compliance.clearances SET status = $2, checks = $3, reasons = $4, cleared_at = CASE WHEN $2 = 'CLEARED_E3' THEN now() ELSE cleared_at END, updated_at = now() WHERE trip_id = $1`, [tripId, status, JSON.stringify(checks.map(({ check, outcome, detail }) => ({ check, outcome, detail }))), reasons]);
    await sql.query(`UPDATE exec.trips SET clearance_status = $2 WHERE id = $1`, [tripId, status]);
    const fresh = await sql.one<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    if (status === 'CLEARED_E3' && ['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD'].includes(fresh.state)) {
      await transitionTrip(sql, tripId, 'DISPATCH_CLEARED', { actorType: 'SYSTEM', reason: 'VAHAN + SARATHI verified (E3)' });
      await emit(sql, { type: 'compliance.cleared', aggregateType: 'trip', aggregateId: tripId, orgIds: await participants(sql, tripId), payload: { tripId } });
    } else if (status === 'BLOCKED' && fresh.state !== 'COMPLIANCE_HOLD' && ['AWARDED_PENDING_COMPLIANCE', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(fresh.state)) {
      await transitionTrip(sql, tripId, 'COMPLIANCE_HOLD', { actorType: 'SYSTEM', reason: blocking.join(', ') });
      await raiseException(sql, tripId, { kind: 'COMPLIANCE_HOLD', severity: 'HIGH', title: `Compliance hold: ${blocking.join(', ')}`, detail: { reasons: blocking }, dedupe: true });
      await emit(sql, { type: 'compliance.hold', aggregateType: 'trip', aggregateId: tripId, orgIds: await participants(sql, tripId), payload: { tripId, reasons: blocking } });
      await notifyOrg(sql, t.carrier_org_id, { template: 'compliance.hold', title: `${t.ref}: dispatch blocked`, body: `Fix before pickup: ${blocking.join(', ')}. Swap the vehicle/driver or renew the document.`, link: `/trips/${tripId}`, severity: 'CRITICAL' });
    } else if (status === 'PENDING' && unavailable) {
      await tripEvent(sql, tripId, { kind: 'COMPLIANCE', title: 'Registry (ULIP) unavailable — retrying; dispatcher may authorise a provisional E2 clearance', actorType: 'SYSTEM' });
      await enqueue(sql, 'compliance.clear', { tripId }, { runAt: new Date(Date.now() + 10 * 60_000), dedupeKey: `clear:${tripId}` });
    }
    return { status, reasons };
  });
}

registerJob('compliance.clear', async (p) => {
  await runClearance(String(p.tripId));
});

// Manual E2 gate clearance during a registry outage: documented, time-boxed to 24 h (F04).
export async function provisionalClearance(sql: Sql, actor: Actor, tripId: string, b: { note: string; fileId?: string | null }) {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1 FOR UPDATE`, [tripId]);
  if (!t || (t.carrier_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
  const c = await sql.one<{ status: string; reasons: string[] }>(`SELECT status, reasons FROM compliance.clearances WHERE trip_id = $1 FOR UPDATE`, [tripId]);
  if (c.status === 'CLEARED_E3') return { status: c.status };
  if (c.status === 'BLOCKED') throw unprocessable('CLEARANCE_BLOCKED', `Provisional clearance cannot override hard failures: ${c.reasons.join(', ')}`);
  if (c.status === 'E2_OVERDUE_HOLD') throw unprocessable('E2_SLA_EXPIRED', 'The 24-hour provisional window has expired; registry verification is required');
  await sql.query(
    `UPDATE compliance.clearances SET status = 'PROVISIONAL_E2', provisional_by = $2, provisional_at = now(), provisional_expires_at = now() + interval '24 hours', provisional_file_id = $3, provisional_note = $4, updated_at = now() WHERE trip_id = $1`,
    [tripId, actor.userId, b.fileId ?? null, b.note],
  );
  await sql.query(`UPDATE exec.trips SET clearance_status = 'PROVISIONAL_E2' WHERE id = $1`, [tripId]);
  await appendServerEvidence(sql, tripId, 'PROVISIONAL_CLEARANCE', { note: b.note, by: actor.name }, actor.isPlatform ? 'OPS' : 'PROXY', 'E2', b.fileId ?? null);
  if (['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD'].includes(t.state)) await transitionTrip(sql, tripId, 'DISPATCH_CLEARED', { actorType: actor.isPlatform ? 'OPS' : 'USER', actor, reason: 'Provisional E2 clearance (registry outage), 24 h SLA' });
  await enqueue(sql, 'compliance.e2_sla', { tripId }, { runAt: new Date(Date.now() + 24 * 3_600_000), dedupeKey: `e2sla:${tripId}` });
  await audit(sql, actor, { action: 'compliance.provisional_e2', entityType: 'trip', entityId: tripId, orgId: t.carrier_org_id, data: { note: b.note } });
  return { status: 'PROVISIONAL_E2' };
}

registerJob('compliance.e2_sla', async (p) => {
  const tripId = String(p.tripId);
  await runClearance(tripId).catch(() => undefined);
  await S.db.system(async (sql) => {
    const c = await sql.maybe<{ status: string; provisional_expires_at: Date | null }>(`SELECT status, provisional_expires_at FROM compliance.clearances WHERE trip_id = $1 FOR UPDATE`, [tripId]);
    if (!c || c.status !== 'PROVISIONAL_E2' || !c.provisional_expires_at || new Date(c.provisional_expires_at).getTime() > Date.now()) return;
    await sql.query(`UPDATE compliance.clearances SET status = 'E2_OVERDUE_HOLD', updated_at = now() WHERE trip_id = $1`, [tripId]);
    await sql.query(`UPDATE exec.trips SET clearance_status = 'E2_OVERDUE_HOLD' WHERE id = $1`, [tripId]);
    const t = await sql.one<{ state: TripState; ref: string; carrier_org_id: string }>(`SELECT state, ref, carrier_org_id FROM exec.trips WHERE id = $1`, [tripId]);
    if (['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(t.state)) await transitionTrip(sql, tripId, 'COMPLIANCE_HOLD', { actorType: 'SYSTEM', reason: 'Provisional E2 clearance exceeded its 24 h SLA without registry verification' });
    await raiseException(sql, tripId, { kind: 'E2_SLA_BREACH', severity: 'HIGH', title: 'Provisional clearance expired without E3 verification', dedupe: true });
    await notifyOrg(sql, S.platformOrgId, { template: 'compliance.e2_overdue', title: `${t.ref}: E2 SLA breached`, body: 'Trip moved to compliance hold.', link: `/ops/compliance`, severity: 'CRITICAL' });
  });
});

// Gate-out Part-B update (vehicle binding). A GSP outage keeps the Red Legal Hold — never bypassed (P3).
export async function updatePartB(tripId: string, actor: Actor): Promise<{ status: string; validUntil?: string; errorCode?: string }> {
  const ctx = await S.db.system(async (sql) => {
    const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    if (!t || (t.carrier_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
    const ewb = await sql.maybe<{ ewb_number: string | null; status: string }>(`SELECT ewb_number, status FROM compliance.eway_bills WHERE trip_id = $1`, [tripId]);
    const v = await sql.one<{ registration_no: string }>(`SELECT registration_no FROM fleet.vehicles WHERE id = $1`, [t.vehicle_id]);
    return { t, ewb, v };
  });
  if (!ctx.t.load.ewbRequired) return { status: 'NOT_REQUIRED' };
  if (!ctx.ewb?.ewb_number) {
    // Part-A failed or never staged: retry the whole clearance (it regenerates Part-A).
    await runClearance(tripId);
    const again = (await S.db.query<{ ewb_number: string | null }>(`SELECT ewb_number FROM compliance.eway_bills WHERE trip_id = $1`, [tripId]))[0];
    if (!again?.ewb_number) throw conflict('EWB_PART_A_MISSING', 'E-way bill Part-A could not be generated yet');
    ctx.ewb = { ewb_number: again.ewb_number, status: 'PART_A_STAGED' };
  }
  const r = await S.adapters.gsp.ewbUpdatePartB({ ewbNumber: ctx.ewb.ewb_number!, vehicleNo: ctx.v.registration_no, distanceKm: ctx.t.distance_km });
  return S.db.system(async (sql) => {
    if (!r.ok) {
      await sql.query(`UPDATE compliance.eway_bills SET last_error_code = $2, updated_at = now() WHERE trip_id = $1`, [tripId, r.errorCode]);
      await tripEvent(sql, tripId, { kind: 'COMPLIANCE', title: `Part-B update failed (${r.errorCode}) — Red Legal Hold stays on`, actorType: 'USER', actor });
      return { status: 'FAILED', errorCode: r.errorCode };
    }
    await sql.query(`UPDATE compliance.eway_bills SET status = 'ACTIVE', vehicle_no = $2, valid_until = $3, gsp_tx_id = $4, last_error_code = NULL, updated_at = now() WHERE trip_id = $1`, [tripId, ctx.v.registration_no, r.validUntil, r.txId]);
    await sql.query(`UPDATE exec.trips SET ewb_status = 'ACTIVE' WHERE id = $1`, [tripId]);
    await tripEvent(sql, tripId, { kind: 'COMPLIANCE', title: `E-way bill ${ctx.ewb!.ewb_number} Part-B active for ${ctx.v.registration_no} until ${r.validUntil.slice(0, 16).replace('T', ' ')} UTC`, actorType: actor.isPlatform ? 'OPS' : 'USER', actor });
    await audit(sql, actor, { action: 'ewb.part_b', entityType: 'trip', entityId: tripId, orgId: ctx.t.carrier_org_id, data: { ewb: ctx.ewb!.ewb_number } });
    return { status: 'ACTIVE', validUntil: r.validUntil };
  });
}

// Daily: expire lapsed credentials, warn 30/15/7 days ahead (Regulatory Intelligence).
export async function credentialExpiryScan(): Promise<{ expired: number; warned: number }> {
  return S.db.system(async (sql) => {
    const expired = await sql.query<{ id: string; org_id: string; type: string; subject_type: string; subject_id: string }>(
      `UPDATE trust.credentials SET status = 'EXPIRED' WHERE status IN ('VERIFIED','PENDING') AND valid_to < current_date RETURNING id, org_id, type, subject_type, subject_id`,
    );
    for (const c of expired) {
      await sql.query(`INSERT INTO trust.trust_events (org_id, subject_type, subject_id, kind, delta, reason, ref_type, ref_id) VALUES ($1, $2, $3, 'CREDENTIAL_EXPIRED', -2, $4, 'credential', $5)`, [c.org_id, c.subject_type, c.subject_id, `${c.type} expired`, c.id]);
      await notifyOrg(sql, c.org_id, { template: 'credential.expired', title: `${c.type.replace(/_/g, ' ')} expired`, body: 'Dispatch with this vehicle/driver is blocked until a renewed document is uploaded.', link: '/fleet/compliance', severity: 'CRITICAL' }, ['OWNER', 'ADMIN', 'DISPATCHER']);
    }
    const soon = await sql.query<{ id: string; org_id: string; type: string; valid_to: string; days: number }>(
      `SELECT id, org_id, type, valid_to, (valid_to - current_date) AS days FROM trust.credentials WHERE status = 'VERIFIED' AND (valid_to - current_date) IN (30, 15, 7, 3, 1)`,
    );
    for (const c of soon) {
      await notifyOrg(sql, c.org_id, { template: 'credential.expiring', title: `${c.type.replace(/_/g, ' ')} expires in ${c.days} days`, body: `Valid until ${c.valid_to}. Renew it to avoid dispatch blocks.`, link: '/fleet/compliance', severity: c.days <= 7 ? 'WARNING' : 'INFO' }, ['OWNER', 'ADMIN']);
      await emit(sql, { type: 'credential.expiring', aggregateType: 'credential', aggregateId: c.id, orgIds: [c.org_id], payload: { credentialId: c.id, type: c.type, validTo: c.valid_to, days: c.days } });
    }
    return { expired: expired.length, warned: soon.length };
  });
}

export async function complianceOverview(sql: Sql) {
  const holds = await sql.query(
    `SELECT t.id, t.ref, t.state, t.clearance_status, t.ewb_status, t.planned_pickup_at, c.reasons, c.provisional_expires_at, o.name AS carrier
       FROM exec.trips t JOIN compliance.clearances c ON c.trip_id = t.id JOIN core.orgs o ON o.id = t.carrier_org_id
      WHERE t.state IN ('AWARDED_PENDING_COMPLIANCE','COMPLIANCE_HOLD','DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING')
        AND (c.status <> 'CLEARED_E3' OR t.ewb_status NOT IN ('NOT_REQUIRED','ACTIVE')) ORDER BY t.planned_pickup_at`,
  );
  const expiring = await sql.query(
    `SELECT c.id, c.type, c.subject_type, c.valid_to, (c.valid_to - current_date) AS days_left, o.name AS org_name
       FROM trust.credentials c JOIN core.orgs o ON o.id = c.org_id WHERE c.status IN ('VERIFIED','PENDING') AND c.valid_to < current_date + 30 ORDER BY c.valid_to LIMIT 100`,
  );
  const pending = await sql.query(
    `SELECT c.id, c.type, c.subject_type, c.subject_id, c.number_masked, c.valid_to, c.file_id, c.created_at, o.name AS org_name, o.id AS org_id
       FROM trust.credentials c JOIN core.orgs o ON o.id = c.org_id WHERE c.status = 'PENDING' ORDER BY c.created_at LIMIT 100`,
  );
  const checks = await sql.query(`SELECT check_name, outcome, count(*)::int AS n FROM compliance.check_log WHERE created_at > now() - interval '24 hours' GROUP BY 1, 2 ORDER BY 1, 2`);
  return { holds, expiring, pending, checks };
}

// Ops manual verification of an uploaded document (E2, document-checked by a human).
export async function reviewCredential(sql: Sql, actor: Actor, credentialId: string, approve: boolean, note: string) {
  const c = await sql.maybe<{ id: string; org_id: string; type: string; subject_type: string; subject_id: string }>(`SELECT * FROM trust.credentials WHERE id = $1 FOR UPDATE`, [credentialId]);
  if (!c) throw notFound('Credential');
  if (approve) {
    await sql.query(`UPDATE trust.credentials SET status = 'VERIFIED', verification_tier = 'E2', source = 'OPS_DOCUMENT_REVIEW', verified_at = now(), ttl_expires_at = now() + interval '90 days', evidence_hash = encode(sha256(convert_to(id::text || now()::text, 'UTF8')), 'hex'), notes = $2 WHERE id = $1`, [credentialId, note]);
    if (c.subject_type === 'ORG' && ['ORG_PAN', 'ORG_GSTIN'].includes(c.type)) {
      await sql.query(`UPDATE core.orgs SET kyc_status = 'VERIFIED', settings = settings || jsonb_build_object('panVerified', true) WHERE id = $1 AND $2 = 'ORG_PAN'`, [c.org_id, c.type]);
    }
    if (c.subject_type === 'ORG' && c.type === 'ORG_TDS_DECL') await sql.query(`UPDATE core.orgs SET settings = settings || '{"tdsDeclaration": true}' WHERE id = $1`, [c.org_id]);
    if (c.subject_type === 'ORG' && c.type === 'ORG_PA_KYC') await sql.query(`UPDATE core.orgs SET settings = settings || '{"paKycVerified": true}' WHERE id = $1`, [c.org_id]);
    if (c.subject_type === 'SERVICE_POINT') await sql.query(`UPDATE market.service_points SET verified = true, verification_tier = 'E2' WHERE id = $1`, [c.subject_id]);
  } else {
    await sql.query(`UPDATE trust.credentials SET status = 'REJECTED', notes = $2 WHERE id = $1`, [credentialId, note]);
  }
  await notify(sql, { orgId: c.org_id, template: 'credential.reviewed', title: `${c.type.replace(/_/g, ' ')} ${approve ? 'verified' : 'rejected'}`, body: note, severity: approve ? 'SUCCESS' : 'WARNING', link: '/settings/verification' });
  await audit(sql, actor, { action: approve ? 'credential.approved' : 'credential.rejected', entityType: 'credential', entityId: credentialId, orgId: c.org_id, data: { note } });
}
