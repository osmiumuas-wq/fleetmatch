// Paperwork, FASTag & tolls, EXIM port/container jobs, e-challans, renewals and the regulatory register.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { CONTAINER_TYPES, DOCUMENTS, EXIM_MILESTONES, EXIM_PORTS, HAZMAT_CLASSES, PAPERWORK_RULES, TOLL_CATEGORY_LABEL, TOLL_PLAZAS, delhiEccMinor, estimateTolls, inDelhi, placeByCode, plazaRateMinor, vehicleClass, type TollCategory } from '@fleetmatch/shared';
import { auth, IdParams } from '../lib/http.ts';
import { badRequest, forbidden, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf, type Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { S } from '../platform/services.ts';
import type { Sql } from '../db/client.ts';
import { disputeToll, linkFastag, rechargeFastag, tollOverview } from '../modules/tolls.ts';
import { addContainer, addEvent, createJob, jobDetail, loadJob, notifyChaAssigned, recordVgm, syncJob, upsertDocument } from '../modules/exim.ts';
import { actOnChallan, checklist, driverPapers, generateContainerDoc, generatePaperwork, renewals, syncChallans } from '../modules/paperwork.ts';

const Uuid = T.String({ format: 'uuid' });
const pdfReply = (reply: import('fastify').FastifyReply, r: { pdf: Buffer; filename: string }) => reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${r.filename}"`).send(r.pdf);

// Who may see a load's paperwork: shipper, assigned carrier (and its driver), CHA of the linked EXIM job, platform.
async function assertShipmentAccess(sql: Sql, actor: Actor, shipmentId: string, write = false) {
  const s = await sql.maybe<{ org_id: string }>(`SELECT org_id FROM freight.shipments WHERE id = $1`, [shipmentId]);
  if (!s) throw notFound('Shipment');
  if (actor.isPlatform || s.org_id === actor.orgId) return { role: 'SHIPPER' as const };
  const trip = await sql.maybe<{ carrier_org_id: string; driver_id: string }>(`SELECT carrier_org_id, driver_id FROM exec.trips WHERE shipment_id = $1 ORDER BY created_at DESC LIMIT 1`, [shipmentId]);
  if (trip && trip.carrier_org_id === actor.orgId && (actor.role !== 'DRIVER' || actor.driverId === trip.driver_id)) return { role: 'CARRIER' as const };
  const cha = await sql.maybe(`SELECT 1 FROM freight.shipment_paperwork p JOIN exim.jobs j ON j.id = p.exim_job_id WHERE p.shipment_id = $1 AND j.cha_org_id = $2`, [shipmentId, actor.orgId]);
  if (cha && !write) return { role: 'CHA' as const };
  throw notFound('Shipment');
}

export function registerPaperworkRoutes(app: App) {
  // ---------------------------------------------------------------- catalogue & reference
  app.get('/api/v1/paperwork/reference', { schema: { tags: ['Paperwork'] } }, async (req) => {
    auth(req);
    return { documents: DOCUMENTS, rules: PAPERWORK_RULES, hazmatClasses: HAZMAT_CLASSES, containerTypes: CONTAINER_TYPES, ports: EXIM_PORTS, milestones: EXIM_MILESTONES, tollCategories: TOLL_CATEGORY_LABEL };
  });

  // ---------------------------------------------------------------- per-load checklist & generators
  app.get('/api/v1/shipments/:id/paperwork', { schema: { tags: ['Paperwork'], params: IdParams, querystring: T.Object({ tripId: T.Optional(Uuid) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.system(async (sql) => {
      await assertShipmentAccess(sql, actor, req.params.id);
      return checklist(sql, req.params.id, req.query.tripId ?? null);
    });
  });

  app.put(
    '/api/v1/shipments/:id/paperwork',
    { schema: { tags: ['Paperwork'], params: IdParams, body: T.Object({ supplyType: T.Optional(T.Union(['SALE', 'STOCK_TRANSFER', 'JOB_WORK', 'SALES_RETURN', 'EXHIBITION', 'APPROVAL'].map((x) => T.Literal(x)))), dims: T.Optional(T.Union([T.Null(), T.Object({ lengthM: T.Optional(T.Number({ minimum: 0, maximum: 80 })), widthM: T.Optional(T.Number({ minimum: 0, maximum: 15 })), heightM: T.Optional(T.Number({ minimum: 0, maximum: 10 })) })])), unNumber: T.Optional(T.Union([T.Null(), T.String({ pattern: '^[0-9]{4}$' })])), multiConsignment: T.Optional(T.Boolean()), invoiceNo: T.Optional(T.Union([T.Null(), T.String({ maxLength: 40 })])), invoiceDate: T.Optional(T.Union([T.Null(), T.String({ format: 'date' })])), packing: T.Optional(T.Array(T.Object({ description: T.String({ maxLength: 120 }), packages: T.Optional(T.Integer({ minimum: 0 })), packageType: T.Optional(T.String({ maxLength: 20 })), netKg: T.Optional(T.Number({ minimum: 0 })), grossKg: T.Optional(T.Number({ minimum: 0 })), dims: T.Optional(T.String({ maxLength: 40 })), marks: T.Optional(T.String({ maxLength: 40 })) }), { maxItems: 100 })), eximJobId: T.Optional(T.Union([T.Null(), Uuid])) }) } },
    async (req) => {
      const actor = auth(req);
      const b = req.body;
      return S.db.system(async (sql) => {
        const a = await assertShipmentAccess(sql, actor, req.params.id, true);
        if (a.role !== 'SHIPPER') throw forbidden('Only the shipper can change the cargo declaration');
        const s = await sql.one<{ org_id: string }>(`SELECT org_id FROM freight.shipments WHERE id = $1`, [req.params.id]);
        if (b.eximJobId) {
          const j = await sql.maybe<{ org_id: string }>(`SELECT org_id FROM exim.jobs WHERE id = $1`, [b.eximJobId]);
          if (!j || j.org_id !== s.org_id) throw badRequest('INVALID_EXIM_JOB', 'Link an EXIM job that belongs to the same shipper');
        }
        await sql.query(
          `INSERT INTO freight.shipment_paperwork (shipment_id, org_id, supply_type, dims, un_number, multi_consignment, invoice_no, invoice_date, packing, exim_job_id)
           VALUES ($1, $2, coalesce($3, 'SALE'), $4, $5, coalesce($6, false), $7, $8, coalesce($9, '[]'::jsonb), $10)
           ON CONFLICT (shipment_id) DO UPDATE SET supply_type = coalesce($3, freight.shipment_paperwork.supply_type), dims = CASE WHEN $11 THEN $4 ELSE freight.shipment_paperwork.dims END,
             un_number = CASE WHEN $12 THEN $5 ELSE freight.shipment_paperwork.un_number END, multi_consignment = coalesce($6, freight.shipment_paperwork.multi_consignment),
             invoice_no = CASE WHEN $13 THEN $7 ELSE freight.shipment_paperwork.invoice_no END, invoice_date = CASE WHEN $13 THEN $8 ELSE freight.shipment_paperwork.invoice_date END,
             packing = coalesce($9, freight.shipment_paperwork.packing), exim_job_id = CASE WHEN $14 THEN $10 ELSE freight.shipment_paperwork.exim_job_id END, updated_at = now()`,
          [req.params.id, s.org_id, b.supplyType ?? null, b.dims === undefined ? null : JSON.stringify(b.dims), b.unNumber ?? null, b.multiConsignment ?? null, b.invoiceNo ?? null, b.invoiceDate ?? null, b.packing ? JSON.stringify(b.packing) : null, b.eximJobId ?? null, b.dims !== undefined, b.unNumber !== undefined, b.invoiceNo !== undefined, b.eximJobId !== undefined],
        );
        if (b.eximJobId) await sql.query(`UPDATE exim.jobs SET shipment_id = $2 WHERE id = $1 AND shipment_id IS NULL`, [b.eximJobId, req.params.id]);
        await audit(sql, actor, { action: 'paperwork.profile', entityType: 'shipment', entityId: req.params.id, data: b as Record<string, unknown> });
        return checklist(sql, req.params.id);
      });
    },
  );

  app.post('/api/v1/shipments/:id/paperwork/documents', { schema: { tags: ['Paperwork'], params: IdParams, body: T.Object({ code: T.String({ maxLength: 40 }), fileId: T.Optional(Uuid), number: T.Optional(T.String({ maxLength: 60 })), validUntil: T.Optional(T.String()), tripId: T.Optional(Uuid) }) } }, async (req, reply) => {
    const actor = auth(req);
    if (!DOCUMENTS.some((d) => d.code === req.body.code)) throw badRequest('UNKNOWN_DOCUMENT', 'Unknown document type');
    if (!req.body.fileId && !req.body.number) throw badRequest('DOCUMENT_EMPTY', 'Attach a file or enter the document number');
    const r = await S.db.system(async (sql) => {
      await assertShipmentAccess(sql, actor, req.params.id, true);
      if (req.body.fileId) {
        const f = await sql.maybe<{ org_id: string }>(`SELECT org_id FROM core.files WHERE id = $1`, [req.body.fileId]);
        if (!f || f.org_id !== actor.orgId) throw notFound('File');
      }
      const row = await sql.one<{ id: string }>(`INSERT INTO freight.trip_documents (org_id, shipment_id, trip_id, code, number, status, file_id, valid_until, created_by) VALUES ($1, $2, $3, $4, $5, 'UPLOADED', $6, $7, $8) RETURNING id`, [actor.orgId, req.params.id, req.body.tripId ?? null, req.body.code, req.body.number ?? null, req.body.fileId ?? null, req.body.validUntil ?? null, actor.userId]);
      await audit(sql, actor, { action: 'paperwork.uploaded', entityType: 'shipment', entityId: req.params.id, data: { code: req.body.code } });
      return row;
    });
    return reply.status(201).send(r);
  });

  app.get('/api/v1/shipments/:id/paperwork/generate/:code', { schema: { tags: ['Paperwork'], params: T.Object({ id: Uuid, code: T.String({ maxLength: 40 }) }), querystring: T.Object({ tripId: T.Optional(Uuid), containerId: T.Optional(Uuid) }) } }, async (req, reply) => {
    const actor = auth(req);
    const r = await S.db.system(async (sql) => {
      await assertShipmentAccess(sql, actor, req.params.id);
      return generatePaperwork(sql, actor, { shipmentId: req.params.id, code: req.params.code, tripId: req.query.tripId ?? null, containerId: req.query.containerId ?? null });
    });
    return pdfReply(reply, r);
  });

  // Paperwork health across the organisation's recent loads.
  app.get('/api/v1/paperwork/loads', { schema: { tags: ['Paperwork'] } }, async (req) => {
    const actor = auth(req);
    return S.db.system(async (sql) => {
      const rows = await sql.query<{ shipment_id: string; trip_id: string | null; ref: string; trip_ref: string | null; state: string | null; status: string; lane: string; created_at: Date }>(
        `SELECT s.id AS shipment_id, t.id AS trip_id, s.ref, t.ref AS trip_ref, t.state, s.status, coalesce(s.origin->>'name', '') || ' → ' || coalesce(s.destination->>'name', '') AS lane, s.created_at
           FROM freight.shipments s LEFT JOIN LATERAL (SELECT id, ref, state, carrier_org_id FROM exec.trips WHERE shipment_id = s.id ORDER BY created_at DESC LIMIT 1) t ON true
          WHERE ($1 OR s.org_id = $2 OR t.carrier_org_id = $2) AND s.status NOT IN ('CANCELLED','EXPIRED') AND coalesce(t.state, '') NOT IN ('SETTLED','CANCELLED','CANCELLED_ABORTED')
          ORDER BY s.created_at DESC LIMIT 25`,
        [actor.isPlatform, actor.orgId],
      );
      const out = [];
      for (const r of rows) {
        const c = await checklist(sql, r.shipment_id, r.trip_id);
        out.push({ ...r, summary: c.summary, attention: c.items.filter((i) => ['MISSING', 'EXPIRED', 'BLOCKED', 'EXPIRING'].includes(i.status) && i.need === 'MANDATORY').map((i) => ({ code: i.code, label: i.label, status: i.status })) });
      }
      return out;
    });
  });

  // ---------------------------------------------------------------- FASTag & tolls
  app.get('/api/v1/tolls', { schema: { tags: ['Tolls'] } }, async (req) => {
    const actor = auth(req);
    if (!actor.isPlatform) requirePerm(actor, 'fleet:view', 'finance:view');
    return S.db.tx(tenantOf(actor), (sql) => tollOverview(sql, actor.orgId));
  });
  app.post('/api/v1/tolls/accounts', { schema: { tags: ['Tolls'], body: T.Object({ vehicleId: Uuid, issuer: T.String({ minLength: 2, maxLength: 60 }), tagId: T.String({ minLength: 16, maxLength: 30 }), balanceMinor: T.Optional(T.Integer({ minimum: 0 })), lowBalanceMinor: T.Optional(T.Integer({ minimum: 0 })), autoRechargeMinor: T.Optional(T.Union([T.Null(), T.Integer({ minimum: 10000 })])) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage');
    const r = await S.db.tx(tenantOf(actor), (sql) => linkFastag(sql, actor, req.body.vehicleId, req.body));
    return reply.status(201).send(r);
  });
  app.patch('/api/v1/tolls/accounts/:id', { schema: { tags: ['Tolls'], params: IdParams, body: T.Object({ lowBalanceMinor: T.Optional(T.Integer({ minimum: 0 })), autoRechargeMinor: T.Optional(T.Union([T.Null(), T.Integer({ minimum: 10000 })])) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`UPDATE toll.fastag_accounts SET low_balance_minor = coalesce($2, low_balance_minor), auto_recharge_minor = CASE WHEN $4 THEN $3 ELSE auto_recharge_minor END WHERE id = $1`, [req.params.id, req.body.lowBalanceMinor ?? null, req.body.autoRechargeMinor ?? null, req.body.autoRechargeMinor !== undefined]));
    return { ok: true };
  });
  app.post('/api/v1/tolls/accounts/:id/recharge', { schema: { tags: ['Tolls'], params: IdParams, body: T.Object({ amountMinor: T.Integer({ minimum: 10000, maximum: 10_000_000 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    return S.db.tx(tenantOf(actor), (sql) => rechargeFastag(sql, actor, req.params.id, req.body.amountMinor));
  });
  app.post('/api/v1/tolls/transactions/:id/dispute', { schema: { tags: ['Tolls'], params: IdParams, body: T.Object({ reason: T.String({ minLength: 5, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    return S.db.tx(tenantOf(actor), (sql) => disputeToll(sql, actor, req.params.id, req.body.reason));
  });
  app.get('/api/v1/tolls/plazas', { schema: { tags: ['Tolls'] } }, async (req) => {
    auth(req);
    const cats = Object.keys(TOLL_CATEGORY_LABEL) as TollCategory[];
    return TOLL_PLAZAS.map((p) => ({ ...p, rates: Object.fromEntries(cats.map((c) => [c, plazaRateMinor(p, c)])) }));
  });
  app.post('/api/v1/tolls/estimate', { schema: { tags: ['Tolls'], body: T.Object({ originCode: T.String(), destCode: T.String(), vehicleClass: T.String() }) } }, async (req) => {
    auth(req);
    const o = placeByCode(req.body.originCode);
    const d = placeByCode(req.body.destCode);
    if (!o || !d) throw badRequest('UNKNOWN_PLACE', 'Choose known origin and destination');
    const cls = vehicleClass(req.body.vehicleClass);
    const est = estimateTolls(o, d, cls.axles, cls.gvwKg);
    const delhi = inDelhi(o) || inDelhi(d);
    return { ...est, delhiEccMinor: delhi ? delhiEccMinor(cls.axles, cls.gvwKg) : 0, vehicleClass: cls.label };
  });
  app.get('/api/v1/trips/:id/tolls', { schema: { tags: ['Tolls'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.system(async (sql) => {
      const t = await sql.maybe<{ carrier_org_id: string }>(`SELECT carrier_org_id FROM exec.trips WHERE id = $1`, [req.params.id]);
      // Tolls are the carrier's cost: visible to the carrier and the platform only (P7).
      if (!t || (!actor.isPlatform && t.carrier_org_id !== actor.orgId)) throw notFound('Trip');
      return sql.query(`SELECT id, plaza_code, plaza_name, highway, amount_minor, charged_category, vehicle_category, txn_at, flags, status, dispute_ref FROM toll.transactions WHERE trip_id = $1 ORDER BY txn_at`, [req.params.id]);
    });
  });

  // ---------------------------------------------------------------- EXIM jobs
  const writeExim = (actor: Actor) => {
    if (actor.isPlatform) return;
    requirePerm(actor, 'shipment:create', 'market:fulfil', 'market:manage');
  };
  app.get('/api/v1/exim/brokers', { schema: { tags: ['EXIM'] } }, async (req) => {
    auth(req);
    return S.db.query(`SELECT DISTINCT o.id, o.name, o.city, o.trust_score, o.rating_avg FROM core.orgs o JOIN market.service_points sp ON sp.org_id = o.id AND sp.category = 'CUSTOMS' AND sp.status = 'ACTIVE' WHERE o.status = 'ACTIVE' ORDER BY o.name`);
  });
  app.get('/api/v1/exim/jobs', { schema: { tags: ['EXIM'], querystring: T.Object({ status: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => {
      const jobs = await sql.query<{ id: string }>(`SELECT id FROM exim.jobs WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 60`, [req.query.status ?? null]);
      const out = [];
      for (const j of jobs) {
        const d = await jobDetail(sql, j.id);
        const accrued = d.containers.reduce((s, c) => s + c.clocks.demurrage.amountMinor + c.clocks.detention.amountMinor, 0);
        const nextCutoff = d.cutoffs.filter((c) => !c.done).sort((a, b) => a.at.localeCompare(b.at))[0] ?? null;
        out.push({ id: d.id, ref: d.ref, direction: d.direction, status: d.status, port: d.port, vessel: d.vessel, voyage: d.voyage, etd: d.etd, eta: d.eta, commodity: d.commodity, owner: d.owner, cha: d.cha, containers: d.containers.length, lastEvent: d.events.at(-1) ?? null, docsPending: d.documents.filter((x) => ['PENDING', 'DRAFT', 'QUERY'].includes(x.status)).length, accruedMinor: accrued, nextCutoff, isCha: d.cha_org_id === actor.orgId });
      }
      return out;
    });
  });
  app.post(
    '/api/v1/exim/jobs',
    { schema: { tags: ['EXIM'], body: T.Object({ direction: T.Union([T.Literal('EXPORT'), T.Literal('IMPORT')]), mode: T.Optional(T.Union([T.Literal('FCL'), T.Literal('LCL')])), portCode: T.String(), inlandPlaceCode: T.Optional(T.String()), shippingLine: T.Optional(T.String({ maxLength: 60 })), vessel: T.Optional(T.String({ maxLength: 60 })), voyage: T.Optional(T.String({ maxLength: 30 })), bookingNo: T.Optional(T.String({ maxLength: 40 })), blNo: T.Optional(T.String({ maxLength: 40 })), etd: T.Optional(T.String()), eta: T.Optional(T.String()), incoterm: T.Optional(T.String({ maxLength: 3 })), commodity: T.Optional(T.String({ maxLength: 120 })), hsCode: T.Optional(T.String({ pattern: '^[0-9]{4,8}$' })), cargoType: T.Optional(T.String()), cargoValueMinor: T.Optional(T.Integer({ minimum: 0 })), ftaClaim: T.Optional(T.Boolean()), agri: T.Optional(T.Boolean()), chaOrgId: T.Optional(T.Union([T.Null(), Uuid])), notes: T.Optional(T.String({ maxLength: 500 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'shipment:create');
      const r = await S.db.tx(tenantOf(actor), (sql) => createJob(sql, actor, req.body));
      await S.db.system((sql) => notifyChaAssigned(sql, r, actor.orgName));
      return reply.status(201).send(r);
    },
  );
  app.get('/api/v1/exim/jobs/:id', { schema: { tags: ['EXIM'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) => jobDetail(sql, req.params.id));
  });
  app.patch('/api/v1/exim/jobs/:id', { schema: { tags: ['EXIM'], params: IdParams, body: T.Object({ vessel: T.Optional(T.String({ maxLength: 60 })), voyage: T.Optional(T.String({ maxLength: 30 })), shippingLine: T.Optional(T.String({ maxLength: 60 })), bookingNo: T.Optional(T.String({ maxLength: 40 })), blNo: T.Optional(T.String({ maxLength: 40 })), etd: T.Optional(T.String()), eta: T.Optional(T.String()), chaOrgId: T.Optional(T.Union([T.Null(), Uuid])), status: T.Optional(T.Union([T.Literal('OPEN'), T.Literal('IN_PROGRESS'), T.Literal('COMPLETED'), T.Literal('CANCELLED')])), cutoffs: T.Optional(T.Record(T.String(), T.String())) }) } }, async (req) => {
    const actor = auth(req);
    writeExim(actor);
    const b = req.body;
    const out = await S.db.tx(tenantOf(actor), async (sql) => {
      const job = await loadJob(sql, req.params.id);
      if (b.chaOrgId !== undefined && job.org_id !== actor.orgId && !actor.isPlatform) throw forbidden('Only the exporter/importer can change the customs broker');
      await sql.query(
        `UPDATE exim.jobs SET vessel = coalesce($2, vessel), voyage = coalesce($3, voyage), shipping_line = coalesce($4, shipping_line), booking_no = coalesce($5, booking_no), bl_no = coalesce($6, bl_no), etd = coalesce($7::timestamptz, etd), eta = coalesce($8::timestamptz, eta), status = coalesce($9, status), cutoffs = CASE WHEN $10::jsonb IS NULL THEN cutoffs ELSE cutoffs || $10::jsonb END, updated_at = now() WHERE id = $1`,
        [req.params.id, b.vessel ?? null, b.voyage ?? null, b.shippingLine ?? null, b.bookingNo ?? null, b.blNo ?? null, b.etd ?? null, b.eta ?? null, b.status ?? null, b.cutoffs ? JSON.stringify(b.cutoffs) : null],
      );
      if (b.chaOrgId !== undefined) {
        // Moving the broker moves access on every child row (RLS keys on cha_org_id).
        for (const t of ['exim.jobs', 'exim.containers', 'exim.documents']) await sql.query(`UPDATE ${t} SET cha_org_id = $2 WHERE ${t === 'exim.jobs' ? 'id' : 'job_id'} = $1`, [req.params.id, b.chaOrgId]);
      }
      await audit(sql, actor, { action: 'exim.job_updated', entityType: 'exim_job', entityId: req.params.id, data: b as Record<string, unknown> });
      return jobDetail(sql, req.params.id);
    });
    if (b.chaOrgId) await S.db.system((sql) => notifyChaAssigned(sql, out, actor.orgName));
    return out;
  });
  app.post('/api/v1/exim/jobs/:id/containers', { schema: { tags: ['EXIM'], params: IdParams, body: T.Object({ containerNo: T.String({ minLength: 11, maxLength: 13 }), isoType: T.String(), sealLine: T.Optional(T.String({ maxLength: 30 })), sealCustoms: T.Optional(T.String({ maxLength: 30 })), rfidEseal: T.Optional(T.String({ maxLength: 40 })), tareKg: T.Optional(T.Integer({ minimum: 1000, maximum: 8000 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    writeExim(actor);
    const r = await S.db.tx(tenantOf(actor), (sql) => addContainer(sql, actor, req.params.id, req.body));
    return reply.status(201).send(r);
  });
  app.post('/api/v1/exim/containers/:id/vgm', { schema: { tags: ['EXIM'], params: IdParams, body: T.Object({ method: T.Union([T.Literal(1), T.Literal(2)]), grossKg: T.Optional(T.Integer({ minimum: 1000, maximum: 60000 })), cargoKg: T.Optional(T.Integer({ minimum: 1, maximum: 60000 })), tareKg: T.Optional(T.Integer({ minimum: 1000, maximum: 8000 })), slipNo: T.Optional(T.String({ maxLength: 40 })), signatory: T.String({ minLength: 2, maxLength: 80 }) }) } }, async (req) => {
    const actor = auth(req);
    writeExim(actor);
    return S.db.tx(tenantOf(actor), (sql) => recordVgm(sql, actor, req.params.id, req.body));
  });
  app.post('/api/v1/exim/jobs/:id/events', { schema: { tags: ['EXIM'], params: IdParams, body: T.Object({ containerId: T.Optional(T.Union([T.Null(), Uuid])), event: T.String({ maxLength: 40 }), at: T.Optional(T.String()), location: T.Optional(T.String({ maxLength: 120 })), ref: T.Optional(T.String({ maxLength: 60 })), note: T.Optional(T.String({ maxLength: 300 })), fileId: T.Optional(Uuid) }) } }, async (req, reply) => {
    const actor = auth(req);
    writeExim(actor);
    if (req.body.event.startsWith('ALERT_')) throw badRequest('INVALID_EVENT', 'Reserved event name');
    const r = await S.db.tx(tenantOf(actor), (sql) => addEvent(sql, actor, req.params.id, { ...req.body, source: 'MANUAL' }));
    return reply.status(201).send(r);
  });
  app.put('/api/v1/exim/jobs/:id/documents', { schema: { tags: ['EXIM'], params: IdParams, body: T.Object({ docType: T.String({ maxLength: 40 }), containerId: T.Optional(T.Union([T.Null(), Uuid])), number: T.Optional(T.String({ maxLength: 60 })), docDate: T.Optional(T.String({ format: 'date' })), status: T.Optional(T.Union(['PENDING', 'DRAFT', 'FILED', 'ASSESSED', 'DUTY_PAID', 'CLEARED', 'ISSUED', 'SUBMITTED', 'QUERY', 'REJECTED'].map((x) => T.Literal(x)))), fileId: T.Optional(Uuid), authorityRef: T.Optional(T.String({ maxLength: 80 })) }) } }, async (req) => {
    const actor = auth(req);
    writeExim(actor);
    return S.db.tx(tenantOf(actor), (sql) => upsertDocument(sql, actor, req.params.id, { ...req.body, data: req.body.status === 'FILED' ? { filedAt: new Date().toISOString() } : {} }));
  });
  app.post('/api/v1/exim/jobs/:id/sync', { schema: { tags: ['EXIM'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    await S.db.tx(tenantOf(actor), (sql) => loadJob(sql, req.params.id)); // access check under RLS
    return S.db.system((sql) => syncJob(sql, req.params.id));
  });
  app.get('/api/v1/exim/containers/:id/documents/:code', { schema: { tags: ['EXIM'], params: T.Object({ id: Uuid, code: T.Union([T.Literal('VGM'), T.Literal('EIR')]) }) } }, async (req, reply) => {
    const actor = auth(req);
    const ok = await S.db.tx(tenantOf(actor), (sql) => sql.maybe(`SELECT 1 FROM exim.containers WHERE id = $1`, [req.params.id]));
    if (!ok) throw notFound('Container');
    const r = await S.db.system((sql) => generateContainerDoc(sql, actor, req.params.id, req.params.code));
    return pdfReply(reply, r);
  });

  // ---------------------------------------------------------------- compliance: renewals & e-challans
  app.get('/api/v1/compliance/renewals', { schema: { tags: ['Compliance'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view', 'org:manage');
    return S.db.tx(tenantOf(actor), (sql) => renewals(sql, actor.orgId));
  });
  app.get('/api/v1/challans', { schema: { tags: ['Compliance'] } }, async (req) => {
    const actor = auth(req);
    if (!actor.isPlatform) requirePerm(actor, 'fleet:view', 'finance:view');
    return S.db.tx(tenantOf(actor), async (sql) => ({
      challans: await sql.query(`SELECT c.*, v.registration_no, d.name AS driver_name, t.ref AS trip_ref FROM compliance.challans c JOIN fleet.vehicles v ON v.id = c.vehicle_id LEFT JOIN fleet.drivers d ON d.id = c.driver_id LEFT JOIN exec.trips t ON t.id = c.trip_id ORDER BY c.issued_at DESC LIMIT 300`),
      stats: await sql.one(`SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS pending, coalesce(sum(amount_minor) FILTER (WHERE status IN ('PENDING','VIRTUAL_COURT')), 0)::bigint AS outstanding, count(*) FILTER (WHERE status = 'VIRTUAL_COURT')::int AS court, coalesce(sum(amount_minor) FILTER (WHERE recover_from_driver), 0)::bigint AS recoverable, max(synced_at) AS last_sync FROM compliance.challans`),
    }));
  });
  app.post('/api/v1/challans/sync', { schema: { tags: ['Compliance'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    return syncChallans(actor.orgId);
  });
  app.post('/api/v1/challans/:id/action', { schema: { tags: ['Compliance'], params: IdParams, body: T.Object({ action: T.Union([T.Literal('PAY'), T.Literal('CONTEST'), T.Literal('RECOVER_FROM_DRIVER')]), paidRef: T.Optional(T.String({ maxLength: 60 })), note: T.Optional(T.String({ maxLength: 300 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    return S.db.tx(tenantOf(actor), (sql) => actOnChallan(sql, actor, req.params.id, req.body));
  });

  // ---------------------------------------------------------------- regulatory intelligence register
  app.get('/api/v1/regulatory', { schema: { tags: ['Compliance'] } }, async (req) => {
    auth(req);
    return S.db.query(`SELECT * FROM compliance.regulatory_updates ORDER BY coalesce(effective_from, created_at::date) DESC`);
  });
  app.put('/api/v1/regulatory', { schema: { tags: ['Compliance'], body: T.Object({ code: T.String({ pattern: '^[A-Z0-9_-]{3,40}$' }), title: T.String({ minLength: 5, maxLength: 200 }), authority: T.String({ maxLength: 120 }), areas: T.Array(T.String({ maxLength: 30 }), { maxItems: 10 }), status: T.Union(['PROPOSED', 'ANNOUNCED', 'IN_FORCE', 'ON_HOLD', 'WITHDRAWN'].map((x) => T.Literal(x))), effectiveFrom: T.Optional(T.Union([T.Null(), T.String({ format: 'date' })])), summary: T.String({ minLength: 10, maxLength: 2000 }), impact: T.String({ minLength: 5, maxLength: 1000 }), platformAction: T.Optional(T.String({ maxLength: 500 })), sourceUrl: T.Optional(T.String({ maxLength: 500 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:admin', 'ops:compliance');
    const b = req.body;
    await S.db.system(async (sql) => {
      await sql.query(
        `INSERT INTO compliance.regulatory_updates (code, title, authority, areas, status, effective_from, summary, impact, platform_action, source_url, verified_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, current_date, $11)
         ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title, authority = EXCLUDED.authority, areas = EXCLUDED.areas, status = EXCLUDED.status, effective_from = EXCLUDED.effective_from, summary = EXCLUDED.summary, impact = EXCLUDED.impact, platform_action = EXCLUDED.platform_action, source_url = EXCLUDED.source_url, verified_at = current_date, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [b.code, b.title, b.authority, b.areas, b.status, b.effectiveFrom ?? null, b.summary, b.impact, b.platformAction ?? null, b.sourceUrl ?? null, actor.userId],
      );
      await audit(sql, actor, { action: 'regulatory.upserted', entityType: 'regulatory_update', entityId: b.code, data: { status: b.status } });
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- driver: show papers at a checkpoint
  app.get('/api/v1/driver/papers', { schema: { tags: ['Driver app'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'trip:driver');
    if (!actor.driverId) throw forbidden('This login is not linked to a driver profile');
    return S.db.system((sql) => driverPapers(sql, actor.driverId!));
  });
}
