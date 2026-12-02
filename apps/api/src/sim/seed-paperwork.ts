// Demo data for paperwork, FASTag & tolls, e-challans, EXIM port jobs and the regulatory register.
// Idempotent: each block checks whether it already ran, so it also upgrades databases seeded before 008.

import { estimateTolls, iso6346CheckDigit, vehicleClass } from '@fleetmatch/shared';
import { buildActor, type Actor } from '../platform/actor.ts';
import { S } from '../platform/services.ts';
import { recordTollDebit } from '../modules/tolls.ts';
import { addContainer, addEvent, createJob, recordVgm, syncJob, upsertDocument } from '../modules/exim.ts';
import { syncChallans } from '../modules/paperwork.ts';
import { sha256Hex } from '../lib/crypto.ts';

type Row = Record<string, any>;
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const containerNo = (owner: string, serial: number) => {
  const first = `${owner}${String(serial).padStart(6, '0')}`;
  return `${first}${iso6346CheckDigit(first)}`;
};

async function actorFor(slugOrName: string, role: 'OWNER' | 'ADMIN' = 'OWNER'): Promise<Actor | null> {
  const o = (await S.db.query<Row>(`SELECT id, type, name FROM core.orgs WHERE name = $1`, [slugOrName]))[0];
  if (!o) return null;
  const m = (await S.db.query<Row>(`SELECT user_id FROM core.memberships WHERE org_id = $1 ORDER BY created_at LIMIT 1`, [o.id]))[0];
  return buildActor({ kind: 'user', userId: m?.user_id ?? null, name: 'Seeder', orgId: o.id, orgType: o.type, orgName: o.name, role, membershipId: null, driverId: null, sessionId: null, apiKeyId: null, scopes: null, locale: 'en', ip: '127.0.0.1' });
}

