// Freight Network (Division 1): quotes, shipments, tender cascade, quote locks, bids and the exclusive award.
//
// Award = one transaction: tender compare-and-swap (status OPEN -> AWARDED) + trip + capacity leases guarded
// by EXCLUDE constraints (P2) + bilateral envelopes (P7) + internal margin row. Any conflict rolls everything back.

import {
  PLACES, placeByCode, ref, roadKm, transitMinutes, vehicleClass, ACTIVE_TRIP_STATES, type Place, type SettlementTrack, type TripState,
} from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { emit } from '../platform/events.ts';
import { enqueue, registerJob } from '../platform/jobs.ts';
import { notify, notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { vaultPut } from '../platform/vault.ts';
import { assertDriverRested } from './fleet.ts';
import { computeQuote, type QuoteInput, type QuoteResult } from './pricing.ts';
import { computeGst, computeTds, ewbRequired, isInterstate, type PayeeTaxProfile } from './tax.ts';
import { participants, transitionTrip, tripEvent, tripLeaseWindow, lockTrip, raiseException } from './exec.ts';
import { financialYear } from '@fleetmatch/shared';

// ---------------------------------------------------------------- locations
export interface LocationInput {
  placeCode?: string;
  name?: string;
  address?: string;
  lat?: number;
  lon?: number;
  state?: string;
  contactName?: string;
  contactPhone?: string;
}

export interface ResolvedLocation {
  code: string | null;
  name: string;
  address: string | null;
  lat: number;
  lon: number;
  state: string | null;
  region: string | null;
  contactName: string | null;
}

export function resolveLocation(l: LocationInput): ResolvedLocation {
  if (l.placeCode) {
    const p = placeByCode(l.placeCode);
    if (!p) throw badRequest('UNKNOWN_PLACE', `Unknown place code ${l.placeCode}`);
    return { code: p.code, name: l.name ?? p.name, address: l.address ?? null, lat: l.lat ?? p.lat, lon: l.lon ?? p.lon, state: p.state, region: p.region, contactName: l.contactName ?? null };
  }
  if (typeof l.lat !== 'number' || typeof l.lon !== 'number' || !l.name) throw badRequest('LOCATION_REQUIRED', 'Provide a place code or name + coordinates');
  // Attach to the nearest hub for lane analytics.
  let best: Place = PLACES[0]!;
  let bestD = Infinity;
  for (const p of PLACES) {
    const d = Math.hypot(p.lat - l.lat, p.lon - l.lon);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return { code: bestD < 0.6 ? best.code : null, name: l.name, address: l.address ?? null, lat: l.lat, lon: l.lon, state: l.state ?? best.state, region: best.region, contactName: l.contactName ?? null };
}

// ---------------------------------------------------------------- quotes
export interface ShipmentInput {
  origin: LocationInput;
  destination: LocationInput;
  pickupFrom: string;
  pickupTo: string;
  deliverBy?: string;
  vehicleClass: string;
  bodyType?: string;
  weightKg: number;
  volumeCbm?: number;
  packages?: number;
  cargoType: string;
  commodity?: string;
  hsnCode?: string;
  cargoValueMinor: number;
  hazmatClass?: string;
  tempMinC?: number;
  tempMaxC?: number;
  specialInstructions?: string;
  settlementTrack?: SettlementTrack;
  insuranceOpted?: boolean;
  consignee?: { name: string; phone?: string; email?: string; gstin?: string };
  trucks?: number;
  tenderMode?: 'FIXED' | 'BID';
  quoteId?: string;
}

async function contractLane(sql: Sql, orgId: string, o: ResolvedLocation, d: ResolvedLocation, cls: string) {
  if (!o.code || !d.code) return null;
  return sql.maybe<{ contract_id: string; rate_minor: number; preferred_carriers: string[]; name: string }>(
    `SELECT c.id AS contract_id, l.rate_minor, c.preferred_carriers, c.name FROM freight.contract_lanes l JOIN freight.contracts c ON c.id = l.contract_id
      WHERE c.org_id = $1 AND c.status = 'ACTIVE' AND current_date BETWEEN c.valid_from AND c.valid_to AND l.origin_code = $2 AND l.dest_code = $3 AND l.vehicle_class = $4
      ORDER BY c.version DESC LIMIT 1`,
    [orgId, o.code, d.code, cls],
  );
}

function quoteInputFrom(b: ShipmentInput, o: ResolvedLocation, d: ResolvedLocation, contractRate: number | null): QuoteInput {
  return {
    origin: { lat: o.lat, lon: o.lon, code: o.code, region: o.region, state: o.state },
    dest: { lat: d.lat, lon: d.lon, code: d.code, region: d.region, state: d.state },
    vehicleClass: b.vehicleClass,
    weightKg: b.weightKg,
    cargoType: b.cargoType,
    hazmat: !!b.hazmatClass || b.cargoType === 'HAZARDOUS',
    pickupAt: new Date(b.pickupFrom),
    settlementTrack: b.settlementTrack ?? 'PA_ESCROW',
    cargoValueMinor: b.cargoValueMinor,
    insuranceOpted: !!b.insuranceOpted,
    contractRateMinor: contractRate,
  };
}

export function shipperQuoteView(q: QuoteResult, extra: Record<string, unknown> = {}) {
  // P7: shipper sees price, taxes, benchmark and carbon — never carrier payout, fee or COGS.
  return {
    ...extra,
    distanceKm: q.distanceKm,
    transitMin: q.transitMin,
    routeProvider: q.routeProvider,
    path: q.path,
    priceMinor: q.shipper.priceMinor,
    gstRegime: q.shipper.gstRegime,
    gstMode: q.shipper.gstMode,
    gstMinor: q.shipper.gstMinor,
    reverseChargeMinor: q.shipper.reverseChargeMinor,
    totalMinor: q.shipper.totalMinor,
    lines: q.shipper.lines,
    rateSource: q.internal.rateSource === 'CONTRACT' ? 'CONTRACT' : 'MARKET',
    benchmark: { source: q.benchmark.source, samples: q.benchmark.samples, lowMinor: q.benchmark.lowMinor + Math.round(q.internal.platformFeeMinor * 0.9), medianMinor: q.benchmark.medianMinor + q.internal.platformFeeMinor, highMinor: q.benchmark.highMinor + Math.round(q.internal.platformFeeMinor * 1.1) },
    carbon: q.carbon,
  };
}

export async function createQuote(sql: Sql, actor: Actor, b: ShipmentInput) {
  const o = resolveLocation(b.origin);
  const d = resolveLocation(b.destination);
  const lane = await contractLane(sql, actor.orgId, o, d, b.vehicleClass);
  const q = await computeQuote(sql, quoteInputFrom(b, o, d, lane?.rate_minor ?? null));
  const row = await sql.one<{ id: string; valid_until: Date }>(
    `INSERT INTO freight.quotes (org_id, origin_code, dest_code, vehicle_class, distance_km, price_minor, gst_regime, gst_minor, total_minor, breakdown, benchmark, carbon, valid_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + interval '30 minutes') RETURNING id, valid_until`,
    [actor.orgId, o.code, d.code, b.vehicleClass, q.distanceKm, q.shipper.priceMinor, q.shipper.gstRegime, q.shipper.gstMinor, q.shipper.totalMinor, JSON.stringify({ lines: q.shipper.lines, gstMode: q.shipper.gstMode }), JSON.stringify(q.benchmark), JSON.stringify(q.carbon)],
  );
  await sql.query(
    `INSERT INTO freight.quote_internals (quote_id, carrier_payout_minor, ceiling_payout_minor, platform_fee_minor, cogs_minor, rate_source, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [row.id, q.internal.carrierPayoutMinor, q.internal.ceilingPayoutMinor, q.internal.platformFeeMinor, q.internal.cogsMinor, q.internal.rateSource, JSON.stringify({ cogs: q.internal.cogsBreakdown, factors: q.internal.factors })],
  );
  return { q, quoteId: row.id, validUntil: row.valid_until, contract: lane ? { id: lane.contract_id, name: lane.name } : null };
}

// ---------------------------------------------------------------- shipments + tenders
export async function createShipments(sql: Sql, actor: Actor, b: ShipmentInput) {
  const pickupFrom = new Date(b.pickupFrom);
  const pickupTo = new Date(b.pickupTo);
  if (!(pickupTo >= pickupFrom)) throw badRequest('INVALID_WINDOW', 'Pickup window end must be after its start');
  if (pickupTo.getTime() < Date.now()) throw badRequest('WINDOW_IN_PAST', 'Pickup window is in the past');
  const cls = vehicleClass(b.vehicleClass);
  const body = b.bodyType ?? cls.bodies[0]!;
  if (!cls.bodies.includes(body as never)) throw badRequest('INVALID_BODY_TYPE', `${cls.label} is not available with a ${body} body`);
  if (body === 'REEFER' && (b.tempMinC === undefined || b.tempMaxC === undefined)) throw badRequest('TEMPERATURE_REQUIRED', 'Reefer loads need a temperature range');
  const trucks = Math.min(20, Math.max(1, b.trucks ?? 1));
  const o = resolveLocation(b.origin);
  const d = resolveLocation(b.destination);
  if (o.lat === d.lat && o.lon === d.lon) throw badRequest('SAME_LOCATION', 'Origin and destination are the same');

  const lane = await contractLane(sql, actor.orgId, o, d, b.vehicleClass);
  let quote: QuoteResult;
  let quoteId: string;
  const prior = b.quoteId
    ? await sql.maybe<{ id: string; valid_until: Date; price_minor: number }>(`SELECT id, valid_until, price_minor FROM freight.quotes WHERE id = $1 AND org_id = $2 AND status = 'ISSUED'`, [b.quoteId, actor.orgId])
    : null;
  const fresh = await computeQuote(sql, quoteInputFrom(b, o, d, lane?.rate_minor ?? null));
  if (prior && new Date(prior.valid_until).getTime() > Date.now()) {
    // Honour the price the shipper saw: reuse the quote's internal split.
    const internal = await sql.one<{ carrier_payout_minor: number; ceiling_payout_minor: number; platform_fee_minor: number; cogs_minor: number }>(`SELECT * FROM freight.quote_internals WHERE quote_id = $1`, [prior.id]);
    quote = { ...fresh, shipper: { ...fresh.shipper, priceMinor: prior.price_minor }, internal: { ...fresh.internal, carrierPayoutMinor: internal.carrier_payout_minor, ceilingPayoutMinor: internal.ceiling_payout_minor, platformFeeMinor: internal.platform_fee_minor, cogsMinor: internal.cogs_minor } };
    quoteId = prior.id;
  } else {
    quote = fresh;
    const created = await createQuote(sql, actor, b);
    quoteId = created.quoteId;
  }
  await sql.query(`UPDATE freight.quotes SET status = 'ACCEPTED' WHERE id = $1`, [quoteId]);

  const transit = transitMinutes(quote.distanceKm, cls);
  const deliverBy = b.deliverBy ? new Date(b.deliverBy) : new Date(pickupTo.getTime() + (transit + 180) * 60_000);
  const track = b.settlementTrack ?? 'PA_ESCROW';
  const ewb = ewbRequired(b.cargoValueMinor);
  const groupRef = trucks > 1 ? ref('GRP') : null;
  let consignee: Record<string, unknown> = {};
  const ids: string[] = [];
  const settings = (await sql.maybe<{ settings: Record<string, unknown> }>(`SELECT settings FROM core.orgs WHERE id = $1`, [actor.orgId]))?.settings ?? {};
  const mode = b.tenderMode ?? ((settings.defaultTenderMode as 'FIXED' | 'BID' | undefined) ?? 'FIXED');

  for (let i = 0; i < trucks; i++) {
    const shipmentRef = ref('SHP');
    const ship = await sql.one<{ id: string }>(
      `INSERT INTO freight.shipments (ref, org_id, created_by, status, group_ref, origin, destination, origin_code, dest_code, origin_region, dest_region, origin_lat, origin_lon, dest_lat, dest_lon,
         pickup_from, pickup_to, deliver_by, vehicle_class, body_type, weight_kg, volume_cbm, packages, cargo_type, commodity, hsn_code, cargo_value_minor, hazmat_class, temp_min_c, temp_max_c,
         special_instructions, distance_km, transit_min, settlement_track, contract_id, consignee, ewb_required, insurance_opted, price_minor, tax_minor, total_minor, quote_id, carbon)
       VALUES ($1, $2, $3, 'TENDERING', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, '{}', $35, $36, $37, $38, $39, $40, $41)
       RETURNING id`,
      [
        shipmentRef, actor.orgId, actor.userId, groupRef, JSON.stringify(o), JSON.stringify(d), o.code, d.code, o.region, d.region, o.lat, o.lon, d.lat, d.lon,
        pickupFrom.toISOString(), pickupTo.toISOString(), deliverBy.toISOString(), cls.code, body, b.weightKg, b.volumeCbm ?? null, b.packages ?? null, b.cargoType, b.commodity ?? null, b.hsnCode ?? null,
        b.cargoValueMinor, b.hazmatClass ?? null, b.tempMinC ?? null, b.tempMaxC ?? null, b.specialInstructions ?? null, quote.distanceKm, transit, track, lane?.contract_id ?? null,
        ewb, !!b.insuranceOpted, quote.shipper.priceMinor, quote.shipper.gstMinor, quote.shipper.totalMinor, quoteId, JSON.stringify(quote.carbon),
      ],
    );
    if (b.consignee && i === 0) {
      // Consignee phone is personal data: vault it under the shipment as subject.
      const phoneRef = b.consignee.phone ? await vaultPut(sql, ship.id, 'PHONE', b.consignee.phone) : null;
      consignee = { name: b.consignee.name, email: b.consignee.email ?? null, gstin: b.consignee.gstin ?? null, phoneMasked: phoneRef?.masked ?? null, phoneVaultId: phoneRef?.id ?? null };
    }
    if (Object.keys(consignee).length) await sql.query(`UPDATE freight.shipments SET consignee = $2 WHERE id = $1`, [ship.id, JSON.stringify(consignee)]);
    await openTender(sql, { shipmentId: ship.id, shipperOrgId: actor.orgId, quote, o, d, b: { ...b, bodyType: body }, pickupFrom, pickupTo, deliverBy, track, mode, preferredCarriers: lane?.preferred_carriers ?? [], ewb });
    ids.push(ship.id);
    await emit(sql, { type: 'shipment.created', aggregateType: 'shipment', aggregateId: ship.id, orgIds: [actor.orgId], payload: { shipmentId: ship.id, ref: shipmentRef, lane: `${o.name} → ${d.name}`, vehicleClass: cls.code, pickupFrom: pickupFrom.toISOString() } });
  }
  await audit(sql, actor, { action: 'shipment.created', entityType: 'shipment', entityId: ids[0], data: { trucks, lane: `${o.code}>${d.code}`, vehicleClass: cls.code, priceMinor: quote.shipper.priceMinor } });
  return { ids, groupRef, quote: shipperQuoteView(quote, { quoteId }) };
}

interface TenderSeed {
  shipmentId: string;
  shipperOrgId: string;
  quote: QuoteResult;
  o: ResolvedLocation;
  d: ResolvedLocation;
  b: ShipmentInput & { bodyType: string };
  pickupFrom: Date;
  pickupTo: Date;
  deliverBy: Date;
  track: SettlementTrack;
  mode: 'FIXED' | 'BID';
  preferredCarriers: string[];
  ewb: boolean;
  excludeCarriers?: string[];
}

export async function openTender(sql: Sql, t: TenderSeed) {
  const cls = vehicleClass(t.b.vehicleClass);
  const load = {
    origin: { name: t.o.name, code: t.o.code, lat: t.o.lat, lon: t.o.lon, state: t.o.state, address: t.o.address },
    destination: { name: t.d.name, code: t.d.code, lat: t.d.lat, lon: t.d.lon, state: t.d.state, address: t.d.address },
    vehicleClass: cls.code,
    vehicleLabel: cls.label,
    bodyType: t.b.bodyType,
    weightKg: t.b.weightKg,
    packages: t.b.packages ?? null,
    cargoType: t.b.cargoType,
    commodity: t.b.commodity ?? null,
    hazmat: t.b.hazmatClass ?? null,
    tempRange: t.b.tempMinC !== undefined ? [t.b.tempMinC, t.b.tempMaxC] : null,
    distanceKm: t.quote.distanceKm,
    transitMin: t.quote.transitMin,
    pickupFrom: t.pickupFrom.toISOString(),
    pickupTo: t.pickupTo.toISOString(),
    deliverBy: t.deliverBy.toISOString(),
    ewbRequired: t.ewb,
    specialInstructions: t.b.specialInstructions ?? null,
    cargoValueMinor: t.b.cargoValueMinor,
  };
  const carriers = t.preferredCarriers.filter((c) => !(t.excludeCarriers ?? []).includes(c));
  const contractPhase = carriers.length > 0;
  const phaseEnds = contractPhase ? new Date(Math.min(Date.now() + 30 * 60_000, t.pickupFrom.getTime() - 60 * 60_000)) : t.mode === 'BID' ? new Date(Math.min(Date.now() + 45 * 60_000, t.pickupFrom.getTime() - 2 * 3_600_000)) : null;
  const tender = await sql.one<{ id: string; ref: string }>(
    `INSERT INTO freight.tenders (ref, shipment_id, shipper_org_id, mode, phase, load, origin_code, dest_code, origin_region, dest_region, origin_lat, origin_lon, dest_lat, dest_lon, pickup_from, pickup_to, vehicle_class, settlement_track, phase_ends_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING id, ref`,
    [ref('TND'), t.shipmentId, t.shipperOrgId, t.mode, contractPhase ? 'CONTRACT' : 'SPOT', JSON.stringify(load), t.o.code, t.d.code, t.o.region, t.d.region, t.o.lat, t.o.lon, t.d.lat, t.d.lon, t.pickupFrom.toISOString(), t.pickupTo.toISOString(), cls.code, t.track, phaseEnds?.toISOString() ?? null, t.pickupTo.toISOString()],
  );
  await sql.query(`INSERT INTO freight.tender_offers (tender_id, shipper_org_id, offer_payout_minor, next_escalation_at) VALUES ($1, $2, $3, now() + interval '30 minutes')`, [tender.id, t.shipperOrgId, t.quote.internal.carrierPayoutMinor]);
  await sql.query(`INSERT INTO freight.tender_ceilings (tender_id, ceiling_payout_minor, shipper_price_minor) VALUES ($1, $2, $3)`, [tender.id, t.quote.internal.ceilingPayoutMinor, t.quote.shipper.priceMinor]);
  for (const [i, c] of carriers.entries()) {
    await sql.query(`INSERT INTO freight.tender_invites (tender_id, shipper_org_id, carrier_org_id, rank, window_ends_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [tender.id, t.shipperOrgId, c, i + 1, phaseEnds?.toISOString() ?? null]);
    await notifyOrg(sql, c, { template: 'tender.invited', title: `Contract load ${tender.ref}`, body: `${t.o.name} → ${t.d.name} · ${cls.label} · priority window open`, link: `/fleet/loads?tender=${tender.id}`, severity: 'INFO' }, ['OWNER', 'ADMIN', 'DISPATCHER']);
  }
  if (phaseEnds) await enqueue(sql, 'tender.phase_end', { tenderId: tender.id }, { runAt: phaseEnds, dedupeKey: `phase:${tender.id}` });
  await enqueue(sql, 'tender.expire', { tenderId: tender.id }, { runAt: t.pickupTo, dedupeKey: `expire:${tender.id}` });
  await emit(sql, { type: 'tender.opened', aggregateType: 'tender', aggregateId: tender.id, orgIds: [t.shipperOrgId, ...carriers], payload: { tenderId: tender.id, shipmentId: t.shipmentId, phase: contractPhase ? 'CONTRACT' : 'SPOT', mode: t.mode } });
  return tender;
}

// ---------------------------------------------------------------- carrier tax profile & net payout card
export async function carrierTaxProfile(sql: Sql, carrierOrgId: string): Promise<PayeeTaxProfile & { gstRegime: string; paKyc: boolean }> {
  const org = await sql.one<{ settings: Record<string, unknown>; kyc_status: string }>(`SELECT settings, kyc_status FROM core.orgs WHERE id = $1`, [carrierOrgId]);
  const s = org.settings ?? {};
  return {
    panVerified: !!s.panVerified,
    tdsCategory: (s.tdsCategory as PayeeTaxProfile['tdsCategory']) ?? 'INDIVIDUAL',
    ownedVehicles: Number(s.ownedVehicles ?? 1),
    tdsDeclaration: !!s.tdsDeclaration,
    gstRegime: (s.gstRegime as string) ?? 'GTA_RCM_5',
    paKyc: !!s.paKycVerified,
  };
}

export async function netPayoutCard(sql: Sql, carrierOrgId: string, payoutMinor: number, interstate: boolean) {
  const p = await carrierTaxProfile(sql, carrierOrgId);
  const fy = financialYear();
  const acc = await sql.maybe<{ total_minor: number }>(`SELECT total_minor FROM compliance.tds_accumulators WHERE payer_org_id = $1 AND payee_org_id = $2 AND fy = $3`, [S.platformOrgId, carrierOrgId, fy]);
  const gst = computeGst(payoutMinor, p.gstRegime as never, interstate);
  const tds = computeTds(payoutMinor, p, Number(acc?.total_minor ?? 0));
  return {
    payoutMinor,
    gstMode: gst.mode,
    gstMinor: gst.chargedMinor,
    tdsSection: tds.section,
    tdsRateBps: tds.rateBps,
    tdsMinor: tds.tdsMinor,
    netReceivableMinor: payoutMinor + gst.chargedMinor - tds.tdsMinor,
    settlementNote: p.paKyc ? 'Escrow-backed, paid T+1 after proof of delivery' : 'Complete payment KYC to unlock escrow payouts',
  };
}

// ---------------------------------------------------------------- award (CAS + leases + envelopes)
export interface AwardInput {
  vehicleId: string;
  driverId: string;
  executionMode: 'A' | 'B';
  quoteLockId?: string | null;
  payoutMinor?: number;
  bidId?: string | null;
}

interface TenderRow {
  id: string;
  ref: string;
  shipment_id: string;
  shipper_org_id: string;
  status: string;
  mode: string;
  phase: string;
  version: number;
  load: Record<string, unknown> & { origin: { name: string; lat: number; lon: number; state?: string }; destination: { name: string; lat: number; lon: number; state?: string }; weightKg: number; bodyType: string; vehicleClass: string };
  pickup_from: Date;
  pickup_to: Date;
  vehicle_class: string;
  settlement_track: SettlementTrack;
}

export async function awardTender(sql: Sql, actor: Actor, tenderId: string, a: AwardInput) {
  const carrierOrgId = actor.orgId;
  const pre = await sql.maybe<TenderRow>(`SELECT * FROM freight.tenders WHERE id = $1`, [tenderId]);
  if (!pre) throw notFound('Tender');
  if (pre.shipper_org_id === carrierOrgId) throw forbidden('You cannot award your own load to yourself');
  if (pre.phase === 'CONTRACT') {
    const invited = await sql.maybe(`SELECT 1 FROM freight.tender_invites WHERE tender_id = $1 AND carrier_org_id = $2 AND declined_at IS NULL`, [tenderId, carrierOrgId]);
    if (!invited) throw forbidden('This load is in its contract-carrier priority window');
  }

  // Resource checks (P10: verified, unexpired credentials; P9: driver rested).
  const vehicle = await sql.maybe<{ id: string; org_id: string; status: string; vehicle_class: string; capacity_kg: number; body_type: string; registration_no: string }>(`SELECT * FROM fleet.vehicles WHERE id = $1`, [a.vehicleId]);
  if (!vehicle || vehicle.org_id !== carrierOrgId) throw notFound('Vehicle');
  if (vehicle.status !== 'ACTIVE') throw unprocessable('VEHICLE_UNAVAILABLE', `Vehicle ${vehicle.registration_no} is ${vehicle.status.toLowerCase()}`);
  if (vehicle.capacity_kg < pre.load.weightKg || vehicle.body_type !== pre.load.bodyType) {
    throw unprocessable('VEHICLE_INCOMPATIBLE', `${vehicle.registration_no} (${vehicle.vehicle_class}, ${vehicle.body_type}) cannot carry this ${pre.load.weightKg} kg ${pre.load.bodyType.toLowerCase()} load`);
  }
  const driver = await sql.maybe<{ id: string; org_id: string; status: string; name: string; dl_valid_to: string | null; hazmat_endorsed: boolean }>(`SELECT * FROM fleet.drivers WHERE id = $1`, [a.driverId]);
  if (!driver || driver.org_id !== carrierOrgId) throw notFound('Driver');
  if (driver.status !== 'ACTIVE') throw unprocessable('DRIVER_UNAVAILABLE', `${driver.name} is not active`);
  const expired = await sql.query<{ type: string }>(
    `SELECT DISTINCT type FROM trust.credentials WHERE ((subject_type = 'VEHICLE' AND subject_id = $1) OR (subject_type = 'DRIVER' AND subject_id = $2)) AND status <> 'REVOKED' AND valid_to < $3::date`,
    [a.vehicleId, a.driverId, new Date(pre.pickup_to).toISOString().slice(0, 10)],
  );
  if (expired.length) throw unprocessable('CREDENTIAL_EXPIRED', `Expired documents: ${expired.map((e) => e.type).join(', ')}`, { types: expired.map((e) => e.type) });
  if (pre.load.hazmat && !driver.hazmat_endorsed) throw unprocessable('HAZMAT_ENDORSEMENT_REQUIRED', 'Hazardous cargo needs a driver with a hazmat endorsement');
  await assertDriverRested(sql, a.driverId, new Date(pre.pickup_from));

  // Price the carrier is awarded at: valid quote lock > bid > current offer.
  const offer = await sql.one<{ offer_payout_minor: number }>(`SELECT offer_payout_minor FROM freight.tender_offers WHERE tender_id = $1`, [tenderId]);
  let payout = a.payoutMinor ?? offer.offer_payout_minor;
  if (a.quoteLockId) {
    const lock = await sql.maybe<{ id: string; carrier_org_id: string; locked_payout_minor: number; expires_at: Date; consumed_at: Date | null }>(`SELECT * FROM freight.quote_locks WHERE id = $1 AND tender_id = $2`, [a.quoteLockId, tenderId]);
    if (!lock || lock.carrier_org_id !== carrierOrgId) throw notFound('Quote lock');
    if (lock.consumed_at || new Date(lock.expires_at).getTime() < Date.now()) throw conflict('QUOTE_LOCK_EXPIRED', 'The quote lock has expired; review the current offer and try again');
    payout = lock.locked_payout_minor;
    await sql.query(`UPDATE freight.quote_locks SET consumed_at = now() WHERE id = $1`, [lock.id]);
  }

  // P2 compare-and-swap: exactly one carrier can move the tender out of OPEN.
  const won = await sql.maybe<TenderRow>(
    `UPDATE freight.tenders SET status = 'AWARDED', version = version + 1, awarded_carrier_org_id = $2, awarded_at = now()
      WHERE id = $1 AND status = 'OPEN' AND expires_at > now() RETURNING *`,
    [tenderId, carrierOrgId],
  );
  if (!won) throw conflict('TENDER_NOT_OPEN', 'This load was just taken or is no longer open');

  const ship = await sql.one<{ id: string; ref: string; deliver_by: Date; price_minor: number; transit_min: number; distance_km: number; settlement_track: SettlementTrack; insurance_opted: boolean; cargo_value_minor: number; cargo_type: string; carbon: Record<string, unknown> | null }>(`SELECT * FROM freight.shipments WHERE id = $1`, [won.shipment_id]);
  const plannedDelivery = new Date(ship.deliver_by);
  const win = tripLeaseWindow(new Date(won.pickup_from), plannedDelivery);
  const tripRef = ref('TRP');
  const trip = await sql.one<{ id: string }>(
    `INSERT INTO exec.trips (ref, shipment_id, tender_id, shipper_org_id, carrier_org_id, vehicle_id, driver_id, execution_mode, load, origin_lat, origin_lon, dest_lat, dest_lon, distance_km, planned_pickup_at, planned_delivery_at, eta_at, ewb_status, carbon)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16, $17, $18) RETURNING id`,
    [tripRef, ship.id, tenderId, won.shipper_org_id, carrierOrgId, a.vehicleId, a.driverId, a.executionMode, JSON.stringify({ ...won.load, registrationNo: vehicle.registration_no }), won.load.origin.lat, won.load.origin.lon, won.load.destination.lat, won.load.destination.lon, ship.distance_km, new Date(won.pickup_from).toISOString(), plannedDelivery.toISOString(), won.load.ewbRequired ? 'PENDING' : 'NOT_REQUIRED', JSON.stringify(ship.carbon ?? null)],
  );
  for (const [org, role] of [[won.shipper_org_id, 'SHIPPER'], [carrierOrgId, 'CARRIER'], [S.platformOrgId, 'PLATFORM']] as const) {
    await sql.query(`INSERT INTO exec.trip_participants (trip_id, org_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [trip.id, org, role]);
  }
  // Exclusive capacity (EXCLUDE USING gist). A 23P01 here aborts the whole award.
  for (const [type, id] of [['VEHICLE', a.vehicleId], ['DRIVER', a.driverId]] as const) {
    await sql.query(`INSERT INTO exec.capacity_leases (trip_id, carrier_org_id, resource_type, resource_id, during, status, fencing_token) VALUES ($1, $2, $3, $4, tstzrange($5, $6, '[)'), 'HOLD', 1)`, [trip.id, carrierOrgId, type, id, win.start.toISOString(), win.end.toISOString()]);
  }
  await sql.query(`INSERT INTO compliance.clearances (trip_id, status) VALUES ($1, 'PENDING')`, [trip.id]);

  // Bilateral envelopes (P7) — each party sees only its own leg.
  const interstate = isInterstate(won.load.origin.state, won.load.destination.state);
  const shipperGst = computeGst(ship.price_minor, S.cfg.platformGstRegime, interstate);
  await sql.query(`INSERT INTO freight.envelopes (trip_id, shipment_id, leg, payer_org_id, payee_org_id, amount_minor, gst_regime, gst_minor) VALUES ($1, $2, 'SHIPPER_PLATFORM', $3, $4, $5, $6, $7)`, [trip.id, ship.id, won.shipper_org_id, S.platformOrgId, ship.price_minor, S.cfg.platformGstRegime, shipperGst.chargedMinor]);
  const card = await netPayoutCard(sql, carrierOrgId, payout, interstate);
  const carrierProfile = await carrierTaxProfile(sql, carrierOrgId);
  await sql.query(`INSERT INTO freight.envelopes (trip_id, shipment_id, leg, payer_org_id, payee_org_id, amount_minor, gst_regime, gst_minor, tds_section, tds_minor) VALUES ($1, $2, 'PLATFORM_CARRIER', $3, $4, $5, $6, $7, $8, $9)`, [trip.id, ship.id, S.platformOrgId, carrierOrgId, payout, carrierProfile.gstRegime, card.gstMinor, card.tdsSection, card.tdsMinor]);
  const internal = await sql.maybe<{ cogs_minor: number }>(`SELECT qi.cogs_minor FROM freight.quote_internals qi JOIN freight.shipments s ON s.quote_id = qi.quote_id WHERE s.id = $1`, [ship.id]);
  await sql.query(`INSERT INTO freight.trip_margins (trip_id, shipper_price_minor, carrier_payout_minor, platform_fee_minor, cogs_minor) VALUES ($1, $2, $3, $4, $5)`, [trip.id, ship.price_minor, payout, ship.price_minor - payout, internal?.cogs_minor ?? 600]);

  await sql.query(`UPDATE freight.tenders SET trip_id = $2 WHERE id = $1`, [tenderId, trip.id]);
  await sql.query(`UPDATE freight.shipments SET status = 'ASSIGNED' WHERE id = $1`, [ship.id]);
  await sql.query(`UPDATE freight.bids SET status = CASE WHEN id = $2 THEN 'ACCEPTED' ELSE 'REJECTED' END WHERE tender_id = $1 AND status = 'ACTIVE'`, [tenderId, a.bidId ?? '00000000-0000-0000-0000-000000000000']);

  await tripEvent(sql, trip.id, { kind: 'STATE_CHANGE', toState: 'AWARDED_PENDING_COMPLIANCE', title: `Awarded to carrier · ${vehicle.registration_no} · ${driver.name} · Mode ${a.executionMode}`, actorType: 'USER', actor, detail: { executionMode: a.executionMode } });
  await emit(sql, { type: 'tender.awarded', aggregateType: 'tender', aggregateId: tenderId, orgIds: [won.shipper_org_id, carrierOrgId], payload: { tenderId, tripId: trip.id, shipmentId: ship.id, carrierOrgId, payoutMinor: payout, executionMode: a.executionMode } });
  await emit(sql, { type: 'trip.state_changed', aggregateType: 'trip', aggregateId: trip.id, orgIds: [won.shipper_org_id, carrierOrgId], payload: { tripId: trip.id, ref: tripRef, from: null, to: 'AWARDED_PENDING_COMPLIANCE', shipmentId: ship.id } });
  await notify(sql, { orgId: won.shipper_org_id, template: 'shipment.assigned', title: `${ship.ref}: carrier assigned`, body: `${vehicle.registration_no} will pick up ${won.load.origin.name} → ${won.load.destination.name}${a.executionMode === 'B' ? ' (proxy dispatch — driver without app)' : ''}`, link: `/trips/${trip.id}`, severity: 'SUCCESS' });
  await enqueue(sql, 'compliance.clear', { tripId: trip.id }, { dedupeKey: `clear:${trip.id}` });
  if (ship.settlement_track === 'PA_ESCROW') await enqueue(sql, 'payment.collect', { tripId: trip.id }, { dedupeKey: `collect:${trip.id}` });
  await audit(sql, actor, { action: 'tender.awarded', entityType: 'tender', entityId: tenderId, orgId: carrierOrgId, data: { tripId: trip.id, vehicle: vehicle.registration_no, mode: a.executionMode } });
  return { tripId: trip.id, tripRef, fencingToken: 1, executionMode: a.executionMode, payout: card };
}

export async function lockQuote(sql: Sql, actor: Actor, tenderId: string) {
  const t = await sql.maybe<{ status: string; version: number; shipper_org_id: string }>(`SELECT status, version, shipper_org_id FROM freight.tenders WHERE id = $1`, [tenderId]);
  if (!t) throw notFound('Tender');
  if (t.status !== 'OPEN') throw conflict('TENDER_NOT_OPEN', 'This load is no longer open');
  const offer = await sql.one<{ offer_payout_minor: number }>(`SELECT offer_payout_minor FROM freight.tender_offers WHERE tender_id = $1`, [tenderId]);
  const ttl = S.cfg.quoteLockTtlSec;
  const lock = await sql.one<{ id: string; expires_at: Date }>(
    `INSERT INTO freight.quote_locks (tender_id, carrier_org_id, locked_payout_minor, tender_version, expires_at, created_by) VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6) RETURNING id, expires_at`,
    [tenderId, actor.orgId, offer.offer_payout_minor, t.version, ttl, actor.userId],
  );
  return { quoteLockId: lock.id, lockedPayoutMinor: offer.offer_payout_minor, expiresAt: lock.expires_at, ttlSeconds: ttl };
}

export async function placeBid(sql: Sql, actor: Actor, tenderId: string, b: { amountMinor: number; vehicleId: string; driverId: string; note?: string }) {
  const t = await sql.maybe<{ status: string; mode: string; shipper_org_id: string }>(`SELECT status, mode, shipper_org_id FROM freight.tenders WHERE id = $1`, [tenderId]);
  if (!t) throw notFound('Tender');
  if (t.status !== 'OPEN' || t.mode !== 'BID') throw conflict('BIDDING_CLOSED', 'This load is not accepting bids');
  if (t.shipper_org_id === actor.orgId) throw forbidden('You cannot bid on your own load');
  const ceiling = await sql.one<{ ceiling_payout_minor: number }>(`SELECT ceiling_payout_minor FROM freight.tender_ceilings WHERE tender_id = $1`, [tenderId]);
  // P12: never accept a bid that would make the load loss-making. The ceiling itself is not disclosed.
  if (b.amountMinor > ceiling.ceiling_payout_minor) throw unprocessable('BID_ABOVE_MAXIMUM', 'This bid is above the maximum payout for the load');
  const v = await sql.maybe(`SELECT 1 FROM fleet.vehicles WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE'`, [b.vehicleId, actor.orgId]);
  const d = await sql.maybe(`SELECT 1 FROM fleet.drivers WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE'`, [b.driverId, actor.orgId]);
  if (!v || !d) throw badRequest('RESOURCE_INVALID', 'Choose an active vehicle and driver from your fleet');
  await sql.query(`UPDATE freight.bids SET status = 'WITHDRAWN' WHERE tender_id = $1 AND carrier_org_id = $2 AND status = 'ACTIVE'`, [tenderId, actor.orgId]);
  const row = await sql.one<{ id: string }>(`INSERT INTO freight.bids (tender_id, carrier_org_id, amount_minor, vehicle_id, driver_id, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [tenderId, actor.orgId, b.amountMinor, b.vehicleId, b.driverId, b.note ?? null, actor.userId]);
  return { bidId: row.id };
}

// ---------------------------------------------------------------- cancellations, re-tender, rescue
export async function cancelShipment(sql: Sql, actor: Actor, shipmentId: string, reason: string) {
  const s = await sql.maybe<{ id: string; ref: string; org_id: string; status: string; price_minor: number; pickup_from: Date }>(`SELECT * FROM freight.shipments WHERE id = $1 FOR UPDATE`, [shipmentId]);
  if (!s || (s.org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Shipment');
  if (['CANCELLED', 'COMPLETED', 'DELIVERED', 'EXPIRED'].includes(s.status)) throw conflict('NOT_CANCELLABLE', `Shipment is already ${s.status.toLowerCase()}`);
  const trip = await sql.maybe<{ id: string; state: TripState; carrier_org_id: string }>(`SELECT id, state, carrier_org_id FROM exec.trips WHERE shipment_id = $1 AND state NOT IN ('CANCELLED','CANCELLED_ABORTED') ORDER BY created_at DESC LIMIT 1`, [shipmentId]);
  let feeMinor = 0;
  if (trip) {
    if (!['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(trip.state)) throw conflict('NOT_CANCELLABLE', 'Cargo is already moving; raise an abort with operations instead');
    // Truck-ordered-not-used compensation when cancelling late or after dispatch (transparent, not silent — P6).
    const late = new Date(s.pickup_from).getTime() - Date.now() < 4 * 3_600_000 || ['EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(trip.state);
    if (late) feeMinor = Math.max(100_000, Math.round(s.price_minor * 0.1));
    await transitionTrip(sql, trip.id, 'CANCELLED', { actorType: 'USER', actor, reason });
    if (feeMinor) {
      const env = await sql.query<{ id: string; leg: string; payer_org_id: string; payee_org_id: string }>(`SELECT id, leg, payer_org_id, payee_org_id FROM freight.envelopes WHERE trip_id = $1`, [trip.id]);
      for (const e of env) {
        await sql.query(`INSERT INTO freight.envelope_amendments (envelope_id, trip_id, payer_org_id, payee_org_id, kind, amount_minor, reason, status, proposed_by_org_id, decided_at) VALUES ($1, $2, $3, $4, 'OTHER', $5, $6, 'APPROVED', $7, now())`, [
          e.id, trip.id, e.payer_org_id, e.payee_org_id, e.leg === 'SHIPPER_PLATFORM' ? feeMinor : Math.round(feeMinor * 0.8), `Late cancellation (truck ordered, not used): ${reason}`, actor.orgId,
        ]);
      }
    }
  }
  await sql.query(`UPDATE freight.tenders SET status = 'CANCELLED' WHERE shipment_id = $1 AND status = 'OPEN'`, [shipmentId]);
  await sql.query(`UPDATE freight.shipments SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = $2 WHERE id = $1`, [shipmentId, reason]);
  await emit(sql, { type: 'shipment.cancelled', aggregateType: 'shipment', aggregateId: shipmentId, orgIds: [s.org_id, trip?.carrier_org_id ?? ''].filter(Boolean), payload: { shipmentId, reason, cancellationFeeMinor: feeMinor } });
  if (trip) await notifyOrg(sql, trip.carrier_org_id, { template: 'shipment.cancelled', title: `${s.ref} cancelled by shipper`, body: feeMinor ? `Compensation of ₹${Math.round((feeMinor * 0.8) / 100)} will be settled to you.` : reason, severity: 'WARNING', link: `/trips/${trip.id}` });
  await audit(sql, actor, { action: 'shipment.cancelled', entityType: 'shipment', entityId: shipmentId, data: { reason, feeMinor } });
  return { cancelled: true, cancellationFeeMinor: feeMinor };
}

// Carrier backs out before pickup: release capacity, re-open the load without that carrier, record it on TrustGraph.
export async function carrierWithdraw(sql: Sql, actor: Actor, tripId: string, reason: string) {
  const t = await lockTrip(sql, tripId);
  if (t.carrier_org_id !== actor.orgId) throw notFound('Trip');
  if (!['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED'].includes(t.state)) throw conflict('NOT_WITHDRAWABLE', 'Withdrawal is only possible before the truck heads to pickup');
  await transitionTrip(sql, tripId, 'CANCELLED', { actorType: 'USER', actor, reason: `Carrier withdrew: ${reason}` });
  await retender(sql, t.shipment_id, [actor.orgId]);
  await sql.query(`INSERT INTO trust.trust_events (org_id, subject_type, subject_id, kind, delta, reason, ref_type, ref_id) VALUES ($1, 'ORG', $1, 'CARRIER_WITHDRAWAL', -4, $2, 'trip', $3)`, [actor.orgId, `Withdrew from awarded load ${t.ref}: ${reason}`, tripId]);
  return { withdrawn: true };
}

export async function retender(sql: Sql, shipmentId: string, excludeCarriers: string[]) {
  const s = await sql.one<Record<string, unknown> & { id: string; org_id: string; origin: ResolvedLocation; destination: ResolvedLocation; pickup_from: Date; pickup_to: Date; deliver_by: Date; vehicle_class: string; body_type: string; weight_kg: number; cargo_type: string; cargo_value_minor: number; settlement_track: SettlementTrack; quote_id: string; distance_km: number; transit_min: number; price_minor: number; ewb_required: boolean }>(`SELECT * FROM freight.shipments WHERE id = $1`, [shipmentId]);
  const internal = await sql.one<{ carrier_payout_minor: number; ceiling_payout_minor: number; platform_fee_minor: number; cogs_minor: number }>(`SELECT * FROM freight.quote_internals WHERE quote_id = $1`, [s.quote_id]);
  const pickupFrom = new Date(Math.max(new Date(s.pickup_from).getTime(), Date.now() + 30 * 60_000));
  const pickupTo = new Date(Math.max(new Date(s.pickup_to).getTime(), pickupFrom.getTime() + 2 * 3_600_000));
  const quote = { distanceKm: s.distance_km, transitMin: s.transit_min, shipper: { priceMinor: s.price_minor }, internal: { carrierPayoutMinor: internal.carrier_payout_minor, ceilingPayoutMinor: internal.ceiling_payout_minor } } as unknown as QuoteResult;
  await sql.query(`UPDATE freight.shipments SET status = 'TENDERING', pickup_from = $2, pickup_to = $3 WHERE id = $1`, [shipmentId, pickupFrom.toISOString(), pickupTo.toISOString()]);
  return openTender(sql, {
    shipmentId, shipperOrgId: s.org_id, quote, o: s.origin, d: s.destination,
    b: { vehicleClass: s.vehicle_class, bodyType: s.body_type, weightKg: s.weight_kg, cargoType: s.cargo_type, cargoValueMinor: s.cargo_value_minor, commodity: s.commodity as string | undefined, packages: s.packages as number | undefined, origin: {}, destination: {}, pickupFrom: '', pickupTo: '' },
    pickupFrom, pickupTo, deliverBy: new Date(s.deliver_by), track: s.settlement_track, mode: 'FIXED', preferredCarriers: [], ewb: s.ewb_required, excludeCarriers,
  });
}

// F08 Phase-1 breakdown rescue: close the stranded trip and open a linked replacement order from the last position.
export async function abortAndRescue(sql: Sql, actor: Actor, tripId: string, reason: string) {
  const t = await lockTrip(sql, tripId);
  if (t.state !== 'IN_TRANSIT') throw conflict('INVALID_TRANSITION', 'Only in-transit trips can be aborted for rescue');
  await transitionTrip(sql, tripId, 'CANCELLED_ABORTED', { actorType: actor.isPlatform ? 'OPS' : 'USER', actor, reason });
  const s = await sql.one<Record<string, unknown> & { id: string; org_id: string; ref: string; destination: ResolvedLocation; price_minor: number; quote_id: string; vehicle_class: string; body_type: string; weight_kg: number; cargo_type: string; cargo_value_minor: number; settlement_track: SettlementTrack; deliver_by: Date; ewb_required: boolean }>(`SELECT * FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
  const from = { lat: t.last_lat ?? t.origin_lat, lon: t.last_lon ?? t.origin_lon };
  const o = resolveLocation({ name: `Rescue point near ${t.load.origin.name} → ${t.load.destination.name} (${from.lat.toFixed(3)}, ${from.lon.toFixed(3)})`, lat: from.lat, lon: from.lon });
  const remainingKm = roadKm(from, { lat: t.dest_lat, lon: t.dest_lon });
  const share = Math.min(1, remainingKm / Math.max(1, t.distance_km));
  const rescuePrice = Math.round(s.price_minor * share);
  const internal = await sql.one<{ carrier_payout_minor: number; ceiling_payout_minor: number }>(`SELECT carrier_payout_minor, ceiling_payout_minor FROM freight.quote_internals WHERE quote_id = $1`, [s.quote_id]);
  const cls = vehicleClass(s.vehicle_class);
  const transit = transitMinutes(remainingKm, cls);
  const pickupFrom = new Date(Date.now() + 15 * 60_000);
  const pickupTo = new Date(Date.now() + 4 * 3_600_000);
  const rescue = await sql.one<{ id: string; ref: string }>(
    `INSERT INTO freight.shipments (ref, org_id, created_by, status, kind, parent_shipment_id, origin, destination, origin_code, dest_code, origin_region, dest_region, origin_lat, origin_lon, dest_lat, dest_lon,
       pickup_from, pickup_to, deliver_by, vehicle_class, body_type, weight_kg, packages, cargo_type, commodity, cargo_value_minor, distance_km, transit_min, settlement_track, consignee, ewb_required, price_minor, tax_minor, total_minor, quote_id)
     SELECT $1, org_id, $2, 'TENDERING', 'RESCUE', id, $3, destination, $4, dest_code, $5, dest_region, $6, $7, dest_lat, dest_lon, $8, $9, $10, vehicle_class, body_type, weight_kg, packages, cargo_type, commodity, cargo_value_minor, $11, $12, settlement_track, consignee, ewb_required, $13, 0, $13, quote_id
       FROM freight.shipments WHERE id = $14 RETURNING id, ref`,
    [ref('SHP'), actor.userId, JSON.stringify(o), o.code, o.region, o.lat, o.lon, pickupFrom.toISOString(), pickupTo.toISOString(), new Date(pickupTo.getTime() + (transit + 120) * 60_000).toISOString(), remainingKm, transit, rescuePrice, s.id],
  );
  // Rescue legs are urgent: open straight to spot at a premium, still capped by the original ceiling share (P12).
  const payout = Math.min(Math.round(internal.ceiling_payout_minor * share), Math.round(internal.carrier_payout_minor * share * 1.15));
  const quote = { distanceKm: remainingKm, transitMin: transit, shipper: { priceMinor: rescuePrice }, internal: { carrierPayoutMinor: payout, ceilingPayoutMinor: Math.round(internal.ceiling_payout_minor * share) } } as unknown as QuoteResult;
  await openTender(sql, {
    shipmentId: rescue.id, shipperOrgId: s.org_id, quote, o, d: s.destination,
    b: { vehicleClass: s.vehicle_class, bodyType: s.body_type, weightKg: s.weight_kg, cargoType: s.cargo_type, cargoValueMinor: s.cargo_value_minor, origin: {}, destination: {}, pickupFrom: '', pickupTo: '', specialInstructions: `RESCUE for ${t.ref}: transship cargo from the stranded vehicle` },
    pickupFrom, pickupTo, deliverBy: new Date(pickupTo.getTime() + (transit + 120) * 60_000), track: s.settlement_track, mode: 'FIXED', preferredCarriers: [], ewb: s.ewb_required, excludeCarriers: [t.carrier_org_id],
  });
  // Shipper is not charged twice: move the remaining share of the original freight onto the rescue leg.
  const env = await sql.maybe<{ id: string; payer_org_id: string; payee_org_id: string }>(`SELECT id, payer_org_id, payee_org_id FROM freight.envelopes WHERE trip_id = $1 AND leg = 'SHIPPER_PLATFORM'`, [tripId]);
  if (env) {
    await sql.query(`INSERT INTO freight.envelope_amendments (envelope_id, trip_id, payer_org_id, payee_org_id, kind, amount_minor, reason, status, proposed_by_org_id, decided_at) VALUES ($1, $2, $3, $4, 'OTHER', $5, $6, 'APPROVED', $7, now())`, [env.id, tripId, env.payer_org_id, env.payee_org_id, -rescuePrice, `Remaining ${Math.round(share * 100)}% transferred to rescue shipment ${rescue.ref}`, actor.orgId]);
  }
  await tripEvent(sql, tripId, { kind: 'NOTE', title: `Rescue order ${rescue.ref} opened for the remaining ${remainingKm} km`, actorType: 'SYSTEM', detail: { rescueShipmentId: rescue.id } });
  await sql.query(`UPDATE exec.exceptions SET status = 'RESOLVED', resolved_at = now(), resolution = 'Trip aborted; rescue order opened' WHERE trip_id = $1 AND status <> 'RESOLVED'`, [tripId]);
  await sql.query(`UPDATE exec.trips SET open_exceptions = 0 WHERE id = $1`, [tripId]);
  await notify(sql, { orgId: s.org_id, template: 'trip.rescue', title: `${t.ref}: breakdown rescue in progress`, body: `A replacement truck is being sourced from the breakdown point (${remainingKm} km remaining). You will not be charged twice.`, link: `/shipments/${rescue.id}`, severity: 'WARNING' });
  return { rescueShipmentId: rescue.id, rescueRef: rescue.ref, remainingKm };
}

// F12: mid-trip driver/vehicle handoff rotates the fencing token so the old device can no longer drive the trip.
export async function handoff(sql: Sql, actor: Actor, tripId: string, b: { newDriverId: string; newVehicleId?: string; reason: string }) {
  const t = await lockTrip(sql, tripId);
  if (t.carrier_org_id !== actor.orgId && !actor.isPlatform) throw notFound('Trip');
  if (!ACTIVE_TRIP_STATES.includes(t.state)) throw conflict('INVALID_STATE', 'Only active trips can be handed off');
  const driver = await sql.maybe<{ id: string; name: string; status: string; dl_valid_to: string | null }>(`SELECT id, name, status, dl_valid_to FROM fleet.drivers WHERE id = $1 AND org_id = $2`, [b.newDriverId, t.carrier_org_id]);
  if (!driver || driver.status !== 'ACTIVE') throw badRequest('DRIVER_INVALID', 'Choose an active driver from the same fleet');
  if (driver.dl_valid_to && driver.dl_valid_to < new Date().toISOString().slice(0, 10)) throw unprocessable('CREDENTIAL_EXPIRED', `${driver.name}'s driving licence has expired`);
  const token = t.fencing_token + 1;
  const lease = await sql.one<{ during: string }>(`SELECT during::text FROM exec.capacity_leases WHERE trip_id = $1 AND resource_type = 'DRIVER' AND status IN ('HOLD','COMMITTED') LIMIT 1`, [tripId]).catch(() => null);
  await sql.query(`UPDATE exec.capacity_leases SET status = 'RELEASED', released_at = now() WHERE trip_id = $1 AND resource_type = 'DRIVER' AND status IN ('HOLD','COMMITTED')`, [tripId]);
  await sql.query(`INSERT INTO exec.capacity_leases (trip_id, carrier_org_id, resource_type, resource_id, during, status, fencing_token) VALUES ($1, $2, 'DRIVER', $3, tstzrange(now(), $4, '[)'), 'COMMITTED', $5)`, [tripId, t.carrier_org_id, b.newDriverId, new Date(new Date(t.planned_delivery_at).getTime() + 6 * 3_600_000).toISOString(), token]);
  if (b.newVehicleId && b.newVehicleId !== t.vehicle_id) {
    await sql.query(`UPDATE exec.capacity_leases SET status = 'RELEASED', released_at = now() WHERE trip_id = $1 AND resource_type = 'VEHICLE' AND status IN ('HOLD','COMMITTED')`, [tripId]);
    await sql.query(`INSERT INTO exec.capacity_leases (trip_id, carrier_org_id, resource_type, resource_id, during, status, fencing_token) VALUES ($1, $2, 'VEHICLE', $3, tstzrange(now(), $4, '[)'), 'COMMITTED', $5)`, [tripId, t.carrier_org_id, b.newVehicleId, new Date(new Date(t.planned_delivery_at).getTime() + 6 * 3_600_000).toISOString(), token]);
  }
  await sql.query(`UPDATE exec.capacity_leases SET fencing_token = $2 WHERE trip_id = $1 AND status IN ('HOLD','COMMITTED')`, [tripId, token]);
  await sql.query(`UPDATE exec.trips SET driver_id = $2, vehicle_id = coalesce($3, vehicle_id), fencing_token = $4, device_session_seq = device_session_seq + 1 WHERE id = $1`, [tripId, b.newDriverId, b.newVehicleId ?? null, token]);
  await sql.query(`INSERT INTO exec.handoffs (trip_id, from_driver_id, to_driver_id, from_vehicle_id, to_vehicle_id, reason, fencing_token_before, fencing_token_after, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [tripId, t.driver_id, b.newDriverId, t.vehicle_id, b.newVehicleId ?? t.vehicle_id, b.reason, t.fencing_token, token, actor.userId]);
  await tripEvent(sql, tripId, { kind: 'HANDOFF', title: `Handed off to ${driver.name} (fencing token ${t.fencing_token} → ${token})`, actorType: 'USER', actor, detail: { reason: b.reason, previousLease: lease?.during ?? null } });
  await emit(sql, { type: 'trip.handoff', aggregateType: 'trip', aggregateId: tripId, orgIds: await participants(sql, tripId), payload: { tripId, fencingToken: token } });
  return { fencingToken: token, deviceSessionSeq: t.device_session_seq + 1 };
}

// ---------------------------------------------------------------- jobs
registerJob('tender.phase_end', async (p) => {
  const tenderId = String(p.tenderId);
  // Contract window over -> open to the spot market (bid tenders get a further 30-minute spot bidding round).
  const next = await S.db.system(async (sql) => {
    const t = await sql.maybe<{ id: string; status: string; mode: string; phase: string }>(`SELECT id, status, mode, phase FROM freight.tenders WHERE id = $1 FOR UPDATE`, [tenderId]);
    if (!t || t.status !== 'OPEN') return 'NONE';
    if (t.phase === 'CONTRACT') {
      await sql.query(`UPDATE freight.tenders SET phase = 'SPOT', version = version + 1, phase_ends_at = CASE WHEN mode = 'BID' THEN now() + interval '30 minutes' END WHERE id = $1`, [tenderId]);
      if (t.mode === 'BID') await enqueue(sql, 'tender.phase_end', { tenderId }, { runAt: new Date(Date.now() + 30 * 60_000), dedupeKey: `phase2:${tenderId}` });
      return 'OPENED_TO_SPOT';
    }
    return t.mode === 'BID' ? 'CLOSE_BIDDING' : 'NONE';
  });
  if (next === 'CLOSE_BIDDING') await closeBidding(tenderId);
});

// Reverse auction close: lowest bid adjusted for carrier trust wins; conflicts fall through to the next bid.
export async function closeBidding(tenderId: string) {
  const bids = await S.db.query<{ id: string; carrier_org_id: string; amount_minor: number; vehicle_id: string; driver_id: string; trust_score: number }>(
    `SELECT b.id, b.carrier_org_id, b.amount_minor, b.vehicle_id, b.driver_id, o.trust_score FROM freight.bids b JOIN core.orgs o ON o.id = b.carrier_org_id WHERE b.tender_id = $1 AND b.status = 'ACTIVE'`,
    [tenderId],
  );
  const ranked = bids.map((b) => ({ ...b, score: b.amount_minor * (1 - (b.trust_score - 60) * 0.005) })).sort((a, b) => a.score - b.score);
  for (const b of ranked) {
    try {
      await S.db.system(async (sql) => {
        const org = await sql.one<{ id: string; name: string; type: string }>(`SELECT id, name, type FROM core.orgs WHERE id = $1`, [b.carrier_org_id]);
        const actor = { kind: 'system', userId: null, name: 'Auction', orgId: org.id, orgType: org.type, orgName: org.name, role: 'ADMIN', membershipId: null, driverId: null, permissions: new Set(), isPlatform: false, sessionId: null, apiKeyId: null, scopes: null, locale: 'en', ip: null } as unknown as Actor;
        await awardTender(sql, actor, tenderId, { vehicleId: b.vehicle_id, driverId: b.driver_id, executionMode: 'A', payoutMinor: b.amount_minor, bidId: b.id });
      });
      return;
    } catch (e) {
      if (!(e instanceof AppError) && (e as { code?: string }).code !== '23P01') throw e;
    }
  }
  // No usable bid: fall back to instant-book at the standard offer.
  await S.db.system((sql) => sql.query(`UPDATE freight.tenders SET mode = 'FIXED', version = version + 1 WHERE id = $1 AND status = 'OPEN'`, [tenderId]));
}

registerJob('tender.expire', async (p) => {
  await S.db.system(async (sql) => {
    const t = await sql.maybe<{ id: string; ref: string; shipment_id: string; shipper_org_id: string }>(`UPDATE freight.tenders SET status = 'EXPIRED' WHERE id = $1 AND status = 'OPEN' RETURNING id, ref, shipment_id, shipper_org_id`, [p.tenderId]);
    if (!t) return;
    await sql.query(`UPDATE freight.shipments SET status = 'EXPIRED' WHERE id = $1 AND status = 'TENDERING'`, [t.shipment_id]);
    await emit(sql, { type: 'tender.expired', aggregateType: 'tender', aggregateId: t.id, orgIds: [t.shipper_org_id], payload: { tenderId: t.id, shipmentId: t.shipment_id } });
    await notifyOrg(sql, t.shipper_org_id, { template: 'tender.expired', title: `${t.ref}: no carrier confirmed in time`, body: 'Extend the pickup window or re-post the load. You have not been charged.', link: `/shipments/${t.shipment_id}`, severity: 'WARNING' });
  });
});

// Perishable-inventory pricing: unfilled spot offers climb toward the ceiling as pickup nears — never past it (P12).
export async function escalateOffers(): Promise<number> {
  return S.db.system(async (sql) => {
    const rows = await sql.query<{ tender_id: string }>(
      `UPDATE freight.tender_offers o SET offer_payout_minor = least(c.ceiling_payout_minor, (o.offer_payout_minor * 1.03)::bigint), escalations = escalations + 1,
              next_escalation_at = now() + interval '30 minutes', updated_at = now()
         FROM freight.tenders t, freight.tender_ceilings c
        WHERE o.tender_id = t.id AND c.tender_id = t.id AND t.status = 'OPEN' AND t.mode = 'FIXED' AND o.next_escalation_at <= now()
          AND t.pickup_from < now() + interval '48 hours' AND o.offer_payout_minor < c.ceiling_payout_minor
        RETURNING o.tender_id`,
    );
    for (const r of rows) await emit(sql, { type: 'tender.escalated', aggregateType: 'tender', aggregateId: r.tender_id, orgIds: [], payload: { tenderId: r.tender_id } });
    return rows.length;
  });
}

export { raiseException };
