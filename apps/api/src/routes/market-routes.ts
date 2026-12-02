// Service networks (Divisions 6–14, 16–18): Universal Search + Universal Booking across food, parking, rest,
// roadside, fuel, EV, spares, warehousing, containers, labour, equipment, weighbridges, insurance, customs,
// training, vehicle sales/finance and reverse logistics. FleetMatch connects and verifies providers; it does not own them.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { ORDER_STATUS_FLOW, SERVICE_CATEGORIES, distanceToSegmentKm, haversineKm, ref, serviceCategory, vehicleClass } from '@fleetmatch/shared';
import { auth, IdParams } from '../lib/http.ts';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.ts';
import { hmacHex, numericCode, safeEqualHex, sha256Hex } from '../lib/crypto.ts';
import { requirePerm, tenantOf, type Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { emit } from '../platform/events.ts';
import { notify, notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { ACC, postEntry } from '../modules/ledger.ts';
import { computeGst } from '../modules/tax.ts';
import { raiseException } from '../modules/exec.ts';
import type { Sql } from '../db/client.ts';

const codeHash = (orderId: string, code: string) => hmacHex(S.cfg.tokenPepper, `order:${orderId}:${code}`);

export async function searchServices(sql: Sql, q: { category?: string; lat?: number; lon?: number; radiusKm?: number; q?: string; tripId?: string | null; verifiedOnly?: boolean; driverFacing?: boolean; limit?: number }, routeLine?: { a: { lat: number; lon: number }; b: { lat: number; lon: number } }) {
  const rows = await sql.query<Record<string, any>>(
    `SELECT sp.id, sp.org_id, sp.category, sp.name, sp.description, sp.lat, sp.lon, sp.place_code, sp.address, sp.corridor, sp.open_24x7, sp.open_hours, sp.amenities, sp.capacity, sp.available,
            sp.price_from_minor, sp.rating_avg, sp.rating_count, sp.verified, sp.verification_tier, sp.attributes, o.name AS partner_name, o.trust_score
       FROM market.service_points sp JOIN core.orgs o ON o.id = sp.org_id
      WHERE sp.status = 'ACTIVE' AND ($1::text IS NULL OR sp.category = $1) AND ($2::boolean IS NOT TRUE OR sp.verified)
        AND ($3::text IS NULL OR sp.name ILIKE '%' || $3 || '%' OR sp.description ILIKE '%' || $3 || '%' OR array_to_string(sp.amenities, ' ') ILIKE '%' || $3 || '%')
      LIMIT 2000`,
    [q.category ?? null, q.verifiedOnly ?? null, q.q ?? null],
  );
  const driverCats = new Set(SERVICE_CATEGORIES.filter((c) => c.driverFacing).map((c) => c.code));
  let out = rows.filter((r) => !q.driverFacing || driverCats.has(r.category));
  if (routeLine) {
    // Along-route search: within 10 km of the remaining corridor.
    out = out.map((r) => ({ ...r, offRouteKm: Math.round(distanceToSegmentKm(r as { lat: number; lon: number }, routeLine.a, routeLine.b) * 10) / 10, km: Math.round(haversineKm(routeLine.a, r as { lat: number; lon: number }) * 10) / 10 })).filter((r) => r.offRouteKm <= 10);
    out.sort((a, b) => a.km - b.km);
  } else if (q.lat !== undefined && q.lon !== undefined) {
    out = out.map((r) => ({ ...r, km: Math.round(haversineKm({ lat: q.lat!, lon: q.lon! }, r as { lat: number; lon: number }) * 10) / 10 })).filter((r) => r.km <= (q.radiusKm ?? 50));
    out.sort((a, b) => a.km - b.km || (b.rating_avg ?? 0) - (a.rating_avg ?? 0));
  } else {
    out.sort((a, b) => Number(b.verified) - Number(a.verified) || (b.rating_avg ?? 0) - (a.rating_avg ?? 0));
  }
  return out.slice(0, q.limit ?? 50);
}

export async function placeOrder(sql: Sql, actor: Actor, b: { servicePointId: string; lines: Array<{ offeringId: string; qty: number }>; scheduledFor?: string; slotEnd?: string; tripId?: string; vehicleId?: string; lat?: number; lon?: number; notes?: string; paymentMethod?: 'FLEET_ACCOUNT' | 'UPI' | 'CASH' }) {
  const sp = await sql.maybe<{ id: string; org_id: string; category: string; name: string; status: string; capacity: number | null }>(`SELECT id, org_id, category, name, status, capacity FROM market.service_points WHERE id = $1`, [b.servicePointId]);
  if (!sp || sp.status !== 'ACTIVE') throw notFound('Service');
  if (sp.org_id === actor.orgId) throw forbidden('You cannot order from your own listing');
  const cat = serviceCategory(sp.category)!;
  const offerings = await sql.query<{ id: string; name: string; unit: string; price_minor: number; gst_rate_bps: number; available: boolean }>(`SELECT id, name, unit, price_minor, gst_rate_bps, available FROM market.offerings WHERE service_point_id = $1 AND id = ANY($2)`, [sp.id, b.lines.map((l) => l.offeringId)]);
  const lines = b.lines.map((l) => {
    const o = offerings.find((x) => x.id === l.offeringId);
    if (!o || !o.available) throw unprocessable('ITEM_UNAVAILABLE', 'An item in your order is no longer available');
    const amount = Math.round(Number(o.price_minor) * l.qty);
    return { o, qty: l.qty, amount, gst: computeGst(amount, o.gst_rate_bps === 1800 ? 'GOODS_18' : o.gst_rate_bps === 500 ? 'GOODS_5' : 'EXEMPT', false, false).chargedMinor };
  });
  if (!lines.length) throw badRequest('EMPTY_ORDER', 'Add at least one item');
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const gst = lines.reduce((s, l) => s + l.gst, 0);
  const total = subtotal + gst;
  const payment = b.paymentMethod ?? (actor.role === 'DRIVER' ? 'FLEET_ACCOUNT' : 'FLEET_ACCOUNT');
  // Fleet spend controls: drivers spend on the fleet account within per-order and daily limits.
  if (payment === 'FLEET_ACCOUNT' && actor.role === 'DRIVER') {
    const pol = await sql.maybe<{ daily_limit_minor: number; per_order_limit_minor: number }>(`SELECT daily_limit_minor, per_order_limit_minor FROM market.spend_policies WHERE org_id = $1 AND category = $2 AND active`, [actor.orgId, sp.category]);
    if (!pol) throw unprocessable('SPEND_NOT_ALLOWED', `Your fleet has not enabled ${cat.label.toLowerCase()} on the fleet account. Pay by UPI or cash.`);
    if (total > Number(pol.per_order_limit_minor)) throw unprocessable('SPEND_LIMIT_EXCEEDED', `Order exceeds your per-order limit of ₹${Math.round(Number(pol.per_order_limit_minor) / 100)}`);
    const today = await sql.one<{ s: number }>(`SELECT coalesce(sum(total_minor), 0)::bigint AS s FROM market.orders WHERE buyer_org_id = $1 AND driver_id = $2 AND category = $3 AND created_at > date_trunc('day', now()) AND status NOT IN ('CANCELLED','REJECTED')`, [actor.orgId, actor.driverId, sp.category]);
    if (Number(today.s) + total > Number(pol.daily_limit_minor)) throw unprocessable('SPEND_LIMIT_EXCEEDED', `Today's ${cat.label.toLowerCase()} limit of ₹${Math.round(Number(pol.daily_limit_minor) / 100)} would be exceeded`);
  }
  if (cat.mode === 'BOOKING' && !b.scheduledFor) throw badRequest('SLOT_REQUIRED', 'Choose a date and time for this booking');
  const partner = await sql.one<{ settings: { commissionBps?: number } }>(`SELECT settings FROM core.orgs WHERE id = $1`, [sp.org_id]);
  const commission = Math.round((subtotal * (partner.settings?.commissionBps ?? 1000)) / 10000);
  const code = numericCode(4);
  const status = ORDER_STATUS_FLOW[cat.mode][0]!;
  const row = await sql.one<{ id: string; ref: string }>(
    `INSERT INTO market.orders (ref, category, mode, service_point_id, partner_org_id, buyer_org_id, buyer_user_id, driver_id, trip_id, vehicle_id, status, scheduled_for, slot_end, lat, lon, notes, subtotal_minor, gst_minor, total_minor, commission_minor, payment_method)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING id, ref`,
    [ref('ORD'), sp.category, cat.mode, sp.id, sp.org_id, actor.orgId, actor.userId, actor.driverId, b.tripId ?? null, b.vehicleId ?? null, status, b.scheduledFor ?? null, b.slotEnd ?? null, b.lat ?? null, b.lon ?? null, b.notes ?? null, subtotal, gst, total, commission, payment],
  );
  await sql.query(`UPDATE market.orders SET verify_code_hash = $2 WHERE id = $1`, [row.id, codeHash(row.id, code)]);
  for (const l of lines) await sql.query(`INSERT INTO market.order_lines (order_id, offering_id, name, qty, unit, unit_price_minor, gst_rate_bps, amount_minor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [row.id, l.o.id, l.o.name, l.qty, l.o.unit, l.o.price_minor, l.o.gst_rate_bps, l.amount]);
  await sql.query(`INSERT INTO market.order_events (order_id, status, actor_org_id, actor_user_id, note) VALUES ($1, $2, $3, $4, 'Placed')`, [row.id, status, actor.orgId, actor.userId]);
  await emit(sql, { type: 'order.placed', aggregateType: 'order', aggregateId: row.id, orgIds: [actor.orgId, sp.org_id], payload: { orderId: row.id, category: sp.category, mode: cat.mode } });
  await notifyOrg(sql, sp.org_id, { template: 'order.new', title: `New ${cat.mode.toLowerCase()} ${row.ref}`, body: `${sp.name}: ${lines.map((l) => `${l.qty}× ${l.o.name}`).join(', ')}`, severity: 'INFO', link: `/partner/orders/${row.id}` });
  return { id: row.id, ref: row.ref, status, totalMinor: total, verificationCode: code };
}

export async function transitionOrder(sql: Sql, actor: Actor, orderId: string, to: string, code?: string) {
  const o = await sql.maybe<{ id: string; ref: string; mode: 'ORDER' | 'BOOKING' | 'DISPATCH'; status: string; partner_org_id: string; buyer_org_id: string; total_minor: number; subtotal_minor: number; gst_minor: number; commission_minor: number; payment_method: string; verify_code_hash: string | null; category: string }>(`SELECT * FROM market.orders WHERE id = $1 FOR UPDATE`, [orderId]);
  if (!o) throw notFound('Order');
  const isPartner = actor.orgId === o.partner_org_id;
  const isBuyer = actor.orgId === o.buyer_org_id;
  if (!isPartner && !isBuyer && !actor.isPlatform) throw notFound('Order');
  const flow = ORDER_STATUS_FLOW[o.mode];
  if (['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_SHOW'].includes(o.status)) throw conflict('ORDER_CLOSED', `Order is already ${o.status.toLowerCase()}`);
  if (to === 'CANCELLED') {
    if (isBuyer && flow.indexOf(o.status) > 0) throw conflict('TOO_LATE_TO_CANCEL', 'The provider has already accepted; contact them or support');
  } else if (to === 'REJECTED' || to === 'NO_SHOW') {
    if (!isPartner) throw forbidden('Only the provider can do this');
  } else {
    if (!isPartner && !actor.isPlatform) throw forbidden('Only the provider updates fulfilment status');
    const from = flow.indexOf(o.status);
    const target = flow.indexOf(to);
    if (target < 0 || target <= from) throw conflict('INVALID_TRANSITION', `Cannot move from ${o.status} to ${to}`);
    if (to === 'COMPLETED') {
      // Completion handshake: the buyer's code proves the service actually happened (work completion evidence).
      if (!code || !o.verify_code_hash || !safeEqualHex(o.verify_code_hash, codeHash(o.id, code))) throw unprocessable('VERIFICATION_CODE_INVALID', 'Ask the customer for their 4-digit code');
    }
  }
  await sql.query(`UPDATE market.orders SET status = $2, completed_at = CASE WHEN $2 = 'COMPLETED' THEN now() ELSE completed_at END, payment_status = CASE WHEN $2 = 'COMPLETED' THEN 'PAID' ELSE payment_status END WHERE id = $1`, [orderId, to]);
  await sql.query(`INSERT INTO market.order_events (order_id, status, actor_org_id, actor_user_id) VALUES ($1, $2, $3, $4)`, [orderId, to, actor.orgId, actor.userId]);
  if (to === 'COMPLETED') {
    // Marketplace track: buyer receivable -> partner payable + commission + GST (fleet-account orders).
    const total = Number(o.total_minor);
    const partnerNet = Number(o.subtotal_minor) - Number(o.commission_minor);
    await postEntry(sql, {
      track: 'MARKETPLACE', kind: 'MARKET_ORDER', description: `${o.category} order ${o.ref}`, idempotencyKey: `order:${orderId}`, refType: 'order', refId: orderId,
      postings: o.payment_method === 'FLEET_ACCOUNT'
        ? [{ code: ACC.mktBuyer(o.buyer_org_id), direction: 'D', amountMinor: total }, { code: ACC.mktPartner(o.partner_org_id), direction: 'C', amountMinor: partnerNet }, { code: ACC.mktCommission, direction: 'C', amountMinor: Number(o.commission_minor) }, { code: ACC.mktGst, direction: 'C', amountMinor: Number(o.gst_minor) }]
        : [{ code: ACC.mktBank, direction: 'D', amountMinor: Number(o.commission_minor) }, { code: ACC.mktCommission, direction: 'C', amountMinor: Number(o.commission_minor) }],
    });
  }
  await emit(sql, { type: 'order.status_changed', aggregateType: 'order', aggregateId: orderId, orgIds: [o.buyer_org_id, o.partner_org_id], payload: { orderId, from: o.status, to } });
  const notifyTarget = isPartner ? o.buyer_org_id : o.partner_org_id;
  await notify(sql, { orgId: notifyTarget, template: 'order.status', title: `${o.ref}: ${to.replace(/_/g, ' ').toLowerCase()}`, body: `Status changed from ${o.status.toLowerCase()}`, severity: to === 'COMPLETED' ? 'SUCCESS' : to === 'REJECTED' || to === 'CANCELLED' ? 'WARNING' : 'INFO', link: isPartner ? `/services/orders/${orderId}` : `/partner/orders/${orderId}` });
  return { status: to };
}

export function registerMarketRoutes(app: App) {
  const tags = ['Service networks'];

  app.get('/api/v1/services/categories', { schema: { tags } }, async () => {
    const counts = await S.db.query<{ category: string; n: number }>(`SELECT category, count(*)::int AS n FROM market.service_points WHERE status = 'ACTIVE' GROUP BY category`);
    return SERVICE_CATEGORIES.map((c) => ({ ...c, listings: counts.find((x) => x.category === c.code)?.n ?? 0 }));
  });

  app.get(
    '/api/v1/services',
    { schema: { tags, summary: 'Universal search by category, proximity or along an active trip route', querystring: T.Object({ category: T.Optional(T.String()), lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), radiusKm: T.Optional(T.Number({ minimum: 1, maximum: 1000 })), q: T.Optional(T.String({ maxLength: 60 })), tripId: T.Optional(T.String({ format: 'uuid' })), verifiedOnly: T.Optional(T.Boolean()), driverFacing: T.Optional(T.Boolean()), limit: T.Optional(T.Integer({ minimum: 1, maximum: 200 })) }) } },
    async (req) => {
      const actor = auth(req);
      return S.db.tx(tenantOf(actor), async (sql) => {
        let line: { a: { lat: number; lon: number }; b: { lat: number; lon: number } } | undefined;
        if (req.query.tripId) {
          const t = await sql.maybe<{ last_lat: number | null; last_lon: number | null; origin_lat: number; origin_lon: number; dest_lat: number; dest_lon: number }>(`SELECT last_lat, last_lon, origin_lat, origin_lon, dest_lat, dest_lon FROM exec.trips WHERE id = $1`, [req.query.tripId]);
          if (t) line = { a: { lat: t.last_lat ?? t.origin_lat, lon: t.last_lon ?? t.origin_lon }, b: { lat: t.dest_lat, lon: t.dest_lon } };
        }
        return searchServices(sql, req.query, line);
      });
    },
  );

  app.get('/api/v1/services/:id', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => {
      const sp = await sql.maybe(`SELECT sp.*, o.name AS partner_name, o.trust_score FROM market.service_points sp JOIN core.orgs o ON o.id = sp.org_id WHERE sp.id = $1`, [req.params.id]);
      if (!sp) throw notFound('Service');
      const offerings = await sql.query(`SELECT id, name, description, unit, price_minor, gst_rate_bps, available, attributes FROM market.offerings WHERE service_point_id = $1 ORDER BY sort, name`, [req.params.id]);
      return { ...sp, offerings };
    });
  });

  // ---------------------------------------------------------------- partner catalogue management
  app.get('/api/v1/partner/service-points', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'market:manage', 'market:fulfil');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const points = await sql.query(`SELECT * FROM market.service_points WHERE org_id = $1 ORDER BY name`, [actor.orgId]);
      const offerings = await sql.query(`SELECT * FROM market.offerings WHERE org_id = $1 ORDER BY sort, name`, [actor.orgId]);
      return points.map((p) => ({ ...p, offerings: offerings.filter((o) => o.service_point_id === p.id) }));
    });
  });

  app.post(
    '/api/v1/partner/service-points',
    { schema: { tags, body: T.Object({ category: T.String(), name: T.String({ minLength: 3, maxLength: 120 }), description: T.Optional(T.String({ maxLength: 1000 })), lat: T.Number(), lon: T.Number(), placeCode: T.Optional(T.String()), address: T.Optional(T.String({ maxLength: 300 })), corridor: T.Optional(T.String({ maxLength: 20 })), open24x7: T.Optional(T.Boolean()), openHours: T.Optional(T.String({ maxLength: 60 })), amenities: T.Optional(T.Array(T.String({ maxLength: 30 }), { maxItems: 30 })), capacity: T.Optional(T.Integer({ minimum: 0 })), priceFromMinor: T.Optional(T.Integer({ minimum: 0 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'market:manage');
      if (!serviceCategory(req.body.category)) throw badRequest('INVALID_CATEGORY', 'Unknown service category');
      const b = req.body;
      const r = await S.db.tx(tenantOf(actor), async (sql) => {
        const row = await sql.one<{ id: string }>(
          `INSERT INTO market.service_points (org_id, category, name, description, lat, lon, place_code, address, corridor, open_24x7, open_hours, amenities, capacity, available, price_from_minor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $14) RETURNING id`,
          [actor.orgId, b.category, b.name, b.description ?? null, b.lat, b.lon, b.placeCode ?? null, b.address ?? null, b.corridor ?? null, b.open24x7 ?? false, b.openHours ?? null, b.amenities ?? [], b.capacity ?? null, b.priceFromMinor ?? null],
        );
        await audit(sql, actor, { action: 'service_point.created', entityType: 'service_point', entityId: row.id, data: { category: b.category, name: b.name } });
        return row;
      });
      return reply.status(201).send(r);
    },
  );

  app.patch('/api/v1/partner/service-points/:id', { schema: { tags, params: IdParams, body: T.Object({ status: T.Optional(T.Union([T.Literal('ACTIVE'), T.Literal('PAUSED')])), available: T.Optional(T.Integer({ minimum: 0 })), priceFromMinor: T.Optional(T.Integer({ minimum: 0 })), openHours: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'market:manage', 'market:fulfil');
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`UPDATE market.service_points SET status = coalesce($2, status), available = coalesce($3, available), price_from_minor = coalesce($4, price_from_minor), open_hours = coalesce($5, open_hours) WHERE id = $1 AND org_id = $6`, [req.params.id, req.body.status ?? null, req.body.available ?? null, req.body.priceFromMinor ?? null, req.body.openHours ?? null, actor.orgId]));
    return { ok: true };
  });

  app.post('/api/v1/partner/service-points/:id/offerings', { schema: { tags, params: IdParams, body: T.Object({ name: T.String({ minLength: 2, maxLength: 120 }), description: T.Optional(T.String({ maxLength: 500 })), unit: T.String({ maxLength: 20 }), priceMinor: T.Integer({ minimum: 0 }), gstRateBps: T.Optional(T.Integer({ minimum: 0, maximum: 2800 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'market:manage');
    const b = req.body;
    const r = await S.db.tx(tenantOf(actor), async (sql) => {
      const own = await sql.maybe(`SELECT 1 FROM market.service_points WHERE id = $1 AND org_id = $2`, [req.params.id, actor.orgId]);
      if (!own) throw notFound('Service point');
      return sql.one(`INSERT INTO market.offerings (org_id, service_point_id, name, description, unit, price_minor, gst_rate_bps) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [actor.orgId, req.params.id, b.name, b.description ?? null, b.unit, b.priceMinor, b.gstRateBps ?? 500]);
    });
    return reply.status(201).send(r);
  });

  app.patch('/api/v1/partner/offerings/:id', { schema: { tags, params: IdParams, body: T.Object({ available: T.Optional(T.Boolean()), priceMinor: T.Optional(T.Integer({ minimum: 0 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'market:manage', 'market:fulfil');
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`UPDATE market.offerings SET available = coalesce($2, available), price_minor = coalesce($3, price_minor) WHERE id = $1 AND org_id = $4`, [req.params.id, req.body.available ?? null, req.body.priceMinor ?? null, actor.orgId]));
    return { ok: true };
  });

  // ---------------------------------------------------------------- orders / bookings / dispatch
  app.post(
    '/api/v1/orders',
    { schema: { tags, body: T.Object({ servicePointId: T.String({ format: 'uuid' }), lines: T.Array(T.Object({ offeringId: T.String({ format: 'uuid' }), qty: T.Number({ exclusiveMinimum: 0, maximum: 10000 }) }), { minItems: 1, maxItems: 30 }), scheduledFor: T.Optional(T.String()), slotEnd: T.Optional(T.String()), tripId: T.Optional(T.String({ format: 'uuid' })), vehicleId: T.Optional(T.String({ format: 'uuid' })), lat: T.Optional(T.Number()), lon: T.Optional(T.Number()), notes: T.Optional(T.String({ maxLength: 300 })), paymentMethod: T.Optional(T.Union([T.Literal('FLEET_ACCOUNT'), T.Literal('UPI'), T.Literal('CASH')])) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'market:order');
      const r = await S.db.system((sql) => placeOrder(sql, actor, req.body));
      return reply.status(201).send(r);
    },
  );

  app.get('/api/v1/orders', { schema: { tags, querystring: T.Object({ side: T.Optional(T.Union([T.Literal('buyer'), T.Literal('partner')])), status: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    const side = req.query.side ?? (actor.orgType === 'PARTNER' ? 'partner' : 'buyer');
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(
        `SELECT o.*, sp.name AS service_name, sp.lat AS sp_lat, sp.lon AS sp_lon, (SELECT json_agg(json_build_object('name', l.name, 'qty', l.qty, 'unit', l.unit, 'amountMinor', l.amount_minor)) FROM market.order_lines l WHERE l.order_id = o.id) AS lines
           FROM market.orders o JOIN market.service_points sp ON sp.id = o.service_point_id
          WHERE (CASE WHEN $1 = 'partner' THEN o.partner_org_id ELSE o.buyer_org_id END) = $2 AND ($3::text IS NULL OR o.status = $3) AND ($4::uuid IS NULL OR o.driver_id = $4)
          ORDER BY o.created_at DESC LIMIT 200`,
        [side, actor.orgId, req.query.status ?? null, actor.role === 'DRIVER' ? actor.driverId : null],
      ),
    );
  });

  app.get('/api/v1/orders/:id', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => {
      const o = await sql.maybe(`SELECT o.*, sp.name AS service_name, sp.address, sp.lat AS sp_lat, sp.lon AS sp_lon FROM market.orders o JOIN market.service_points sp ON sp.id = o.service_point_id WHERE o.id = $1`, [req.params.id]);
      if (!o) throw notFound('Order');
      const lines = await sql.query(`SELECT name, qty, unit, unit_price_minor, amount_minor FROM market.order_lines WHERE order_id = $1`, [req.params.id]);
      const events = await sql.query(`SELECT at, status, note FROM market.order_events WHERE order_id = $1 ORDER BY at`, [req.params.id]);
      delete (o as Record<string, unknown>).verify_code_hash;
      return { ...o, lines, events };
    });
  });

  app.post('/api/v1/orders/:id/status', { schema: { tags, params: IdParams, body: T.Object({ status: T.String({ maxLength: 20 }), code: T.Optional(T.String({ pattern: '^[0-9]{4}$' })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'market:fulfil', 'market:order');
    return S.db.system((sql) => transitionOrder(sql, actor, req.params.id, req.body.status, req.body.code));
  });

  app.post('/api/v1/orders/:id/rate', { schema: { tags, params: IdParams, body: T.Object({ stars: T.Integer({ minimum: 1, maximum: 5 }) }) } }, async (req) => {
    const actor = auth(req);
    await S.db.system(async (sql) => {
      const o = await sql.maybe<{ buyer_org_id: string; status: string; service_point_id: string }>(`SELECT buyer_org_id, status, service_point_id FROM market.orders WHERE id = $1`, [req.params.id]);
      if (!o || o.buyer_org_id !== actor.orgId) throw notFound('Order');
      if (o.status !== 'COMPLETED') throw conflict('NOT_COMPLETED', 'Rate after completion');
      await sql.query(`UPDATE market.orders SET rating = $2 WHERE id = $1`, [req.params.id, req.body.stars]);
      await sql.query(`UPDATE market.service_points sp SET rating_avg = r.a, rating_count = r.n FROM (SELECT avg(rating)::numeric(3,2) AS a, count(rating)::int AS n FROM market.orders WHERE service_point_id = $1 AND rating IS NOT NULL) r WHERE sp.id = $1`, [o.service_point_id]);
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- fleet spend policies
  app.get('/api/v1/spend-policies', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:view', 'finance:view');
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT * FROM market.spend_policies ORDER BY category`));
  });
  app.put('/api/v1/spend-policies', { schema: { tags, body: T.Object({ category: T.String(), dailyLimitMinor: T.Integer({ minimum: 0 }), perOrderLimitMinor: T.Integer({ minimum: 0 }), active: T.Boolean() }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'fleet:manage', 'finance:manage');
    await S.db.tx(tenantOf(actor), (sql) =>
      sql.query(`INSERT INTO market.spend_policies (org_id, category, daily_limit_minor, per_order_limit_minor, active) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, category) DO UPDATE SET daily_limit_minor = EXCLUDED.daily_limit_minor, per_order_limit_minor = EXCLUDED.per_order_limit_minor, active = EXCLUDED.active`, [actor.orgId, req.body.category, req.body.dailyLimitMinor, req.body.perOrderLimitMinor, req.body.active]),
    );
    return { ok: true };
  });

  // ---------------------------------------------------------------- weighbridge (Cargo Protection, seam 6)
  app.post(
    '/api/v1/weighments',
    { schema: { tags: ['Cargo protection'], body: T.Object({ servicePointId: T.String({ format: 'uuid' }), vehicleReg: T.String({ maxLength: 15 }), tareKg: T.Integer({ minimum: 500, maximum: 60000 }), grossKg: T.Integer({ minimum: 500, maximum: 80000 }), tripId: T.Optional(T.String({ format: 'uuid' })), orderId: T.Optional(T.String({ format: 'uuid' })), operatorName: T.Optional(T.String({ maxLength: 60 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'market:fulfil');
      const b = req.body;
      if (b.grossKg < b.tareKg) throw badRequest('INVALID_WEIGHTS', 'Gross weight must be at least the tare weight');
      const r = await S.db.system(async (sql) => {
        const sp = await sql.maybe<{ org_id: string; category: string; verified: boolean }>(`SELECT org_id, category, verified FROM market.service_points WHERE id = $1`, [b.servicePointId]);
        if (!sp || sp.org_id !== actor.orgId || sp.category !== 'WEIGHBRIDGE') throw notFound('Weighbridge');
        const reg = b.vehicleReg.toUpperCase().replace(/[\s-]/g, '');
        const v = await sql.maybe<{ id: string; org_id: string; vehicle_class: string; gvw_kg: number }>(`SELECT id, org_id, vehicle_class, gvw_kg FROM fleet.vehicles WHERE upper(replace(registration_no, ' ', '')) = $1 AND status <> 'REMOVED'`, [reg]);
        const trip = b.tripId ? await sql.maybe<{ id: string; shipment_id: string; carrier_org_id: string }>(`SELECT id, shipment_id, carrier_org_id FROM exec.trips WHERE id = $1`, [b.tripId]) : null;
        const declared = trip ? (await sql.one<{ weight_kg: number }>(`SELECT weight_kg FROM freight.shipments WHERE id = $1`, [trip.shipment_id])).weight_kg : null;
        const slip = ref('WB', 8);
        const evidence = sha256Hex(`${slip}|${reg}|${b.tareKg}|${b.grossKg}|${new Date().toISOString()}`);
        await sql.query(
          `INSERT INTO market.weighments (order_id, trip_id, service_point_id, partner_org_id, carrier_org_id, vehicle_reg, tare_kg, gross_kg, declared_kg, gvw_kg, slip_no, operator_name, evidence_hash, grade) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [b.orderId ?? null, trip?.id ?? null, b.servicePointId, actor.orgId, v?.org_id ?? trip?.carrier_org_id ?? null, reg, b.tareKg, b.grossKg, declared, v?.gvw_kg ?? null, slip, b.operatorName ?? null, evidence, sp.verified ? 'E3' : 'E2'],
        );
        const net = b.grossKg - b.tareKg;
        const alerts: string[] = [];
        if (v && b.grossKg > v.gvw_kg) alerts.push(`OVERLOAD: gross ${b.grossKg} kg exceeds GVW ${v.gvw_kg} kg by ${b.grossKg - v.gvw_kg} kg`);
        if (declared && Math.abs(net - declared) / declared > 0.02) alerts.push(`WEIGHT_DISCREPANCY: net ${net} kg vs declared ${declared} kg`);
        if (trip) for (const a of alerts) await raiseException(sql, trip.id, { kind: a.startsWith('OVERLOAD') ? 'OVERLOAD' : 'WEIGHT_DISCREPANCY', severity: a.startsWith('OVERLOAD') ? 'HIGH' : 'MEDIUM', title: a, detail: { slip, net, declared } });
        return { slipNo: slip, netKg: net, evidenceHash: evidence, alerts, vehicleClass: v ? vehicleClass(v.vehicle_class).label : null };
      });
      return reply.status(201).send(r);
    },
  );
  app.get('/api/v1/weighments', { schema: { tags: ['Cargo protection'] } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT * FROM market.weighments ORDER BY captured_at DESC LIMIT 100`));
  });

  // ---------------------------------------------------------------- returnable packaging (Reverse Logistics)
  app.get('/api/v1/rti', { schema: { tags: ['Reverse logistics'] } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), async (sql) => ({
      balances: await sql.query(`SELECT item, place_code, sum(CASE WHEN kind IN ('RECEIVE','RETURN') THEN qty ELSE -qty END)::int AS on_hand, sum(CASE WHEN kind IN ('LOSS','DAMAGE') THEN qty ELSE 0 END)::int AS lost FROM market.rti_movements GROUP BY item, place_code ORDER BY item, place_code`),
      movements: await sql.query(`SELECT * FROM market.rti_movements ORDER BY at DESC LIMIT 100`),
    }));
  });
  app.post('/api/v1/rti', { schema: { tags: ['Reverse logistics'], body: T.Object({ item: T.String(), placeCode: T.String(), kind: T.Union([T.Literal('RECEIVE'), T.Literal('ISSUE'), T.Literal('RETURN'), T.Literal('LOSS'), T.Literal('DAMAGE')]), qty: T.Integer({ minimum: 1, maximum: 100000 }), counterparty: T.Optional(T.String({ maxLength: 80 })), tripId: T.Optional(T.String({ format: 'uuid' })), note: T.Optional(T.String({ maxLength: 200 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    const b = req.body;
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`INSERT INTO market.rti_movements (org_id, item, place_code, kind, qty, counterparty, trip_id, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [actor.orgId, b.item, b.placeCode, b.kind, b.qty, b.counterparty ?? null, b.tripId ?? null, b.note ?? null]));
    return reply.status(201).send({ ok: true });
  });

  // Partner earnings view (marketplace ledger, own accounts only via RLS).
  app.get('/api/v1/partner/earnings', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view', 'market:manage');
    return S.db.tx(tenantOf(actor), async (sql) => ({
      accounts: await sql.query(`SELECT code, name, balance_minor FROM ledger.accounts WHERE org_id = $1`, [actor.orgId]),
      postings: await sql.query(`SELECT direction, amount_minor, description, created_at FROM ledger.postings WHERE org_id = $1 ORDER BY created_at DESC LIMIT 100`, [actor.orgId]),
      stats: await sql.one(`SELECT count(*)::int AS orders, count(*) FILTER (WHERE status = 'COMPLETED')::int AS completed, coalesce(sum(subtotal_minor - commission_minor) FILTER (WHERE status = 'COMPLETED'), 0)::bigint AS net_minor, avg(rating)::numeric(3,2) AS rating FROM market.orders WHERE partner_org_id = $1`, [actor.orgId]),
    }));
  });
}