const REGULATORY = [
  { code: 'EWB-SHIP-TO-GSTIN', title: 'Ship-To GSTIN mandatory on Bill-To / Ship-To e-way bills', authority: 'GSTN (e-way bill system)', areas: ['EWAY_BILL'], status: 'ANNOUNCED', effective: '2026-06-15', summary: 'Reported change to the e-way bill system making the Ship-To GSTIN field mandatory for Bill-To/Ship-To transactions, together with a voluntary e-way bill closure facility.', impact: 'Shippers using bill-to/ship-to must capture the ship-to GSTIN before Part A; missing values block generation.', action: 'FleetMatch flags Ship-To GSTIN on every e-way bill payload and validates it at booking.', url: 'https://cleartax.in/s/e-way-bill-changes-june-2026' },
  { code: 'EINV-EWB-AUG2026', title: 'Proposed August 2026 e-invoice and e-way bill changes put on hold', authority: 'GSTN advisory', areas: ['EWAY_BILL', 'E_INVOICE'], status: 'ON_HOLD', effective: '2026-08-01', summary: 'Changes to the e-invoice and e-way bill systems that were scheduled for 1 August 2026 were put on hold by a GSTN advisory dated 29 July 2026.', impact: 'No change to current filing. Watch for a new effective date.', action: 'No product change until GSTN publishes a new date.', url: 'https://europe.thomsonreuters.com/compliance/regulatory-updates/india' },
  { code: 'EWB-VALIDITY', title: 'E-way bill validity: 1 day per 200 km (20 km for over-dimensional cargo)', authority: 'CGST Rules, rule 138(10)', areas: ['EWAY_BILL', 'ODC'], status: 'IN_FORCE', effective: null, summary: 'Validity runs from Part B generation: one day for every 200 km or part of it; for over-dimensional cargo one day for every 20 km.', impact: 'Long and ODC moves need extension before expiry; expired bills attract penalty and detention.', action: 'Checklist shows validity per load; ODC loads use the 20 km/day rule.', url: null },
  { code: 'ITA-2025-TDS', title: 'Income-tax Act 2025 in force — transporter TDS under section 393', authority: 'CBDT', areas: ['TDS'], status: 'IN_FORCE', effective: '2026-04-01', summary: 'The new Income-tax Act replaces the 1961 Act from 1 April 2026. Contractor TDS (earlier section 194C) and the small-transporter exemption (earlier 194C(6)) now sit in section 393.', impact: 'TDS certificates and declarations must cite the new section.', action: 'FleetMatch invoices and the transporter declaration cite section 393.', url: null },
  { code: 'GNSS-MLFF-TOLLING', title: 'Satellite (GNSS) and multi-lane free-flow tolling', authority: 'MoRTH / NHAI / IHMCL', areas: ['TOLLS', 'FASTAG'], status: 'ANNOUNCED', effective: null, summary: 'NH fee rules allow GNSS-based distance tolling; MLFF pilots are running and the government has stated a nationwide target of end-2026, with commercial vehicles expected first.', impact: 'Toll cost moves from per-plaza to per-km for equipped vehicles; on-board units may be required.', action: 'Toll engine is category- and distance-aware so per-km charging can be switched on as data.', url: 'https://telanganatoday.com/satellite-based-tolling-to-go-live-by-2026-end-says-gadkari' },
  { code: 'FASTAG-MANDATORY', title: 'FASTag mandatory at national highway plazas', authority: 'MoRTH / NHAI', areas: ['TOLLS', 'FASTAG'], status: 'IN_FORCE', effective: '2021-02-15', summary: 'Vehicles without a valid, functional FASTag pay a higher fee at national highway fee plazas.', impact: 'Blacklisted or low-balance tags cost the fleet extra on every plaza.', action: 'Tag status sync, low-balance alerts, auto top-up and blacklist alerts before dispatch.', url: null },
  { code: 'VGM-SOLAS', title: 'Verified gross mass required before container loading', authority: 'DG Shipping (MS Notice 15 of 2016)', areas: ['EXIM', 'VGM'], status: 'IN_FORCE', effective: '2016-07-01', summary: 'Under SOLAS VI/2 the shipper must declare the verified gross mass of each packed container (method 1 or 2) before the terminal accepts it for loading.', impact: 'Containers without a VGM are not loaded and roll to the next vessel.', action: 'VGM capture with method-1/2 validation, maximum-gross check, cut-off alerts and the declaration PDF.', url: 'https://betadgs.dgshipping.gov.in/download/1758280298_68cd3a6a5828f_1754195389-688ee5bd40f8d-201611301145058097233ms-notice-15of2016-29112016.pdf' },
  { code: 'EWB-FOIS-RR', title: 'Railway receipt numbers in e-way bills after EWB–FOIS integration', authority: 'GSTN advisory', areas: ['EWAY_BILL', 'RAIL'], status: 'IN_FORCE', effective: null, summary: 'After integration with FOIS, the RR number in an e-way bill must follow the format F + from-station code + RR number (eT-RR).', impact: 'Rail legs of multimodal moves must quote the RR in the new format.', action: 'Rail milestones capture the FNR / eT-RR reference.', url: 'https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760529969_310.Advisory%20for%20Entry%20of%20RR%20No.eT-RRs%20in%20EWB%20system%20Post%20EWB-FOIS%20Integration.pdf' },
  { code: 'AIS-140-VLT', title: 'AIS-140 vehicle location tracking for national-permit goods vehicles', authority: 'MoRTH (CMVR rule 125H)', areas: ['VEHICLE', 'TRACKING'], status: 'IN_FORCE', effective: null, summary: 'Public service and national-permit goods vehicles must carry an AIS-140 certified tracking device with an emergency button, linked to the state backend.', impact: 'Fitness and permit services may be refused without an active device.', action: 'Renewals planner tracks the VLT certificate; checklist requires it for interstate loads.', url: null },
] as const;

