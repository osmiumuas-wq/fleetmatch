// Control Tower trip API: role-scoped trip view, milestones (Mode B proxy), telemetry, exceptions, handoff,
// abort/rescue, compliance actions, advances, disputes, share links, ratings and trip documents.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { ACTIVE_TRIP_STATES, HALT_REASONS } from '@fleetmatch/shared';
import { auth, IdParams, Paging, paging } from '../lib/http.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf, type Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { S } from '../platform/services.ts';
import { ingestTelemetry, issueShareToken, raiseException, resolveException, resolveQuarantine, type TripRow } from '../modules/exec.ts';
import { abortAndRescue, carrierWithdraw, handoff } from '../modules/freight.ts';
import { proxyMilestone, MILESTONES } from '../modules/pod.ts';
import { provisionalClearance, runClearance, updatePartB } from '../modules/compliance.ts';
import { disburseAdvance, openDispute, recordUtr, runAudit } from '../modules/settlement.ts';
import { rateTrip } from '../modules/trust.ts';
import { renderTripDocument } from '../modules/documents.ts';
import type { Sql } from '../db/client.ts';

async function visibleTrip(sql: Sql, actor: Actor, id: string): Promise<TripRow> {
  const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [id]); // RLS: participants only
  if (!t) throw notFound('Trip');
  if (actor.role === 'DRIVER' && t.driver_id !== actor.driverId) throw notFound('Trip');
  return t;
}

