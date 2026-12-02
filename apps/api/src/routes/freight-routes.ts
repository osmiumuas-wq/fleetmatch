// Freight Network HTTP API: quotes, shipments, load board, quote locks, award, bids, contracts, addresses.

import type { App } from '../lib/http.ts';
import { facilityScores, profilesFor, profitForLoad } from '../modules/insights.ts';
import { cityRules, entryForLoad } from '../modules/groundops.ts';
import { Type as T } from 'typebox';
import { haversineKm, roadKm, vehicleClass, VEHICLE_CLASSES } from '@fleetmatch/shared';
import { auth, IdParams, Paging, paging } from '../lib/http.ts';
import { notFound } from '../lib/errors.ts';
import { requireOrgType, requirePerm, tenantOf } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { S } from '../platform/services.ts';
import { awardTender, cancelShipment, createQuote, createShipments, lockQuote, netPayoutCard, placeBid, shipperQuoteView } from '../modules/freight.ts';
import { isInterstate } from '../modules/tax.ts';

const Location = T.Object({
  placeCode: T.Optional(T.String({ maxLength: 8 })),
  name: T.Optional(T.String({ maxLength: 160 })),
  address: T.Optional(T.String({ maxLength: 300 })),
  lat: T.Optional(T.Number({ minimum: -90, maximum: 90 })),
  lon: T.Optional(T.Number({ minimum: -180, maximum: 180 })),
  state: T.Optional(T.String({ maxLength: 4 })),
  contactName: T.Optional(T.String({ maxLength: 80 })),
  contactPhone: T.Optional(T.String({ maxLength: 16 })),
});

const ShipmentBody = T.Object({
  origin: Location,
  destination: Location,
  pickupFrom: T.String({ format: 'date-time' }),
  pickupTo: T.String({ format: 'date-time' }),
  deliverBy: T.Optional(T.String({ format: 'date-time' })),
  vehicleClass: T.String({ maxLength: 30 }),
  bodyType: T.Optional(T.String({ maxLength: 12 })),
  weightKg: T.Integer({ minimum: 1, maximum: 60000 }),
  volumeCbm: T.Optional(T.Number({ minimum: 0, maximum: 200 })),
  packages: T.Optional(T.Integer({ minimum: 1, maximum: 100000 })),
  cargoType: T.String({ maxLength: 20 }),
  commodity: T.Optional(T.String({ maxLength: 120 })),
  hsnCode: T.Optional(T.String({ pattern: '^[0-9]{4,8}$' })),
  cargoValueMinor: T.Integer({ minimum: 0, maximum: 100_000_000_000 }),
  hazmatClass: T.Optional(T.String({ maxLength: 10 })),
  tempMinC: T.Optional(T.Number({ minimum: -30, maximum: 30 })),
  tempMaxC: T.Optional(T.Number({ minimum: -30, maximum: 40 })),
  specialInstructions: T.Optional(T.String({ maxLength: 500 })),
  settlementTrack: T.Optional(T.Union([T.Literal('PA_ESCROW'), T.Literal('OFF_ESCROW_UTR')])),
  insuranceOpted: T.Optional(T.Boolean()),
  consignee: T.Optional(T.Object({ name: T.String({ maxLength: 120 }), phone: T.Optional(T.String({ maxLength: 16 })), email: T.Optional(T.String({ maxLength: 160 })), gstin: T.Optional(T.String({ maxLength: 15 })) })),
  trucks: T.Optional(T.Integer({ minimum: 1, maximum: 20 })),
  tenderMode: T.Optional(T.Union([T.Literal('FIXED'), T.Literal('BID')])),
  quoteId: T.Optional(T.String({ format: 'uuid' })),
});