export async function seedPaperwork(): Promise<{ seeded: boolean }> {
  const done = await S.db.query(`SELECT 1 FROM exim.jobs LIMIT 1`);
  if (done.length) return { seeded: false };
  const t0 = Date.now();

  // ---------------------------------------------------------------- regulatory register
  await S.db.system(async (sql) => {
    for (const r of REGULATORY) {
      await sql.query(
        `INSERT INTO compliance.regulatory_updates (code, title, authority, areas, status, effective_from, summary, impact, platform_action, source_url, verified_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, current_date) ON CONFLICT (code) DO NOTHING`,
        [r.code, r.title, r.authority, r.areas, r.status, r.effective, r.summary, r.impact, r.action, r.url],
      );
    }
  });

  // ---------------------------------------------------------------- FASTag accounts, extra vehicle papers, toll history
  const issuers = ['ICICI Bank', 'HDFC Bank', 'IDFC FIRST Bank', 'Axis Bank', 'State Bank of India'];
  await S.db.system(async (sql) => {
    const vehicles = await sql.query<Row>(`SELECT v.id, v.org_id, v.registration_no, v.vehicle_class, v.gvw_kg FROM fleet.vehicles v JOIN core.orgs o ON o.id = v.org_id WHERE v.status <> 'REMOVED' ORDER BY v.registration_no`);
    let i = 0;
    for (const v of vehicles) {
      const cls = vehicleClass(v.vehicle_class);
      const tag = sha256Hex(`fastag:${v.registration_no}`).slice(0, 24).toUpperCase();
      const status = i === 3 ? 'BLACKLISTED' : 'ACTIVE';
      const balance = i === 1 ? 650_00 : 2500_00 + ((parseInt(tag.slice(0, 4), 16) % 90) * 100_00);
      await sql.query(
        `INSERT INTO toll.fastag_accounts (org_id, vehicle_id, issuer, tag_id, tag_category, status, balance_minor, low_balance_minor, auto_recharge_minor, last_synced_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 200000, $8, now()) ON CONFLICT (vehicle_id) DO NOTHING`,
        [v.org_id, v.id, issuers[i % issuers.length], tag, cls.axles >= 3 ? (cls.axles >= 4 ? 'HCM' : 'THREE_AXLE') : cls.gvwKg <= 7500 ? 'LCV' : 'BUS_TRUCK', status, balance, i % 3 === 0 ? 5000_00 : null],
      );
      await sql.query(`UPDATE fleet.vehicles SET fastag_id = $2 WHERE id = $1`, [v.id, `${tag.slice(0, 4)}…${tag.slice(-4)}`]);
      // Road tax and AIS-140 papers: most vehicles have them, a few are expiring or missing (renewals planner demo).
      const roadTaxDays = i % 7 === 2 ? 9 : 200 + (i % 5) * 40;
      if (i % 9 !== 4) await sql.query(`INSERT INTO trust.credentials (org_id, subject_type, subject_id, type, status, verification_tier, valid_to, source, verified_at, ttl_expires_at, evidence_hash) VALUES ($1, 'VEHICLE', $2, 'VEHICLE_ROAD_TAX', 'VERIFIED', 'E2', current_date + $3::int, 'OPS_DOCUMENT_REVIEW', now(), now() + interval '90 days', $4)`, [v.org_id, v.id, roadTaxDays, sha256Hex(`tax:${v.id}`)]);
      if (i % 6 !== 5) await sql.query(`INSERT INTO trust.credentials (org_id, subject_type, subject_id, type, status, verification_tier, valid_to, source, verified_at, ttl_expires_at, evidence_hash) VALUES ($1, 'VEHICLE', $2, 'VEHICLE_VLT', 'VERIFIED', 'E2', current_date + $3::int, 'OPS_DOCUMENT_REVIEW', now(), now() + interval '90 days', $4)`, [v.org_id, v.id, i % 8 === 3 ? 21 : 300, sha256Hex(`vlt:${v.id}`)]);
      i++;
    }
    // Historical toll debits on recent completed trips (as the issuer feed would have posted them).
    const trips = await sql.query<Row>(`SELECT id, vehicle_id, origin_lat, origin_lon, dest_lat, dest_lon, distance_km, started_at, planned_pickup_at, delivered_at, load FROM exec.trips WHERE state IN ('SETTLED','AUDITED_3WAY','DELIVERED_CLEAN') AND delivered_at > now() - interval '35 days' ORDER BY delivered_at DESC LIMIT 45`);
    for (const t of trips) {
      const cls = vehicleClass(t.load?.vehicleClass ?? 'MCV_19FT');
      const est = estimateTolls({ lat: t.origin_lat, lon: t.origin_lon }, { lat: t.dest_lat, lon: t.dest_lon }, cls.axles, cls.gvwKg);
      const start = new Date(t.started_at ?? t.planned_pickup_at).getTime();
      const end = new Date(t.delivered_at).getTime();
      for (const p of est.plazas) {
        const at = new Date(start + (p.kmFromOrigin / Math.max(1, Number(t.distance_km))) * (end - start)).toISOString();
        await recordTollDebit(sql, { vehicleId: t.vehicle_id, plazaCode: p.code, txnAt: at, readerRef: `${t.id}:${p.code}`, tripId: t.id });
      }
    }
    // Fleets top up as they go: restore each wallet to a realistic balance with a recorded top-up.
    const accts = await sql.query<Row>(`SELECT id, org_id, balance_minor, tag_id FROM toll.fastag_accounts`);
    for (const [k, a] of accts.entries()) {
      const target = k === 1 ? 650_00 : 2500_00 + (parseInt(String(a.tag_id).slice(0, 4), 16) % 90) * 100_00;
      const topUp = target - Number(a.balance_minor);
      if (topUp > 0) {
        await sql.query(`UPDATE toll.fastag_accounts SET balance_minor = $2, status = CASE WHEN status = 'BLACKLISTED' THEN status WHEN $2 < low_balance_minor THEN 'LOW_BALANCE' ELSE 'ACTIVE' END WHERE id = $1`, [a.id, target]);
        await sql.query(`INSERT INTO toll.recharges (org_id, account_id, amount_minor, ref, status, auto, created_at) VALUES ($1, $2, $3, $4, 'SUCCESS', false, now() - interval '3 days')`, [a.org_id, a.id, topUp, `NETC-SEED-${k}`]);
      }
    }
    // Anomalies the reconciliation should catch.
    const anomaly = trips.find((t) => estimateTolls({ lat: t.origin_lat, lon: t.origin_lon }, { lat: t.dest_lat, lon: t.dest_lon }, 2, 16000).plazas.length >= 2);
    if (anomaly) {
      const first = await sql.maybe<Row>(`SELECT * FROM toll.transactions WHERE trip_id = $1 ORDER BY txn_at LIMIT 1`, [anomaly.id]);
      if (first) {
        await recordTollDebit(sql, { vehicleId: first.vehicle_id, plazaCode: first.plaza_code, txnAt: new Date(new Date(first.txn_at).getTime() + 4 * 60_000).toISOString(), readerRef: `${first.reader_ref}:dup`, tripId: anomaly.id });
        await recordTollDebit(sql, { vehicleId: first.vehicle_id, plazaCode: 'TP-PNP', txnAt: new Date(new Date(first.txn_at).getTime() + 3 * 3_600_000).toISOString(), readerRef: `${first.reader_ref}:clone`, tripId: null, chargedCategory: 'HCM' });
      }
    }
  });

  // ---------------------------------------------------------------- e-challans from the enforcement feed
  await syncChallans();

  // ---------------------------------------------------------------- EXIM jobs
  const sundaram = await actorFor('Sundaram Textiles');
  const kaveri = await actorFor('Kaveri Agro Foods');
  const bharat = await actorFor('Bharat Steel Distributors');
  const portlink = (await S.db.query<Row>(`SELECT id FROM core.orgs WHERE name = 'PortLink Customs & Documentation'`))[0];
  if (sundaram && kaveri && bharat) {
    await S.db.system(async (sql) => {
      // Export: knitted garments, Tiruppur → Chennai, CHA PortLink. Containers stuffed, SB filed, sailing in 2 days.
      const exp = await createJob(sql, sundaram, { direction: 'EXPORT', portCode: 'INMAA1', inlandPlaceCode: 'TUP', shippingLine: 'Maersk', vessel: 'MAERSK KOLKATA', voyage: '614W', bookingNo: 'MAEU263915407', etd: hours(46), incoterm: 'FOB', commodity: 'Knitted cotton T-shirts', hsCode: '61091000', cargoType: 'TEXTILES', cargoValueMinor: 4_850_000_00, ftaClaim: true, chaOrgId: portlink?.id ?? null });
      const c1 = await addContainer(sql, sundaram, exp.id, { containerNo: containerNo('MSKU', 731204), isoType: '45G1', sealLine: 'ML-IN4412871', sealCustoms: 'CS-118734', rfidEseal: 'ESEAL-TN-55120' });
      const c2 = await addContainer(sql, sundaram, exp.id, { containerNo: containerNo('MRKU', 290417), isoType: '42G1', sealLine: 'ML-IN4412872' });
      for (const c of [c1, c2]) {
        await addEvent(sql, sundaram, exp.id, { containerId: c.id, event: 'EMPTY_PICKUP', at: hours(-70), location: 'Maersk empty yard, Tiruppur ICD' });
        await addEvent(sql, sundaram, exp.id, { containerId: c.id, event: 'STUFFED', at: hours(-50), location: 'Sundaram Textiles factory, Tiruppur' });
      }
      await recordVgm(sql, sundaram, c1.id, { method: 1, grossKg: 13_480, slipNo: 'WB-TUP-77120', signatory: 'Priya Raman' });
      await upsertDocument(sql, sundaram, exp.id, { docType: 'COMMERCIAL_INVOICE', number: 'ST/EXP/26-27/0412', docDate: hours(-72).slice(0, 10), status: 'SUBMITTED' });
      await upsertDocument(sql, sundaram, exp.id, { docType: 'IEC', number: 'AABCS1234F', status: 'SUBMITTED' });
      await upsertDocument(sql, sundaram, exp.id, { docType: 'SHIPPING_INSTRUCTION', number: 'SI-MAEU263915407', status: 'SUBMITTED' });
      await upsertDocument(sql, sundaram, exp.id, { docType: 'CERT_OF_ORIGIN', status: 'PENDING' });
      await upsertDocument(sql, sundaram, exp.id, { docType: 'SHIPPING_BILL', number: '7418823', docDate: hours(-9).slice(0, 10), status: 'FILED', data: { filedAt: hours(-9) } });
      await syncJob(sql, exp.id);

      // Import: grain sorting machine parts, Ennore → Bengaluru; delivered, detention running until the empty is returned.
      const imp = await createJob(sql, kaveri, { direction: 'IMPORT', portCode: 'INENR1', inlandPlaceCode: 'BLR', shippingLine: 'CMA CGM', vessel: 'CMA CGM TAGE', voyage: '0FLC5E1MA', blNo: 'CMDUSHZ2690441', eta: hours(-130), incoterm: 'CIF', commodity: 'Grain sorting machine parts', hsCode: '84371000', cargoType: 'MACHINERY', cargoValueMinor: 3_200_000_00, chaOrgId: portlink?.id ?? null });
      const ci = await addContainer(sql, kaveri, imp.id, { containerNo: containerNo('CMAU', 418822), isoType: '22G1', sealLine: 'CMA-7712093' });
      await addEvent(sql, kaveri, imp.id, { event: 'VESSEL_ARRIVED', at: hours(-130), location: 'Kamarajar Port' });
      await addEvent(sql, kaveri, imp.id, { containerId: ci.id, event: 'DISCHARGED', at: hours(-120), location: 'Ennore container yard' });
      await upsertDocument(sql, kaveri, imp.id, { docType: 'BILL_OF_LADING', number: 'CMDUSHZ2690441', status: 'SUBMITTED' });
      await upsertDocument(sql, kaveri, imp.id, { docType: 'COMMERCIAL_INVOICE', number: 'SZ-KA-88213', status: 'SUBMITTED' });
      await upsertDocument(sql, kaveri, imp.id, { docType: 'IEC', number: 'AACCK5678G', status: 'SUBMITTED' });
      await upsertDocument(sql, kaveri, imp.id, { docType: 'BILL_OF_ENTRY', number: '5530917', docDate: hours(-100).slice(0, 10), status: 'FILED', data: { filedAt: hours(-100) } });
      await syncJob(sql, imp.id);
      await upsertDocument(sql, kaveri, imp.id, { docType: 'DUTY_CHALLAN', number: 'ICEGATE-TR6-2026-88410', status: 'SUBMITTED' });
      await addEvent(sql, kaveri, imp.id, { containerId: ci.id, event: 'DO_ISSUED', at: hours(-60), ref: 'DO/CMA/ENR/26/11843' });
      await addEvent(sql, kaveri, imp.id, { containerId: ci.id, event: 'GATE_OUT_PORT', at: hours(-52), location: 'Ennore gate 2' });
      await addEvent(sql, kaveri, imp.id, { containerId: ci.id, event: 'DELIVERED', at: hours(-30), location: 'Kaveri Agro, Bengaluru' });

      // Export with a tight VGM cut-off: steel coils from Pune via Nhava Sheva, VGM still missing.
      const st = await createJob(sql, bharat, { direction: 'EXPORT', portCode: 'INNSA1', inlandPlaceCode: 'PNQ', shippingLine: 'Hapag-Lloyd', vessel: 'SANTA LINEA', voyage: '052E', bookingNo: 'HLCUBO1261107', etd: hours(44), incoterm: 'CFR', commodity: 'Cold-rolled steel coils', hsCode: '72091610', cargoType: 'STEEL', cargoValueMinor: 6_400_000_00 });
      const cs = await addContainer(sql, bharat, st.id, { containerNo: containerNo('HLXU', 857733), isoType: '42P1' });
      await addEvent(sql, bharat, st.id, { containerId: cs.id, event: 'EMPTY_PICKUP', at: hours(-20), location: 'Hapag-Lloyd depot, Chakan' });
    });
  }

  // ---------------------------------------------------------------- shipment paperwork profiles on live loads
  await S.db.system(async (sql) => {
    const live = await sql.query<Row>(`SELECT s.id, s.org_id, s.ref, s.commodity FROM freight.shipments s JOIN exec.trips t ON t.shipment_id = s.id WHERE t.state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK') ORDER BY s.created_at LIMIT 6`);
    for (const [i, s] of live.entries()) {
      await sql.query(
        `INSERT INTO freight.shipment_paperwork (shipment_id, org_id, supply_type, invoice_no, invoice_date, packing) VALUES ($1, $2, $3, $4, current_date, $5) ON CONFLICT (shipment_id) DO NOTHING`,
        [s.id, s.org_id, i === 2 ? 'STOCK_TRANSFER' : 'SALE', i === 2 ? null : `INV/26-27/${1200 + i}`, JSON.stringify([{ description: s.commodity ?? 'General cargo', packages: 120 + i * 10, packageType: 'CTN', netKg: 9000 + i * 500, grossKg: 9400 + i * 500, marks: `${s.ref}/1-${120 + i * 10}` }])],
      );
    }
  });
  S.log?.info({ ms: Date.now() - t0 }, 'paperwork seed complete');
  return { seeded: true };
}