export async function tripView(actor: Actor, id: string) {
  const base = await S.db.tx(tenantOf(actor), async (sql) => {
    const t = await visibleTrip(sql, actor, id);
    const role = actor.isPlatform ? 'PLATFORM' : actor.role === 'DRIVER' ? 'DRIVER' : actor.orgId === t.shipper_org_id ? 'SHIPPER' : 'CARRIER';
    const events = await sql.query(`SELECT seq, at, kind, from_state, to_state, actor_type, title, detail, lat, lon FROM exec.trip_events WHERE trip_id = $1 ORDER BY seq`, [id]);
    const evidence = await sql.query(
      `SELECT e.id, e.device_session_seq, e.seq, e.event_type, e.grade, e.ack_state, e.quarantine_reason, e.created_utc, e.received_at, e.media_file_id, e.source, e.entry_hash, e.prev_hash, e.payload_canonical, r.resolution
         FROM exec.evidence e LEFT JOIN exec.evidence_resolutions r ON r.evidence_id = e.id WHERE e.trip_id = $1 ORDER BY e.device_session_seq, e.seq`,
      [id],
    );
    const exceptions = await sql.query(`SELECT * FROM exec.exceptions WHERE trip_id = $1 ORDER BY opened_at DESC`, [id]);
    // Envelopes are RLS-scoped to payer/payee: shipper sees its leg, carrier its leg, platform both (P7).
    const envelopes = role === 'DRIVER' ? [] : await sql.query(`SELECT id, leg, amount_minor, gst_regime, gst_minor, tds_section, tds_minor, currency FROM freight.envelopes WHERE trip_id = $1`, [id]);
    const amendments = role === 'DRIVER' ? [] : await sql.query(`SELECT id, envelope_id, kind, amount_minor, reason, status, created_at FROM freight.envelope_amendments WHERE trip_id = $1 ORDER BY created_at`, [id]);
    const invoices = role === 'DRIVER' ? [] : await sql.query(`SELECT id, number, kind, taxable_minor, gst_regime, igst_minor, cgst_minor, sgst_minor, total_minor, tds_section, tds_minor, reverse_charge, status, issued_at FROM ledger.invoices WHERE trip_id = $1 ORDER BY issued_at`, [id]);
    const disputes = role === 'DRIVER' ? [] : await sql.query(`SELECT id, ref, type, status, claimed_minor, resolution, resolved_minor, sla_due_at, created_at FROM risk.disputes WHERE trip_id = $1 ORDER BY created_at DESC`, [id]);
    const advances = role === 'CARRIER' || role === 'PLATFORM' ? await sql.query(`SELECT id, kind, amount_minor, status, created_at FROM ledger.advances WHERE trip_id = $1`, [id]) : [];
    return { t, role, events, evidence, exceptions, envelopes, amendments, invoices, disputes, advances };
  });
  const t = base.t;
  // Cross-tenant joins (names, telemetry, compliance) via a system read after the RLS check above.
  const extra = await S.db.system(async (sql) => {
    const vehicle = await sql.maybe(`SELECT id, registration_no, vehicle_class, body_type, make, model FROM fleet.vehicles WHERE id = $1`, [t.vehicle_id]);
    const driver = await sql.maybe(`SELECT id, name, phone_masked, rating_avg, rating_count, languages, safety_score, device_id IS NOT NULL AS has_device FROM fleet.drivers WHERE id = $1`, [t.driver_id]);
    const orgs = await sql.query<{ id: string; name: string; trust_score: number; rating_avg: number | null; type: string }>(`SELECT id, name, trust_score, rating_avg, type FROM core.orgs WHERE id = ANY($1)`, [[t.shipper_org_id, t.carrier_org_id]]);
    const positions = await sql.query(`SELECT lat, lon, speed_kmh, recorded_at FROM exec.telemetry WHERE trip_id = $1 ORDER BY recorded_at DESC LIMIT 400`, [t.id]);
    const clearance = await sql.maybe(`SELECT status, checks, reasons, provisional_expires_at, provisional_note, cleared_at FROM compliance.clearances WHERE trip_id = $1`, [t.id]);
    const ewb = await sql.maybe(`SELECT ewb_number, status, vehicle_no, valid_until, last_error_code FROM compliance.eway_bills WHERE trip_id = $1`, [t.id]);
    const audit3 = await sql.maybe(`SELECT rate_ok, proof_ok, invoice_ok, result, details, audited_at FROM ledger.audits WHERE trip_id = $1`, [t.id]);
    const ship = await sql.one<{ ref: string; consignee: Record<string, unknown>; deliver_by: Date; pickup_from: Date; pickup_to: Date; settlement_track: string; kind: string; parent_shipment_id: string | null; temp_min_c: string | null; temp_max_c: string | null }>(`SELECT ref, consignee, deliver_by, pickup_from, pickup_to, settlement_track, kind, parent_shipment_id, temp_min_c, temp_max_c FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
    const podToken = await sql.maybe(`SELECT pin_attempts, locked_at, consumed_at, expires_at FROM exec.share_tokens WHERE trip_id = $1 AND kind = 'POD' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [t.id]);
    const ratings = await sql.query(`SELECT ratee_type, stars, tags, comment, rater_org_id FROM trust.ratings WHERE context_type = 'TRIP' AND context_id = $1`, [t.id]);
    return { vehicle, driver, orgs, positions: positions.reverse(), clearance, ewb, audit3, ship, podToken, ratings };
  });
  const own = (leg: string) => base.envelopes.find((e) => e.leg === leg);
  const legFor = base.role === 'SHIPPER' ? 'SHIPPER_PLATFORM' : base.role === 'CARRIER' ? 'PLATFORM_CARRIER' : null;
  const commercial =
    base.role === 'DRIVER'
      ? { access: 'REDACTED_ROLE_SCOPE' }
      : base.role === 'PLATFORM'
        ? { access: 'PLATFORM', legs: base.envelopes, amendments: base.amendments }
        : own(legFor!)
          ? { access: 'OWN_LEG', leg: own(legFor!), amendments: base.amendments.filter((a) => a.envelope_id === own(legFor!)!.id) }
          : { access: 'REDACTED_ROLE_SCOPE' };
  const consignee = { ...(extra.ship.consignee ?? {}) } as Record<string, unknown>;
  delete consignee.phoneVaultId;
  return {
    trip: { ...t, load: t.load },
    role: base.role,
    shipment: { id: t.shipment_id, ref: extra.ship.ref, kind: extra.ship.kind, parentShipmentId: extra.ship.parent_shipment_id, deliverBy: extra.ship.deliver_by, pickupFrom: extra.ship.pickup_from, pickupTo: extra.ship.pickup_to, settlementTrack: extra.ship.settlement_track, tempMinC: extra.ship.temp_min_c === null ? null : Number(extra.ship.temp_min_c), tempMaxC: extra.ship.temp_max_c === null ? null : Number(extra.ship.temp_max_c), consignee: base.role === 'DRIVER' ? { name: consignee.name } : consignee },
    vehicle: extra.vehicle,
    driver: extra.driver,
    shipper: extra.orgs.find((o) => o.id === t.shipper_org_id),
    carrier: extra.orgs.find((o) => o.id === t.carrier_org_id),
    events: base.events,
    evidence: base.evidence.map((e) => ({ ...e, payload: safeJson(e.payload_canonical as string), payload_canonical: undefined })),
    exceptions: base.exceptions,
    positions: extra.positions,
    clearance: extra.clearance,
    ewb: extra.ewb,
    audit: extra.audit3,
    pod: extra.podToken,
    ratings: extra.ratings,
    commercial,
    invoices: base.invoices,
    disputes: base.disputes,
    advances: base.advances,
  };
}