export function registerFreightRoutes(app: App) {
  const tags = ['Freight'];

  app.post('/api/v1/quotes', { schema: { tags, body: ShipmentBody, summary: 'Instant quote with market benchmark and carbon estimate' } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create');
    const r = await S.db.system((sql) => createQuote(sql, actor, req.body as never));
    return shipperQuoteView(r.q, { quoteId: r.quoteId, validUntil: r.validUntil, contract: r.contract });
  });

  app.post('/api/v1/shipments', { schema: { tags, body: ShipmentBody, summary: 'Book shipment(s) and open the tender cascade' } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create');
    requireOrgType(actor, 'SHIPPER', 'BROKER');
    const r = await S.db.system((sql) => createShipments(sql, actor, req.body as never));
    return reply.status(201).send(r);
  });

  app.get('/api/v1/shipments', { schema: { tags, querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:view');
    const { limit, offset } = paging(req.query);
    return S.db.tx(tenantOf(actor), async (sql) => {
      const rows = await sql.query(
        `SELECT s.id, s.ref, s.status, s.kind, s.group_ref, s.origin->>'name' AS origin_name, s.destination->>'name' AS dest_name, s.origin_code, s.dest_code,
                s.pickup_from, s.pickup_to, s.deliver_by, s.vehicle_class, s.weight_kg, s.cargo_type, s.commodity, s.distance_km, s.price_minor, s.tax_minor, s.total_minor,
                s.settlement_track, s.created_at, t.id AS trip_id, t.ref AS trip_ref, t.state AS trip_state, t.eta_at, t.progress_pct, t.risk_level, t.open_exceptions, t.pod_grade
           FROM freight.shipments s LEFT JOIN LATERAL (SELECT * FROM exec.trips x WHERE x.shipment_id = s.id ORDER BY x.created_at DESC LIMIT 1) t ON true
          WHERE ($1::text IS NULL OR s.status = $1 OR t.state = $1) AND ($2::text IS NULL OR s.ref ILIKE '%' || $2 || '%' OR s.origin->>'name' ILIKE '%' || $2 || '%' OR s.destination->>'name' ILIKE '%' || $2 || '%')
          ORDER BY s.created_at DESC LIMIT $3 OFFSET $4`,
        [req.query.status ?? null, req.query.q ?? null, limit, offset],
      );
      const counts = await sql.query(`SELECT status, count(*)::int AS n FROM freight.shipments GROUP BY status`);
      return { items: rows, counts };
    });
  });

  app.get('/api/v1/shipments/:id', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:view');
    const view = await S.db.tx(tenantOf(actor), async (sql) => {
      const s = await sql.maybe(`SELECT * FROM freight.shipments WHERE id = $1`, [req.params.id]);
      if (!s) throw notFound('Shipment');
      const tenders = await sql.query(`SELECT id, ref, status, mode, phase, expires_at, phase_ends_at, awarded_at, trip_id, created_at FROM freight.tenders WHERE shipment_id = $1 ORDER BY created_at DESC`, [req.params.id]);
      const trips = await sql.query(`SELECT id, ref, state, eta_at, progress_pct, pod_grade, execution_mode, created_at FROM exec.trips WHERE shipment_id = $1 ORDER BY created_at DESC`, [req.params.id]);
      const quote = s.quote_id ? await sql.maybe(`SELECT id, price_minor, gst_minor, total_minor, breakdown, benchmark, carbon, created_at FROM freight.quotes WHERE id = $1`, [s.quote_id]) : null;
      const related = await sql.query(`SELECT id, ref, kind, status FROM freight.shipments WHERE parent_shipment_id = $1 OR (group_ref IS NOT NULL AND group_ref = $2 AND id <> $3)`, [req.params.id, s.group_ref, req.params.id]);
      const consignee = { ...(s.consignee ?? {}) };
      delete (consignee as Record<string, unknown>).phoneVaultId;
      return { ...s, consignee, tenders, trips, quote, related };
    });
    // Aggregate bid count only (amounts are carrier-confidential).
    const bids = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM freight.bids b JOIN freight.tenders t ON t.id = b.tender_id WHERE t.shipment_id = $1 AND b.status = 'ACTIVE'`, [req.params.id]);
    return { ...view, activeBids: bids[0]?.n ?? 0 };
  });

  app.post('/api/v1/shipments/:id/cancel', { schema: { tags, params: IdParams, body: T.Object({ reason: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:cancel');
    return S.db.system((sql) => cancelShipment(sql, actor, req.params.id, req.body.reason));
  });

  // ---------------------------------------------------------------- carrier load board
  app.get(
    '/api/v1/loadboard',
    {
      schema: {
        tags,
        summary: 'Open loads with net-payout card, deadhead match and backhaul fit',
        querystring: T.Object({ origin: T.Optional(T.String()), dest: T.Optional(T.String()), vehicleClass: T.Optional(T.String()), region: T.Optional(T.String()), sort: T.Optional(T.Union([T.Literal('match'), T.Literal('pickup'), T.Literal('payout'), T.Literal('perkm')])), limit: T.Optional(T.Integer({ minimum: 1, maximum: 200 })) }),
      },
    },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'tender:view');
      requireOrgType(actor, 'CARRIER', 'BROKER');
      const q = req.query;
      const { tenders, vehicles, trips, myBids, locks } = await S.db.tx(tenantOf(actor), async (sql) => {
        const tenders = await sql.query<{ id: string; ref: string; mode: string; phase: string; load: Record<string, unknown>; origin_lat: number; origin_lon: number; dest_lat: number; dest_lon: number; origin_code: string; dest_code: string; origin_region: string; dest_region: string; pickup_from: Date; pickup_to: Date; vehicle_class: string; settlement_track: string; expires_at: Date; phase_ends_at: Date | null; offer_payout_minor: number; escalations: number; shipper_org_id: string; shipper_name: string; shipper_rating: number | null; shipper_trust: number }>(
          `SELECT t.id, t.ref, t.mode, t.phase, t.load, t.origin_lat, t.origin_lon, t.dest_lat, t.dest_lon, t.origin_code, t.dest_code, t.origin_region, t.dest_region, t.pickup_from, t.pickup_to,
                  t.vehicle_class, t.settlement_track, t.expires_at, t.phase_ends_at, o.offer_payout_minor, o.escalations, t.shipper_org_id, so.name AS shipper_name, so.rating_avg AS shipper_rating, so.trust_score AS shipper_trust
             FROM freight.tenders t JOIN freight.tender_offers o ON o.tender_id = t.id JOIN core.orgs so ON so.id = t.shipper_org_id
            WHERE t.status = 'OPEN' AND t.shipper_org_id <> $1 AND t.expires_at > now()
              AND ($2::text IS NULL OR t.origin_code = $2) AND ($3::text IS NULL OR t.dest_code = $3) AND ($4::text IS NULL OR t.vehicle_class = $4) AND ($5::text IS NULL OR t.origin_region = $5)
            ORDER BY t.pickup_from LIMIT $6`,
          [actor.orgId, q.origin ?? null, q.dest ?? null, q.vehicleClass ?? null, q.region ?? null, q.limit ?? 100],
        );
        const vehicles = await sql.query<{ id: string; registration_no: string; vehicle_class: string; body_type: string; capacity_kg: number; lat: number | null; lon: number | null; home_base: string | null }>(
          `SELECT v.id, v.registration_no, v.vehicle_class, v.body_type, v.capacity_kg, p.lat, p.lon, v.home_base FROM fleet.vehicles v LEFT JOIN exec.vehicle_positions p ON p.vehicle_id = v.id
            WHERE v.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM exec.capacity_leases l WHERE l.resource_type = 'VEHICLE' AND l.resource_id = v.id AND l.status IN ('HOLD','COMMITTED') AND upper(l.during) > now() + interval '6 hours')`,
        );
        const trips = await sql.query<{ id: string; ref: string; dest_lat: number; dest_lon: number; eta_at: Date | null; planned_delivery_at: Date; vehicle_id: string }>(`SELECT id, ref, dest_lat, dest_lon, eta_at, planned_delivery_at, vehicle_id FROM exec.trips WHERE carrier_org_id = $1 AND state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK')`, [actor.orgId]);
        const myBids = await sql.query<{ tender_id: string; amount_minor: number }>(`SELECT tender_id, amount_minor FROM freight.bids WHERE status = 'ACTIVE'`);
        const locks = await sql.query<{ tender_id: string; id: string; locked_payout_minor: number; expires_at: Date }>(`SELECT DISTINCT ON (tender_id) tender_id, id, locked_payout_minor, expires_at FROM freight.quote_locks WHERE consumed_at IS NULL AND expires_at > now() ORDER BY tender_id, created_at DESC`);
        return { tenders, vehicles, trips, myBids, locks };
      });
      const cards = await S.db.system(async (sql) => {
        const out = new Map<string, Awaited<ReturnType<typeof netPayoutCard>>>();
        for (const t of tenders) out.set(t.id, await netPayoutCard(sql, actor.orgId, t.offer_payout_minor, isInterstate((t.load.origin as { state?: string }).state, (t.load.destination as { state?: string }).state)));
        return out;
      });
      // Per-truck profitability and the shipper facility's track record on waiting times.
      const { profiles, facilities, rules } = await S.db.system(async (sql) => ({ profiles: await profilesFor(sql, actor.orgId), facilities: await facilityScores(sql), rules: await cityRules(sql) }));
      const facility = (shipperOrgId: string, stop: 'PICKUP' | 'DROP', place: string | null) => facilities.find((f) => f.shipper_org_id === shipperOrgId && f.stop === stop && f.place_code === place) ?? null;
      const items = tenders.map((t) => {
        const load = t.load as { weightKg: number; bodyType: string; distanceKm: number };
        const compatible = vehicles.filter((v) => v.capacity_kg >= load.weightKg && v.body_type === load.bodyType);
        let best: { vehicleId: string; registrationNo: string; deadheadKm: number } | null = null;
        for (const v of compatible) {
          if (v.lat === null || v.lon === null) continue;
          const km = roadKm({ lat: v.lat, lon: v.lon }, { lat: t.origin_lat, lon: t.origin_lon });
          if (!best || km < best.deadheadKm) best = { vehicleId: v.id, registrationNo: v.registration_no, deadheadKm: km };
        }
        // Backhaul fit: one of our trips ends near this pickup before the window closes.
        const backhaul = trips
          .map((tr) => ({ tr, km: haversineKm({ lat: tr.dest_lat, lon: tr.dest_lon }, { lat: t.origin_lat, lon: t.origin_lon }) }))
          .filter(({ tr, km }) => km < 75 && new Date(tr.eta_at ?? tr.planned_delivery_at).getTime() < new Date(t.pickup_to).getTime())
          .sort((a, b) => a.km - b.km)[0];
        const perKm = Math.round(t.offer_payout_minor / Math.max(1, load.distanceKm));
        const deadhead = backhaul ? Math.round(backhaul.km) : best?.deadheadKm ?? null;
        const matchScore = Math.max(0, Math.min(100, Math.round(100 - (deadhead ?? 400) / 4 + (backhaul ? 15 : 0) + (compatible.length ? 10 : -40) + (t.shipper_trust - 60) / 4)));
        const lock = locks.find((l) => l.tender_id === t.id);
        return {
          id: t.id, ref: t.ref, mode: t.mode, phase: t.phase, load: t.load, originCode: t.origin_code, destCode: t.dest_code, originRegion: t.origin_region, destRegion: t.dest_region,
          pickupFrom: t.pickup_from, pickupTo: t.pickup_to, vehicleClass: t.vehicle_class, vehicleLabel: vehicleClass(t.vehicle_class).label, settlementTrack: t.settlement_track, expiresAt: t.expires_at, phaseEndsAt: t.phase_ends_at,
          shipper: { name: t.shipper_name, rating: t.shipper_rating, trustScore: t.shipper_trust },
          offer: { payoutMinor: t.offer_payout_minor, perKmMinor: perKm, escalations: t.escalations, card: cards.get(t.id) },
          match: { score: matchScore, compatibleVehicles: compatible.length, nearest: best, backhaul: backhaul ? { tripId: backhaul.tr.id, tripRef: backhaul.tr.ref, km: Math.round(backhaul.km), vehicleId: backhaul.tr.vehicle_id } : null },
          economics: profitForLoad(profiles, backhaul?.tr.vehicle_id ?? best?.vehicleId, t.offer_payout_minor, load.distanceKm, deadhead),
          facility: { pickup: facility(t.shipper_org_id, 'PICKUP', t.origin_code), drop: facility(t.shipper_org_id, 'DROP', t.dest_code) },
          entry: entryForLoad(rules, t.vehicle_class, t.origin_code, t.dest_code, new Date(t.pickup_from), Number((t.load as { transitMin?: number }).transitMin ?? 0)),
          myBidMinor: myBids.find((b) => b.tender_id === t.id)?.amount_minor ?? null,
          quoteLock: lock ? { id: lock.id, lockedPayoutMinor: lock.locked_payout_minor, expiresAt: lock.expires_at } : null,
        };
      });
      const sort = q.sort ?? 'match';
      items.sort((a, b) =>
        sort === 'pickup' ? new Date(a.pickupFrom).getTime() - new Date(b.pickupFrom).getTime() : sort === 'payout' ? b.offer.payoutMinor - a.offer.payoutMinor : sort === 'perkm' ? b.offer.perKmMinor - a.offer.perKmMinor : b.match.score - a.match.score,
      );
      return { items, vehicleClasses: VEHICLE_CLASSES.map((v) => ({ code: v.code, label: v.label })) };
    },
  );

  app.post('/api/v1/tenders/:id/lock', { schema: { tags, params: IdParams, summary: 'Freeze the offered payout for this carrier (default 300 s)' } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'tender:accept', 'tender:bid');
    return S.db.system((sql) => lockQuote(sql, actor, req.params.id));
  });

  app.post(
    '/api/v1/tenders/:id/accept',
    {
      schema: {
        tags,
        params: IdParams,
        summary: 'Exclusive award: tender compare-and-swap + capacity leases (409 CAPACITY_CONFLICT / TENDER_NOT_OPEN / QUOTE_LOCK_EXPIRED)',
        body: T.Object({ vehicleId: T.String({ format: 'uuid' }), driverId: T.String({ format: 'uuid' }), executionMode: T.Optional(T.Union([T.Literal('A'), T.Literal('B')])), quoteLockId: T.Optional(T.String({ format: 'uuid' })) }),
      },
    },
    async (req) => {
      const actor = auth(req);
      requirePerm(actor, 'tender:accept');
      requireOrgType(actor, 'CARRIER', 'BROKER');
      return S.db.system((sql) => awardTender(sql, actor, req.params.id, { vehicleId: req.body.vehicleId, driverId: req.body.driverId, executionMode: req.body.executionMode ?? 'A', quoteLockId: req.body.quoteLockId ?? null }));
    },
  );

  app.post(
    '/api/v1/tenders/:id/bids',
    { schema: { tags, params: IdParams, body: T.Object({ amountMinor: T.Integer({ minimum: 10000 }), vehicleId: T.String({ format: 'uuid' }), driverId: T.String({ format: 'uuid' }), note: T.Optional(T.String({ maxLength: 300 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'tender:bid');
      requireOrgType(actor, 'CARRIER', 'BROKER');
      const r = await S.db.system((sql) => placeBid(sql, actor, req.params.id, req.body));
      return reply.status(201).send(r);
    },
  );

  app.post('/api/v1/tenders/:id/decline', { schema: { tags, params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'tender:view');
    await S.db.tx(tenantOf(actor), (sql) => sql.query(`UPDATE freight.tender_invites SET declined_at = now() WHERE tender_id = $1 AND carrier_org_id = $2`, [req.params.id, actor.orgId]));
    return { ok: true };
  });

  // ---------------------------------------------------------------- contracts (Contract Intelligence Ω)
  app.get('/api/v1/contracts', { schema: { tags: ['Contracts'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:view', 'finance:view');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const contracts = await sql.query(`SELECT c.*, (c.valid_to - current_date) AS days_to_expiry FROM freight.contracts c ORDER BY c.created_at DESC`);
      const lanes = await sql.query(`SELECT * FROM freight.contract_lanes`);
      const carriers = contracts.length ? await sql.query(`SELECT id, name, trust_score, rating_avg FROM core.orgs WHERE id = ANY($1)`, [[...new Set(contracts.flatMap((c) => c.preferred_carriers as string[]))]]) : [];
      return contracts.map((c) => ({ ...c, lanes: lanes.filter((l) => l.contract_id === c.id), carriers: carriers.filter((o) => (c.preferred_carriers as string[]).includes(o.id)) }));
    });
  });

  app.post(
    '/api/v1/contracts',
    {
      schema: {
        tags: ['Contracts'],
        body: T.Object({
          name: T.String({ minLength: 3, maxLength: 120 }),
          validFrom: T.String({ format: 'date' }),
          validTo: T.String({ format: 'date' }),
          paymentTermsDays: T.Optional(T.Integer({ minimum: 0, maximum: 120 })),
          sla: T.Optional(T.Object({ onTimePickupPct: T.Optional(T.Number()), onTimeDeliveryPct: T.Optional(T.Number()), podWithinHours: T.Optional(T.Integer()), detentionFreeHours: T.Optional(T.Integer()), detentionPerHourMinor: T.Optional(T.Integer()), lateDeliveryPenaltyBps: T.Optional(T.Integer()) })),
          preferredCarriers: T.Optional(T.Array(T.String({ format: 'uuid' }), { maxItems: 10 })),
          lanes: T.Array(T.Object({ originCode: T.String(), destCode: T.String(), vehicleClass: T.String(), rateMinor: T.Integer({ minimum: 100000 }) }), { minItems: 1, maxItems: 100 }),
          supersedes: T.Optional(T.String({ format: 'uuid' })),
        }),
      },
    },
    async (req, reply) => {
      const actor = auth(req);
      requirePerm(actor, 'shipment:create');
      const b = req.body;
      const id = await S.db.tx(tenantOf(actor), async (sql) => {
        let version = 1;
        if (b.supersedes) {
          const prev = await sql.maybe<{ version: number }>(`SELECT version FROM freight.contracts WHERE id = $1`, [b.supersedes]);
          if (!prev) throw notFound('Contract');
          version = prev.version + 1;
          await sql.query(`UPDATE freight.contracts SET status = 'EXPIRED' WHERE id = $1`, [b.supersedes]);
        }
        const c = await sql.one<{ id: string }>(
          `INSERT INTO freight.contracts (org_id, name, version, parent_id, valid_from, valid_to, payment_terms_days, sla, preferred_carriers, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [actor.orgId, b.name, version, b.supersedes ?? null, b.validFrom, b.validTo, b.paymentTermsDays ?? 15, JSON.stringify(b.sla ?? {}), b.preferredCarriers ?? [], actor.userId],
        );
        for (const l of b.lanes) {
          vehicleClass(l.vehicleClass);
          await sql.query(`INSERT INTO freight.contract_lanes (org_id, contract_id, origin_code, dest_code, vehicle_class, rate_minor) VALUES ($1, $2, $3, $4, $5, $6)`, [actor.orgId, c.id, l.originCode, l.destCode, l.vehicleClass, l.rateMinor]);
        }
        await audit(sql, actor, { action: 'contract.created', entityType: 'contract', entityId: c.id, data: { name: b.name, version, lanes: b.lanes.length } });
        return c.id;
      });
      return reply.status(201).send({ id });
    },
  );

  // Carrier directory for picking preferred/contract carriers (public profile data only).
  app.get('/api/v1/carriers', { schema: { tags: ['Contracts'], querystring: T.Object({ q: T.Optional(T.String({ maxLength: 60 })) }) } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(`SELECT id, name, city, trust_score, rating_avg, rating_count, kyc_status FROM core.orgs WHERE type IN ('CARRIER','BROKER') AND status = 'ACTIVE' AND id <> $1 AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%') ORDER BY trust_score DESC LIMIT 50`, [actor.orgId, req.query.q ?? null]),
    );
  });

  // ---------------------------------------------------------------- saved addresses
  app.get('/api/v1/addresses', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT * FROM freight.addresses ORDER BY label`));
  });
  app.post(
    '/api/v1/addresses',
    { schema: { tags, body: T.Object({ label: T.String({ maxLength: 80 }), line1: T.Optional(T.String({ maxLength: 200 })), city: T.String({ maxLength: 60 }), state: T.Optional(T.String({ maxLength: 4 })), pincode: T.Optional(T.String({ pattern: '^[1-9][0-9]{5}$' })), placeCode: T.Optional(T.String()), lat: T.Number(), lon: T.Number(), contactName: T.Optional(T.String({ maxLength: 80 })), gstin: T.Optional(T.String({ maxLength: 15 })), dockHours: T.Optional(T.String({ maxLength: 60 })) }) } },
    async (req, reply) => {
      const actor = auth(req);
      const b = req.body;
      const r = await S.db.tx(tenantOf(actor), (sql) =>
        sql.one(`INSERT INTO freight.addresses (org_id, label, line1, city, state, pincode, place_code, lat, lon, contact_name, gstin, dock_hours) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`, [actor.orgId, b.label, b.line1 ?? null, b.city, b.state ?? null, b.pincode ?? null, b.placeCode ?? null, b.lat, b.lon, b.contactName ?? null, b.gstin ?? null, b.dockHours ?? null]),
      );
      return reply.status(201).send(r);
    },
  );
}
