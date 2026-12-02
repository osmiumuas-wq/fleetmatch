// Cold-chain monitoring, shipper RFQs (lane bidding into contracts) and carrier QuickPay.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { auth, IdParams, Uuid } from '../lib/http.ts';
import { notFound } from '../lib/errors.ts';
import { requirePerm, type Actor } from '../platform/actor.ts';
import { S } from '../platform/services.ts';
import { coldChain, coldChainCertificate, ingestTemperatures } from '../modules/coldchain.ts';
import { acceptQuickPay, awardRfq, closeRfq, createRfq, listRfqs, quickPayLimits, quickPayOffers, rfqDetail, submitBids } from '../modules/procurement.ts';

async function visibleTrip(actor: Actor, tripId: string) {
  await S.db.system(async (sql) => {
    const t = await sql.maybe<{ shipper_org_id: string; carrier_org_id: string; driver_id: string | null }>(`SELECT shipper_org_id, carrier_org_id, driver_id FROM exec.trips WHERE id = $1`, [tripId]);
    const ok = t && (actor.isPlatform || t.shipper_org_id === actor.orgId || (t.carrier_org_id === actor.orgId && (actor.role !== 'DRIVER' || t.driver_id === actor.driverId)));
    if (!ok) throw notFound('Trip');
  });
}

const Reading = T.Object({ recordedAt: T.String({ maxLength: 40 }), tempC: T.Number({ minimum: -40, maximum: 70 }), setpointC: T.Optional(T.Union([T.Number({ minimum: -40, maximum: 40 }), T.Null()])), doorOpen: T.Optional(T.Boolean()) });
const Code = T.String({ minLength: 3, maxLength: 3 });
const Day = T.String({ format: 'date' });

export function registerAdvantageRoutes(app: App) {
  // ---------------------------------------------------------------- cold chain
  // Sensor gateways post with a carrier API key; drivers post readings they take from the reefer display.
  app.post('/api/v1/trips/:id/temperature', { schema: { tags: ['Cold chain'], params: IdParams, body: T.Object({ readings: T.Array(Reading, { minItems: 1, maxItems: 500 }), source: T.Optional(T.Union([T.Literal('SENSOR'), T.Literal('DRIVER')])) }) } }, async (req, reply) => {
    const actor = auth(req);
    const source = actor.role === 'DRIVER' ? 'DRIVER' : req.body.source ?? 'SENSOR';
    return reply.status(201).send(await S.db.system((sql) => ingestTemperatures(sql, actor, req.params.id, req.body.readings, source)));
  });
  app.get('/api/v1/trips/:id/cold-chain', { schema: { tags: ['Cold chain'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    await visibleTrip(actor, req.params.id);
    return S.db.system((sql) => coldChain(sql, req.params.id));
  });
  app.get('/api/v1/trips/:id/cold-chain/certificate', { schema: { tags: ['Cold chain'], params: IdParams } }, async (req, reply) => {
    const actor = auth(req);
    await visibleTrip(actor, req.params.id);
    const r = await S.db.system((sql) => coldChainCertificate(sql, req.params.id));
    return reply.header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${r.filename}"`).send(r.pdf);
  });

  // ---------------------------------------------------------------- RFQs
  // Bids and RFQs cross organisations (shipper ↔ carriers), so access is checked explicitly in system transactions.
  app.get('/api/v1/rfqs', { schema: { tags: ['Procurement'] } }, async (req) => {
    const actor = auth(req);
    return S.db.system((sql) => listRfqs(sql, actor));
  });
  app.post('/api/v1/rfqs', {
    schema: {
      tags: ['Procurement'],
      body: T.Object({
        title: T.String({ minLength: 3, maxLength: 120 }), closesAt: T.String({ maxLength: 40 }), validFrom: Day, validTo: Day,
        paymentTermsDays: T.Optional(T.Integer({ minimum: 0, maximum: 120 })), invited: T.Optional(T.Array(Uuid, { maxItems: 50 })), notes: T.Optional(T.String({ maxLength: 1000 })),
        lanes: T.Array(T.Object({ originCode: Code, destCode: Code, vehicleClass: T.String({ maxLength: 40 }), loadsPerMonth: T.Integer({ minimum: 1, maximum: 10_000 }), targetRateMinor: T.Optional(T.Union([T.Integer({ minimum: 1, maximum: 10_000_000_00 }), T.Null()])) }), { minItems: 1, maxItems: 50 }),
      }),
    },
  }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create');
    return reply.status(201).send(await S.db.system((sql) => createRfq(sql, actor, req.body)));
  });
  app.get('/api/v1/rfqs/:id', { schema: { tags: ['Procurement'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.system((sql) => rfqDetail(sql, actor, req.params.id));
  });
  app.put('/api/v1/rfqs/:id/bids', { schema: { tags: ['Procurement'], params: IdParams, body: T.Object({ bids: T.Array(T.Object({ laneId: Uuid, rateMinor: T.Integer({ minimum: 100_00, maximum: 10_000_000_00 }), capacityPerMonth: T.Integer({ minimum: 1, maximum: 10_000 }), note: T.Optional(T.String({ maxLength: 300 })), withdraw: T.Optional(T.Boolean()) }), { minItems: 1, maxItems: 50 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'tender:bid');
    return S.db.system((sql) => submitBids(sql, actor, req.params.id, req.body.bids));
  });
  app.post('/api/v1/rfqs/:id/close', { schema: { tags: ['Procurement'], params: IdParams, body: T.Object({ cancel: T.Optional(T.Boolean()) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create');
    return S.db.system((sql) => closeRfq(sql, actor, req.params.id, !!req.body.cancel));
  });
  app.post('/api/v1/rfqs/:id/award', { schema: { tags: ['Procurement'], params: IdParams, body: T.Object({ awards: T.Array(T.Object({ laneId: Uuid, carrierOrgId: Uuid }), { minItems: 1, maxItems: 50 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create');
    return S.db.system((sql) => awardRfq(sql, actor, req.params.id, req.body.awards));
  });

  // ---------------------------------------------------------------- QuickPay
  app.get('/api/v1/quickpay', { schema: { tags: ['Finance'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view');
    const limits = await quickPayLimits();
    return S.db.system((sql) => quickPayOffers(sql, actor, limits));
  });
  app.post('/api/v1/quickpay/:id', { schema: { tags: ['Finance'], params: IdParams, body: T.Object({ feeMinor: T.Integer({ minimum: 0 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:manage');
    const limits = await quickPayLimits();
    return S.db.system((sql) => acceptQuickPay(sql, actor, req.params.id, req.body.feeMinor, limits));
  });
}