function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export function registerTripRoutes(app: App) {
  const tags = ['Control Tower'];

  app.get('/api/v1/trips', { schema: { tags, querystring: T.Intersect([Paging, T.Object({ active: T.Optional(T.Boolean()) })]) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:view', 'trip:driver');
    const { limit, offset } = paging(req.query);
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(
        `SELECT t.id, t.ref, t.state, t.execution_mode, t.load->'origin'->>'name' AS origin_name, t.load->'destination'->>'name' AS dest_name, t.load->>'vehicleClass' AS vehicle_class,
                t.load->>'registrationNo' AS registration_no, t.planned_pickup_at, t.planned_delivery_at, t.eta_at, t.progress_pct, t.risk_level, t.open_exceptions, t.clearance_status, t.ewb_status,
                t.pod_grade, t.last_lat, t.last_lon, t.last_ping_at, t.distance_km, t.sla, t.created_at, t.shipper_org_id, t.carrier_org_id
           FROM exec.trips t
          WHERE ($1::text IS NULL OR t.state = $1) AND ($2::boolean IS NOT TRUE OR t.state = ANY($3)) AND ($4::uuid IS NULL OR t.driver_id = $4)
            AND ($5::text IS NULL OR t.ref ILIKE '%' || $5 || '%' OR t.load->'origin'->>'name' ILIKE '%' || $5 || '%' OR t.load->'destination'->>'name' ILIKE '%' || $5 || '%')
          ORDER BY t.created_at DESC LIMIT $6 OFFSET $7`,
        [req.query.status ?? null, req.query.active ?? null, ACTIVE_TRIP_STATES, actor.role === 'DRIVER' ? actor.driverId : null, req.query.q ?? null, limit, offset],
      ),
    );
  });

  app.get('/api/v1/trips/:id', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:view', 'trip:driver');
    return tripView(actor, req.params.id);
  });

  // Mode B (proxy dispatcher / SMS / phone) and ops milestones — sealed into the server evidence chain at E2.
  app.post(
    '/api/v1/trips/:id/milestones',
    {
      schema: {
        tags,
        params: IdParams,
        body: T.Object({ event: T.Union(MILESTONES.map((m) => T.Literal(m))), note: T.Optional(T.String({ maxLength: 300 })), lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), fileId: T.Optional(T.String({ format: 'uuid' })), seal: T.Optional(T.String({ maxLength: 40 })), packages: T.Optional(T.Integer({ minimum: 0 })), reason: T.Optional(T.Union(HALT_REASONS.map((h) => T.Literal(h)))) }),
      },
    },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'trip:dispatch', 'ops:tower');
      await S.db.system((sql) => proxyMilestone(sql, actor, req.params.id, req.body));
      return tripView(actor, req.params.id);
    },
  );

  // Telemetry relay for Mode B (GPS device vendors / SIM tracking webhooks) and the simulator.
  app.post(
    '/api/v1/trips/:id/telemetry',
    { schema: { tags, params: IdParams, body: T.Object({ points: T.Array(T.Object({ lat: T.Number(), lon: T.Number(), recordedAt: T.String(), speedKmh: T.Optional(T.Number()), heading: T.Optional(T.Number()), accuracyM: T.Optional(T.Number()) }), { minItems: 1, maxItems: 500 }), source: T.Optional(T.String({ maxLength: 20 })) }) } },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'trip:dispatch', 'trip:driver', 'ops:tower');
      return S.db.system(async (sql) => {
        const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [req.params.id]);
        if (!t || (t.carrier_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
        if (actor.role === 'DRIVER' && t.driver_id !== actor.driverId) throw forbidden('Not your trip');
        return ingestTelemetry(sql, t, t.vehicle_id, t.carrier_org_id, req.body.points, req.body.source ?? (actor.role === 'DRIVER' ? 'APP' : 'PROXY'));
      });
    },
  );

  app.post('/api/v1/trips/:id/exceptions', { schema: { tags, params: IdParams, body: T.Object({ kind: T.String({ maxLength: 40 }), severity: T.Union([T.Literal('LOW'), T.Literal('MEDIUM'), T.Literal('HIGH'), T.Literal('CRITICAL')]), title: T.String({ maxLength: 200 }), reason: T.Optional(T.String()) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:tower', 'shipment:view');
    const id = await S.db.system(async (sql) => {
      const t = await sql.maybe<{ id: string }>(`SELECT t.id FROM exec.trips t JOIN exec.trip_participants p ON p.trip_id = t.id WHERE t.id = $1 AND p.org_id = $2`, [req.params.id, actor.orgId]);
      if (!t && !actor.isPlatform) throw notFound('Trip');
      return raiseException(sql, req.params.id, { ...req.body, detail: { raisedBy: actor.name } });
    });
    return reply.status(201).send({ id });
  });

  app.post('/api/v1/exceptions/:id/resolve', { schema: { tags, params: IdParams, body: T.Object({ resolution: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:tower');
    await S.db.system(async (sql) => {
      const ex = await sql.maybe<{ trip_id: string }>(`SELECT e.trip_id FROM exec.exceptions e JOIN exec.trip_participants p ON p.trip_id = e.trip_id WHERE e.id = $1 AND (p.org_id = $2 OR $3)`, [req.params.id, actor.orgId, actor.isPlatform]);
      if (!ex) throw notFound('Exception');
      await resolveException(sql, actor, req.params.id, req.body.resolution);
    });
    return { ok: true };
  });

  app.post('/api/v1/exceptions/:id/acknowledge', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:tower');
    await S.db.system((sql) => sql.query(`UPDATE exec.exceptions SET status = 'ACKNOWLEDGED', acknowledged_at = now(), acknowledged_by = $2 WHERE id = $1 AND status = 'OPEN'`, [req.params.id, actor.userId]));
    return { ok: true };
  });

  app.post('/api/v1/evidence/:id/resolve', { schema: { tags: ['TrustGraph'], params: IdParams, body: T.Object({ resolution: T.Union([T.Literal('ACCEPTED_AFTER_REVIEW'), T.Literal('RECAPTURED'), T.Literal('REJECTED')]), note: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:tower', 'trip:dispatch');
    await S.db.system((sql) => resolveQuarantine(sql, actor, req.params.id, req.body.resolution, req.body.note));
    return { ok: true };
  });

  app.post('/api/v1/trips/:id/handoff', { schema: { tags, params: IdParams, body: T.Object({ newDriverId: T.String({ format: 'uuid' }), newVehicleId: T.Optional(T.String({ format: 'uuid' })), reason: T.String({ minLength: 3, maxLength: 200 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch');
    return S.db.system((sql) => handoff(sql, actor, req.params.id, req.body));
  });

  app.post('/api/v1/trips/:id/abort-rescue', { schema: { tags, params: IdParams, body: T.Object({ reason: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:tower');
    return S.db.system(async (sql) => {
      const t = await sql.maybe<{ carrier_org_id: string }>(`SELECT carrier_org_id FROM exec.trips WHERE id = $1`, [req.params.id]);
      if (!t || (t.carrier_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
      return abortAndRescue(sql, actor, req.params.id, req.body.reason);
    });
  });

  app.post('/api/v1/trips/:id/withdraw', { schema: { tags, params: IdParams, body: T.Object({ reason: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'tender:accept', 'trip:dispatch');
    return S.db.system((sql) => carrierWithdraw(sql, actor, req.params.id, req.body.reason));
  });

  // ---------------------------------------------------------------- compliance actions (S08)
  app.post('/api/v1/trips/:id/compliance/recheck', { schema: { tags: ['Compliance'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:compliance');
    await S.db.tx(tenantOf(actor), (sql) => visibleTrip(sql, actor, req.params.id));
    return runClearance(req.params.id);
  });
  app.post('/api/v1/trips/:id/gate-clearance', { schema: { tags: ['Compliance'], params: IdParams, summary: 'Provisional E2 clearance during a registry outage (24 h SLA)', body: T.Object({ note: T.String({ minLength: 5, maxLength: 300 }), fileId: T.Optional(T.String({ format: 'uuid' })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:compliance');
    return S.db.system((sql) => provisionalClearance(sql, actor, req.params.id, req.body));
  });
  app.post('/api/v1/trips/:id/ewb/part-b', { schema: { tags: ['Compliance'], params: IdParams, summary: 'Bind the vehicle to the e-way bill (clears the Red Legal Hold)' } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:dispatch', 'ops:compliance');
    return updatePartB(req.params.id, actor);
  });

  // ---------------------------------------------------------------- finance on a trip
  app.post('/api/v1/trips/:id/advances', { schema: { tags: ['Finance'], params: IdParams, body: T.Object({ kind: T.Union([T.Literal('FUEL'), T.Literal('BATA'), T.Literal('TOLL'), T.Literal('OTHER')]), amountMinor: T.Integer({ minimum: 10000, maximum: 50_000_000 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:manage', 'trip:dispatch');
    const r = await S.db.system((sql) => disburseAdvance(sql, actor, req.params.id, req.body));
    return reply.status(201).send(r);
  });
  app.post('/api/v1/trips/:id/utr', { schema: { tags: ['Finance'], params: IdParams, body: T.Object({ utr: T.String({ minLength: 8, maxLength: 30 }), amountMinor: T.Integer({ minimum: 1 }), paidOn: T.String({ format: 'date' }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:manage');
    return S.db.system((sql) => recordUtr(sql, actor, req.params.id, req.body));
  });
  app.post('/api/v1/trips/:id/disputes', { schema: { tags: ['Disputes'], params: IdParams, body: T.Object({ type: T.String({ maxLength: 30 }), claimedMinor: T.Integer({ minimum: 0, maximum: 1_000_000_000 }), description: T.String({ minLength: 10, maxLength: 2000 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'dispute:raise');
    const r = await S.db.system((sql) => openDispute(sql, actor, req.params.id, req.body));
    return reply.status(201).send(r);
  });
  app.post('/api/v1/trips/:id/audit', { schema: { tags: ['Finance'], params: IdParams, body: T.Object({ override: T.Optional(T.Boolean()), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    return runAudit(req.params.id, req.body.override ? { actor, note: req.body.note ?? 'Ops E3 aging release after evidence review' } : null);
  });

  // ---------------------------------------------------------------- share links (consignee tracking)
  app.post('/api/v1/trips/:id/share-links', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:view', 'ops:tower');
    return S.db.system(async (sql) => {
      const t = await sql.maybe<TripRow>(`SELECT * FROM exec.trips WHERE id = $1`, [req.params.id]);
      if (!t || (t.shipper_org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Trip');
      const { token } = await issueShareToken(sql, t.id, 'TRACK', new Date(new Date(t.planned_delivery_at).getTime() + 7 * 86400_000), 'Consignee tracking');
      await audit(sql, actor, { action: 'trip.share_link_created', entityType: 'trip', entityId: t.id, orgId: t.shipper_org_id });
      return { trackUrl: `${S.cfg.apiBaseUrl}/c/t/${token}` };
    });
  });

  app.post(
    '/api/v1/trips/:id/ratings',
    { schema: { tags: ['TrustGraph'], params: IdParams, body: T.Object({ rateeType: T.Union([T.Literal('ORG'), T.Literal('DRIVER')]), stars: T.Integer({ minimum: 1, maximum: 5 }), tags: T.Optional(T.Array(T.String({ maxLength: 30 }), { maxItems: 8 })), comment: T.Optional(T.String({ maxLength: 500 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'trip:view');
      await S.db.system((sql) => rateTrip(sql, actor, req.params.id, req.body));
      return reply.status(201).send({ ok: true });
    },
  );

  // Role-scoped PDFs: consignment note (LR) per leg, POD receipt, invoices.
  app.get('/api/v1/trips/:id/documents/:doc', { schema: { tags: ['Documents'], params: T.Object({ id: T.String({ format: 'uuid' }), doc: T.Union([T.Literal('lr'), T.Literal('pod'), T.Literal('invoice')]) }), querystring: T.Object({ invoiceId: T.Optional(T.String({ format: 'uuid' })) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:view', 'trip:driver');
    await S.db.tx(tenantOf(actor), (sql) => visibleTrip(sql, actor, req.params.id));
    const pdf = await renderTripDocument(actor, req.params.id, req.params.doc, req.query.invoiceId ?? null);
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${req.params.doc}-${req.params.id.slice(0, 8)}.pdf"`).send(pdf);
  });
}
