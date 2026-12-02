// Paperwork hub: the per-load document checklist (rules engine + live status from registries, FASTag, e-way bill,
// insurance, EXIM and uploads), document generators, the driver's "show papers" wallet, renewals planner and
// e-challan management.

import { DOCUMENTS, HAZMAT_CLASSES, containerType, delhiEccMinor, docDef, ewbValidityDays, financialYear, inDelhi, isOdc, placeByCode, requiredDocuments, vehicleClass, type PaperworkContext, type SupplyType } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { pdfMoney, renderGeneric, type GenericSection } from './documents.ts';

type Row = Record<string, any>;
export type ItemStatus = 'OK' | 'EXPIRING' | 'EXPIRED' | 'MISSING' | 'PENDING' | 'AVAILABLE' | 'BLOCKED' | 'NA';

export interface ChecklistItem {
  code: string;
  label: string;
  category: string;
  need: string;
  reason: string;
  authority: string;
  basis: string;
  status: ItemStatus;
  detail: string | null;
  validUntil: string | null;
  generator: string | null;
  fileId: string | null;
}

const day = 86_400_000;
const credStatus = (c: Row | undefined): { status: ItemStatus; detail: string | null; validUntil: string | null; fileId: string | null } => {
  if (!c || c.status === 'REJECTED' || c.status === 'REVOKED') return { status: 'MISSING', detail: c ? `Last document ${c.status.toLowerCase()}` : 'Not on file', validUntil: null, fileId: null };
  const vt = c.valid_to ? new Date(c.valid_to) : null;
  const base = { validUntil: vt ? vt.toISOString() : null, fileId: c.file_id ?? null };
  if (vt && vt.getTime() < Date.now() - day) return { status: 'EXPIRED', detail: `Expired ${vt.toISOString().slice(0, 10)}`, ...base };
  if (c.status === 'PENDING') return { status: 'PENDING', detail: 'Uploaded — under review', ...base };
  if (vt && vt.getTime() < Date.now() + 30 * day) return { status: 'EXPIRING', detail: `Expires ${vt.toISOString().slice(0, 10)}`, ...base };
  return { status: 'OK', detail: `${c.verification_tier}${c.number_masked ? ` · ${c.number_masked}` : ''}${vt ? ` · valid to ${vt.toISOString().slice(0, 10)}` : ''}`, ...base };
};

export async function loadContext(sql: Sql, shipmentId: string, tripId?: string | null) {
  const ship = await sql.maybe<Row>(`SELECT * FROM freight.shipments WHERE id = $1`, [shipmentId]);
  if (!ship) throw notFound('Shipment');
  const prof = await sql.maybe<Row>(`SELECT * FROM freight.shipment_paperwork WHERE shipment_id = $1`, [shipmentId]);
  const trip = tripId ? await sql.maybe<Row>(`SELECT * FROM exec.trips WHERE id = $1 AND shipment_id = $2`, [tripId, shipmentId]) : await sql.maybe<Row>(`SELECT * FROM exec.trips WHERE shipment_id = $1 ORDER BY created_at DESC LIMIT 1`, [shipmentId]);
  const vehicle = trip ? await sql.maybe<Row>(`SELECT * FROM fleet.vehicles WHERE id = $1`, [trip.vehicle_id]) : null;
  const driver = trip ? await sql.maybe<Row>(`SELECT id, name, phone_masked FROM fleet.drivers WHERE id = $1`, [trip.driver_id]) : null;
  const carrier = trip ? await sql.one<Row>(`SELECT id, name, gstin, settings FROM core.orgs WHERE id = $1`, [trip.carrier_org_id]) : null;
  const shipper = await sql.one<Row>(`SELECT id, name, gstin, city, settings FROM core.orgs WHERE id = $1`, [ship.org_id]);
  const insured = !!(await sql.maybe(`SELECT 1 FROM risk.insurance_policies WHERE shipment_id = $1`, [shipmentId]));
  const job = prof?.exim_job_id ? await sql.maybe<Row>(`SELECT * FROM exim.jobs WHERE id = $1`, [prof.exim_job_id]) : null;
  const oState = placeByCode(ship.origin_code ?? '')?.state ?? ship.origin?.state ?? null;
  const dState = placeByCode(ship.dest_code ?? '')?.state ?? ship.destination?.state ?? null;
  const cls = vehicleClass(vehicle?.vehicle_class ?? ship.vehicle_class);
  const ctx: PaperworkContext = {
    cargoType: ship.cargo_type,
    commodity: ship.commodity,
    cargoValueMinor: Number(ship.cargo_value_minor),
    hazmatClass: ship.hazmat_class ?? null,
    unNumber: prof?.un_number ?? null,
    tempControlled: ship.temp_min_c !== null || ship.temp_max_c !== null || ship.body_type === 'REEFER',
    dims: prof?.dims ?? null,
    interstate: !oState || !dState || oState !== dState,
    supplyType: (prof?.supply_type ?? 'SALE') as SupplyType,
    multiConsignment: !!prof?.multi_consignment,
    insured: insured || !!ship.insurance_opted,
    entersDelhi: inDelhi({ lat: ship.origin_lat, lon: ship.origin_lon }) || inDelhi({ lat: ship.dest_lat, lon: ship.dest_lon }),
    exim: job ? { direction: job.direction, ftaClaim: job.fta_claim, agri: job.agri } : null,
    carrier: carrier ? { gstRegime: carrier.settings?.gstRegime ?? null, tdsDeclaration: !!carrier.settings?.tdsDeclaration } : null,
    vehicle: { axles: cls.axles, gvwKg: Number(vehicle?.gvw_kg ?? cls.gvwKg), nationalPermit: true },
  };
  return { ship, prof, trip, vehicle, driver, carrier, shipper, job, ctx, cls };
}

export async function checklist(sql: Sql, shipmentId: string, tripId?: string | null) {
  const L = await loadContext(sql, shipmentId, tripId);
  const { ship, prof, trip, vehicle, driver, carrier, job, ctx } = L;
  const req = requiredDocuments(ctx);
  const subjects = [vehicle?.id, driver?.id, carrier?.id, ship.org_id].filter(Boolean);
  const creds = await sql.query<Row>(`SELECT DISTINCT ON (subject_id, type) * FROM trust.credentials WHERE subject_id = ANY($1) ORDER BY subject_id, type, created_at DESC`, [subjects]);
  const cred = (subjectId: string | undefined, type: string) => creds.find((c) => c.subject_id === subjectId && c.type === type);
  const uploads = await sql.query<Row>(`SELECT DISTINCT ON (code) * FROM freight.trip_documents WHERE shipment_id = $1 ORDER BY code, created_at DESC`, [shipmentId]);
  const upload = (code: string) => uploads.find((u) => u.code === code);
  const ewb = trip ? await sql.maybe<Row>(`SELECT * FROM compliance.eway_bills WHERE trip_id = $1`, [trip.id]) : null;
  const tag = vehicle ? await sql.maybe<Row>(`SELECT * FROM toll.fastag_accounts WHERE vehicle_id = $1`, [vehicle.id]) : null;
  const eximDocs = job ? await sql.query<Row>(`SELECT * FROM exim.documents WHERE job_id = $1`, [job.id]) : [];

  const items: ChecklistItem[] = req.map((r) => {
    const def = docDef(r.code)!;
    const base = { code: r.code, label: def.label, category: def.category, need: r.need, reason: r.reason, authority: def.authority, basis: def.basis, generator: def.generator ?? null };
    const fromUpload = (fallback: ItemStatus = 'MISSING', note: string | null = null): ChecklistItem => {
      const u = upload(r.code);
      if (u) return { ...base, status: u.valid_until && new Date(u.valid_until).getTime() < Date.now() ? 'EXPIRED' : 'OK', detail: `${u.status.toLowerCase()}${u.number ? ` · ${u.number}` : ''}`, validUntil: u.valid_until ? new Date(u.valid_until).toISOString() : null, fileId: u.file_id ?? null };
      return { ...base, status: def.generator && fallback === 'MISSING' ? 'AVAILABLE' : fallback, detail: note ?? (def.generator ? 'FleetMatch can generate this' : null), validUntil: null, fileId: null };
    };
    switch (r.code) {
      case 'LR':
        return { ...base, status: trip ? 'OK' : 'PENDING', detail: trip ? `Issued with trip ${trip.ref}` : 'Issued automatically when a carrier is assigned', validUntil: null, fileId: null };
      case 'POD':
        return { ...base, status: trip?.pod_grade ? 'OK' : 'PENDING', detail: trip?.pod_grade ? `Evidence grade ${trip.pod_grade}` : 'Captured at delivery', validUntil: null, fileId: null };
      case 'TAX_INVOICE':
        return prof?.invoice_no ? { ...base, status: 'OK', detail: `Invoice ${prof.invoice_no}${prof.invoice_date ? ` dated ${String(prof.invoice_date).slice(0, 10)}` : ''}`, validUntil: null, fileId: upload(r.code)?.file_id ?? null } : fromUpload('MISSING', 'Add the invoice number or upload the invoice');
      case 'EWAY_BILL': {
        if (r.need !== 'MANDATORY') return { ...base, status: 'NA', detail: r.reason, validUntil: null, fileId: null };
        if (!trip) return { ...base, status: 'PENDING', detail: 'Part A is staged at booking; Part B is added at dispatch', validUntil: null, fileId: null };
        if (ewb?.status === 'ACTIVE') {
          const vu = ewb.valid_until ? new Date(ewb.valid_until) : null;
          return { ...base, status: vu && vu.getTime() < Date.now() ? 'EXPIRED' : vu && vu.getTime() < Date.now() + 6 * 3_600_000 ? 'EXPIRING' : 'OK', detail: `EWB ${ewb.ewb_number} · Part B ${ewb.vehicle_no ?? '—'} · validity ${ewbValidityDays(Number(trip.distance_km), isOdc(ctx.dims))} day(s)`, validUntil: vu?.toISOString() ?? null, fileId: null };
        }
        return { ...base, status: ewb?.status === 'FAILED' ? 'BLOCKED' : 'PENDING', detail: ewb ? `${ewb.status.replace(/_/g, ' ').toLowerCase()}${ewb.last_error_code ? ` · ${ewb.last_error_code}` : ''} — Red Legal Hold until Part B is active` : 'Not generated yet', validUntil: null, fileId: null };
      }
      case 'E_INVOICE_IRN':
        return fromUpload('NA', 'Only if the consignor is above the e-invoicing threshold');
      case 'TRANSIT_INSURANCE':
        return { ...base, status: 'OK', detail: 'Policy on file', validUntil: null, fileId: null };
      case 'FASTAG':
        if (!vehicle) return { ...base, status: 'PENDING', detail: 'Checked when a truck is assigned', validUntil: null, fileId: null };
        if (!tag) return { ...base, status: 'MISSING', detail: 'No FASTag linked to this truck', validUntil: null, fileId: null };
        return { ...base, status: tag.status === 'BLACKLISTED' || tag.status === 'HOTLISTED' ? 'BLOCKED' : tag.status === 'LOW_BALANCE' ? 'EXPIRING' : 'OK', detail: `${tag.issuer} · ${tag.status.replace(/_/g, ' ').toLowerCase()} · balance ${pdfMoney(Number(tag.balance_minor)).replace('Rs. ', '₹')}`, validUntil: null, fileId: null };
      case 'DELHI_ECC':
        return fromUpload('MISSING', `Pay before entering Delhi (₹${(delhiEccMinor(ctx.vehicle!.axles, ctx.vehicle!.gvwKg) / 100).toLocaleString('en-IN')} indicative)`);
      default:
        break;
    }
    if (def.category === 'EXIM') {
      const d = eximDocs.find((x) => x.doc_type === r.code);
      if (!d) return { ...base, status: 'MISSING', detail: job ? 'Not on the EXIM job yet' : 'Link this load to an EXIM job', validUntil: null, fileId: null };
      const ok = ['CLEARED', 'ISSUED', 'SUBMITTED', 'DUTY_PAID'].includes(d.status);
      return { ...base, status: d.status === 'QUERY' || d.status === 'REJECTED' ? 'BLOCKED' : ok ? 'OK' : 'PENDING', detail: `${d.status.replace(/_/g, ' ').toLowerCase()}${d.number ? ` · ${d.number}` : ''}${d.authority_ref ? ` · ${d.authority_ref}` : ''}`, validUntil: null, fileId: d.file_id ?? null };
    }
    if (def.credentialType) {
      const subject = def.category === 'VEHICLE' ? vehicle?.id : def.category === 'DRIVER' ? driver?.id : ['TDS_TRANSPORTER_DECL', 'FSSAI_TRANSPORT'].includes(r.code) ? carrier?.id : ship.org_id;
      if (!subject) return { ...base, status: 'PENDING', detail: 'Checked when a carrier, truck and driver are assigned', validUntil: null, fileId: null };
      const c = cred(subject, def.credentialType);
      if (!c && upload(r.code)) return fromUpload();
      return { ...base, ...credStatus(c) };
    }
    return fromUpload();
  });

  // Blocking = mandatory papers that are expired/blocked, or missing vehicle/driver papers once a truck is assigned.
  const blocking = items.filter((i) => i.need === 'MANDATORY' && (i.status === 'BLOCKED' || i.status === 'EXPIRED' || (i.status === 'MISSING' && !!trip && ['VEHICLE', 'DRIVER'].includes(i.category))));
  const summary = {
    total: items.length,
    ok: items.filter((i) => i.status === 'OK').length,
    attention: items.filter((i) => ['MISSING', 'EXPIRED', 'BLOCKED', 'EXPIRING'].includes(i.status) && i.need !== 'RECOMMENDED').length,
    blocking: blocking.map((b) => b.code),
    odc: isOdc(ctx.dims),
    hazmat: ctx.hazmatClass ? `${ctx.hazmatClass} ${HAZMAT_CLASSES.find((h) => h.code === ctx.hazmatClass)?.label ?? ''}`.trim() : null,
    interstate: ctx.interstate,
    entersDelhi: ctx.entersDelhi,
  };
  return { shipmentId, tripId: trip?.id ?? null, tripRef: trip?.ref ?? null, shipmentRef: ship.ref, profile: prof ?? { supply_type: 'SALE', dims: null, un_number: null, multi_consignment: false, invoice_no: null, invoice_date: null, packing: [], exim_job_id: null }, context: ctx, items, summary };
}

// ---------------------------------------------------------------- generators
const GENERATABLE = new Set(DOCUMENTS.filter((d) => d.generator && !['lr', 'pod'].includes(d.generator)).map((d) => d.code));
export const generatableCodes = () => [...GENERATABLE];

const today = () => new Date().toISOString().slice(0, 10);
const fyLabel = () => financialYear(new Date());

const TREM_ACTIONS: Record<string, string> = {
  '1': 'Evacuate 500 m. Do not fight a fire reaching the cargo. Keep all ignition sources away.',
  '2': 'Stop leaks only if safe. Ventilate. Keep cylinders cool with water spray from a distance. Evacuate downwind.',
  '3': 'No smoking or naked flames. Contain spills with sand/earth; prevent entry into drains. Use foam, dry powder or CO₂ — not a water jet.',
  '4': 'Keep dry (4.3). Cover spills with dry sand. Do not use water on 4.3 materials.',
  '5': 'Keep away from combustibles. Flood with water if safe. Do not mix with fuels.',
  '6': 'Avoid contact and inhalation. Wear gloves and a respirator. Isolate the area; send exposed persons for medical care.',
  '7': 'Keep 25 m away. Minimise exposure time. Notify AERB and the consignor immediately.',
  '8': 'Avoid skin and eye contact. Neutralise/contain spills with sand or lime; flush skin with plenty of water for 15 minutes.',
  '9': 'Contain spills; avoid release to water bodies. Follow the SDS.',
};

export async function generatePaperwork(sql: Sql, actor: Actor, b: { shipmentId: string; code: string; tripId?: string | null; containerId?: string | null }): Promise<{ pdf: Buffer; number: string; filename: string }> {
  if (!GENERATABLE.has(b.code)) throw badRequest('NOT_GENERATABLE', 'FleetMatch cannot generate this document — upload it instead');
  const L = await loadContext(sql, b.shipmentId, b.tripId);
  const { ship, prof, trip, vehicle, driver, carrier, shipper, job, ctx } = L;
  const ewb = trip ? await sql.maybe<Row>(`SELECT * FROM compliance.eway_bills WHERE trip_id = $1`, [trip.id]) : null;
  const goods = (prof?.packing?.length ? prof.packing : [{ description: ship.commodity ?? ship.cargo_type, packages: ship.packages ?? 1, packageType: 'PKG', netKg: ship.weight_kg, grossKg: ship.weight_kg }]) as Array<Row>;
  const number = `${b.code.replace(/_/g, '').slice(0, 6)}/${fyLabel()}/${ship.ref}`;
  const parties: Array<[string, string]> = [
    ['Consignor', `${shipper.name}${shipper.gstin ? ` · GSTIN ${shipper.gstin}` : ''}`],
    ['From', ship.origin?.name ?? '—'],
    ['Consignee', `${ship.consignee?.name ?? '—'}${ship.consignee?.gstin ? ` · GSTIN ${ship.consignee.gstin}` : ''}`],
    ['To', ship.destination?.name ?? '—'],
  ];
  const transport: Array<[string, string]> = [
    ['Transporter', carrier ? `${carrier.name}${carrier.gstin ? ` · GSTIN ${carrier.gstin}` : ''}` : 'To be assigned'],
    ['Vehicle', vehicle ? `${vehicle.registration_no} (${vehicleClass(vehicle.vehicle_class).label})` : 'To be assigned'],
    ['Driver', driver?.name ?? '—'],
    ['E-way bill', ewb?.ewb_number ?? (ctx.cargoValueMinor > 5_000_000 ? 'Pending' : 'Not required')],
  ];
  let spec: { title: string; subtitle: string; sections: GenericSection[]; footer: string };
  switch (b.code) {
    case 'DELIVERY_CHALLAN':
      spec = {
        title: `Delivery Challan ${number}`,
        subtitle: `Date ${today()} · Reason for transport: ${(prof?.supply_type ?? 'STOCK_TRANSFER').replace(/_/g, ' ').toLowerCase()} · CGST Rules, rule 55`,
        sections: [
          { rows: parties },
          { heading: 'Goods', table: { columns: ['Description', 'HSN', 'Packages', 'Qty (kg)', 'Value'], widths: [190, 70, 70, 85, 100], rows: goods.map((g) => [String(g.description), ship.hsn_code ?? '—', `${g.packages ?? '—'} ${g.packageType ?? ''}`, String(g.netKg ?? '—'), pdfMoney(Math.round(Number(ship.cargo_value_minor) / goods.length))]) } },
          { heading: 'Transport', rows: transport },
          { text: 'Prepared in triplicate: ORIGINAL for the consignee, DUPLICATE for the transporter, TRIPLICATE for the consignor. This is not a tax invoice; no sale is involved in this movement.', signatures: ['Signature of consignor / authorised signatory', 'Received by transporter'] },
        ],
        footer: 'Delivery challan under CGST Rules, rule 55. Generated by FleetMatch.',
      };
      break;
    case 'CONSOLIDATED_EWB': {
      const rows = trip ? await sql.query<Row>(`SELECT t.ref, e.ewb_number, e.valid_until, s.cargo_value_minor FROM exec.trips t JOIN compliance.eway_bills e ON e.trip_id = t.id JOIN freight.shipments s ON s.id = t.shipment_id WHERE t.vehicle_id = $1 AND t.state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT') AND e.status = 'ACTIVE'`, [trip.vehicle_id]) : [];
      spec = {
        title: 'Consolidated E-way Bill — data sheet (Form GST EWB-02)',
        subtitle: `Vehicle ${vehicle?.registration_no ?? '—'} · ${today()} · file on the e-way bill portal to obtain the CEWB number`,
        sections: [
          { rows: [['Transporter', carrier?.name ?? '—'], ['Transporter GSTIN / TRANSIN', carrier?.gstin ?? '—'], ['Mode', 'Road'], ['Place of start', ship.origin?.name ?? '—']] },
          { heading: 'E-way bills carried', table: { columns: ['Trip', 'EWB number', 'Valid until', 'Value'], widths: [120, 150, 140, 105], rows: rows.length ? rows.map((r) => [r.ref, r.ewb_number ?? '—', r.valid_until ? new Date(r.valid_until).toISOString().slice(0, 16).replace('T', ' ') : '—', pdfMoney(Number(r.cargo_value_minor))]) : [['—', 'No active e-way bills on this vehicle', '', '']] } },
          { signatures: ['Transporter authorised signatory'] },
        ],
        footer: 'Consolidated e-way bill under CGST Rules, rule 138(7). Each underlying e-way bill must be valid for the whole journey.',
      };
      break;
    }
    case 'GTA_ANNEXURE_V':
      if (!carrier) throw badRequest('NO_CARRIER', 'Assign a carrier first');
      spec = {
        title: 'Annexure V — Declaration by Goods Transport Agency',
        subtitle: `Option to pay GST under forward charge · financial year ${fyLabel()}`,
        sections: [
          { rows: [['Name of GTA', carrier.name], ['GSTIN', carrier.gstin ?? '—'], ['GST rate opted', carrier.settings?.gstRegime === 'GTA_FCM_18' ? '12%/18% with input tax credit (forward charge)' : '5% without input tax credit (forward charge)'], ['Date', today()]] },
          { text: `I/We, ${carrier.name}, a Goods Transport Agency registered under GSTIN ${carrier.gstin ?? '________'}, hereby declare that we exercise the option to pay GST on the services of transportation of goods by road supplied by us during the financial year ${fyLabel()} under forward charge, and that this option shall remain valid for the whole financial year. This declaration is made before the beginning of the financial year as required.`, signatures: ['Authorised signatory (name, designation, seal)'] },
        ],
        footer: 'Prepared for filing on the GST common portal. Keep the acknowledgement with your records.',
      };
      break;
    case 'TDS_TRANSPORTER_DECL': {
      if (!carrier) throw badRequest('NO_CARRIER', 'Assign a carrier first');
      const fleet = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM fleet.vehicles WHERE org_id = $1 AND status <> 'REMOVED'`, [carrier.id]);
      spec = {
        title: 'Declaration by a transporter for nil TDS',
        subtitle: `Income-tax Act 2025, section 393 (formerly 194C(6)) · ${today()}`,
        sections: [
          { rows: [['Transporter', carrier.name], ['PAN', '(as per records — attach PAN copy)'], ['Goods carriages owned now', String(fleet.n)], ['Payer', shipper.name]] },
          { text: `I/We, ${carrier.name}, declare that I/we am/are engaged in the business of plying, hiring or leasing goods carriages and that I/we do not own more than ten goods carriages at any time during the previous year. My/our PAN is furnished with this declaration. I/We request that no tax be deducted at source on payments for carriage of goods.`, signatures: ['Signature of the transporter'] },
        ],
        footer: 'The payer must report the transporter PAN in its TDS return. A false declaration attracts penalty.',
      };
      break;
    }
    case 'PACKING_LIST':
      spec = {
        title: `Packing List ${number}`,
        subtitle: `${ship.ref} · ${today()}${job ? ` · EXIM job ${job.ref}` : ''}`,
        sections: [
          { rows: parties },
          { heading: 'Packages', table: { columns: ['Marks', 'Description', 'Pkgs', 'Type', 'Net kg', 'Gross kg', 'Dimensions'], widths: [60, 150, 45, 50, 60, 60, 90], rows: goods.map((g, i) => [g.marks ?? `${ship.ref}/${i + 1}`, String(g.description), String(g.packages ?? '—'), g.packageType ?? '—', String(g.netKg ?? '—'), String(g.grossKg ?? '—'), g.dims ?? '—']) } },
          { rows: [['Total packages', String(goods.reduce((s, g) => s + Number(g.packages ?? 0), 0))], ['Total gross weight', `${goods.reduce((s, g) => s + Number(g.grossKg ?? 0), 0)} kg`]], signatures: ['Packed and checked by'] },
        ],
        footer: 'Packing list. Generated by FleetMatch.',
      };
      break;
    case 'TREM_CARD': {
      if (!ctx.hazmatClass) throw badRequest('NOT_HAZMAT', 'This load is not declared as dangerous goods');
      const major = ctx.hazmatClass.split('.')[0]!;
      const cls = HAZMAT_CLASSES.find((h) => h.code === ctx.hazmatClass) ?? HAZMAT_CLASSES.find((h) => h.code === major);
      spec = {
        title: 'TREM Card — Transport Emergency Card',
        subtitle: `${ship.commodity ?? 'Dangerous goods'} · keep in the driver's cabin`,
        sections: [
          { banner: { text: `UN ${ctx.unNumber ?? '____'} · Class ${ctx.hazmatClass} — ${cls?.label ?? 'Dangerous goods'}`, fill: '#ea580c' } },
          { rows: [['Product', ship.commodity ?? '—'], ['Quantity', `${ship.weight_kg} kg`], ['Consignor', shipper.name], ['Vehicle', vehicle?.registration_no ?? '—'], ['Driver', driver?.name ?? '—']] },
          { heading: 'In an emergency', text: `1. Stop the engine. No smoking, no naked flames. 2. Mark the road and warn other road users. 3. Keep the public away from the danger area; stay upwind. 4. Call the fire service and police (112) and the consignor. 5. ${TREM_ACTIONS[major] ?? TREM_ACTIONS['9']}` },
          { heading: 'First aid', text: 'Remove the casualty to fresh air. Remove contaminated clothing. Flush skin or eyes with plenty of water for at least 15 minutes. Get medical help and show this card and the safety data sheet.' },
          { heading: 'Emergency contacts', rows: [['National emergency', '112'], ['Consignor', `${shipper.name}`], ['Transporter', carrier?.name ?? '—']] },
        ],
        footer: 'Transport emergency card under CMVR rules 129–137. Complete product-specific actions from the manufacturer\'s safety data sheet.',
      };
      break;
    }
    case 'ODC_PERMIT':
      spec = {
        title: 'Over-Dimensional Cargo — permit & route survey application',
        subtitle: `${ship.ref} · ${today()}`,
        sections: [
          { heading: 'Cargo', rows: [['Description', ship.commodity ?? ship.cargo_type], ['Weight', `${ship.weight_kg} kg`], ['Length × width × height', `${ctx.dims?.lengthM ?? '—'} × ${ctx.dims?.widthM ?? '—'} × ${ctx.dims?.heightM ?? '—'} m`], ['Exceeds legal envelope', isOdc(ctx.dims) ? 'Yes' : 'No']] },
          { heading: 'Movement', rows: [['From', ship.origin?.name ?? '—'], ['To', ship.destination?.name ?? '—'], ['Distance', `${ship.distance_km} km`], ['E-way bill validity (ODC rate 20 km/day)', `${ewbValidityDays(Number(ship.distance_km), true)} day(s)`], ['Proposed movement', 'Night hours, escort vehicle ahead and behind'], ...transport] },
          { heading: 'Route survey', text: 'Attach the route survey: bridges and culverts (load class), overhead lines and gantries (clear height), sharp curves, toll lanes (width), and police/state PWD/NHAI permissions for each segment.', signatures: ['Applicant (transporter)', 'Consignor'] },
        ],
        footer: 'Indicative envelope per CMVR rule 93; confirm with MoRTH ODC guidelines and state requirements.',
      };
      break;
    case 'TRIP_SHEET': {
      if (!trip) throw badRequest('NO_TRIP', 'The trip sheet is available once the trip is created');
      const ev = await sql.query<Row>(`SELECT at, kind, title FROM exec.trip_events WHERE trip_id = $1 ORDER BY at`, [trip.id]);
      spec = {
        title: `Trip Sheet ${trip.ref}`,
        subtitle: `${ship.origin?.name} → ${ship.destination?.name} · ${trip.distance_km} km`,
        sections: [
          { rows: transport },
          { heading: 'Log', table: { columns: ['Time (UTC)', 'Event', 'Detail'], widths: [120, 120, 275], rows: ev.map((e) => [new Date(e.at).toISOString().slice(0, 16).replace('T', ' '), e.kind, e.title]) } },
          { text: 'Rest at least 30 minutes after every 5 hours of driving and keep total driving within the limits of the Motor Transport Workers Act and company policy.', signatures: ['Driver', 'Dispatcher'] },
        ],
        footer: 'Trip sheet built from the FleetMatch trip timeline.',
      };
      break;
    }
    case 'TEMP_LOG': {
      const hrs = Math.max(4, Math.ceil(Number(ship.transit_min ?? 600) / 60));
      spec = {
        title: `Temperature Log ${ship.ref}`,
        subtitle: `Set range ${ship.temp_min_c ?? '—'}°C to ${ship.temp_max_c ?? '—'}°C · record every 2 hours`,
        sections: [
          { rows: transport },
          { table: { columns: ['Planned time', 'Reading °C', 'Reefer set °C', 'Genset fuel', 'Initials'], widths: [120, 90, 100, 100, 105], rows: Array.from({ length: Math.ceil(hrs / 2) + 1 }, (_, i) => [`T + ${i * 2} h`, '', '', '', '']) } },
          { signatures: ['Driver', 'Receiver (on delivery)'] },
        ],
        footer: 'Excursions outside the set range must be reported to the consignor immediately.',
      };
      break;
    }
    case 'VGM':
    case 'EIR':
      if (!b.containerId) throw badRequest('CONTAINER_REQUIRED', 'Choose a container');
      return generateContainerDoc(sql, actor, b.containerId, b.code);
    default:
      throw badRequest('NOT_GENERATABLE', 'FleetMatch cannot generate this document');
  }
  const pdf = await renderGeneric(spec);
  if (!['VGM', 'EIR'].includes(b.code)) {
    await sql.query(`INSERT INTO freight.trip_documents (org_id, shipment_id, trip_id, code, number, status, data, created_by) VALUES ($1, $2, $3, $4, $5, 'GENERATED', $6, $7)`, [actor.orgId, b.shipmentId, trip?.id ?? null, b.code, number, JSON.stringify({ generatedAt: new Date().toISOString() }), actor.userId]);
  }
  await audit(sql, actor, { action: 'paperwork.generated', entityType: 'shipment', entityId: b.shipmentId, data: { code: b.code, number } });
  return { pdf, number, filename: `${b.code.toLowerCase()}-${ship.ref}.pdf` };
}


// VGM declaration and equipment interchange receipt for one EXIM container (no road shipment needed).
export async function generateContainerDoc(sql: Sql, actor: Actor, containerId: string, code: string): Promise<{ pdf: Buffer; number: string; filename: string }> {
  const c = await sql.maybe<Row>(`SELECT * FROM exim.containers WHERE id = $1`, [containerId]);
  if (!c) throw notFound('Container');
  const shipper = await sql.one<Row>(`SELECT o.name FROM core.orgs o JOIN exim.jobs j ON j.org_id = o.id WHERE j.id = $1`, [c.job_id]);
  const tr = c.trip_id ? await sql.maybe<Row>(`SELECT vehicle_id, driver_id FROM exec.trips WHERE id = $1`, [c.trip_id]) : null;
  const vehicle = tr ? await sql.maybe<Row>(`SELECT registration_no FROM fleet.vehicles WHERE id = $1`, [tr.vehicle_id]) : null;
  const driver = tr ? await sql.maybe<Row>(`SELECT name FROM fleet.drivers WHERE id = $1`, [tr.driver_id]) : null;
  let spec: { title: string; subtitle: string; sections: GenericSection[]; footer: string };
  const j = await sql.one<Row>(`SELECT * FROM exim.jobs WHERE id = $1`, [c.job_id]);
  const t = containerType(c.iso_type);
  if (code === 'VGM') {
    if (!c.vgm_kg) throw badRequest('VGM_NOT_DECLARED', 'Record the VGM on the container first');
    spec = {
      title: 'Verified Gross Mass (VGM) Declaration',
      subtitle: `SOLAS chapter VI regulation 2 · DG Shipping MS Notice 15 of 2016 · ${today()}`,
      sections: [
        { rows: [['Shipper', shipper.name], ['Booking number', j.booking_no ?? '—'], ['Vessel / voyage', `${j.vessel ?? '—'} / ${j.voyage ?? '—'}`], ['Port of loading', j.port_code], ['Container number', c.container_no], ['Container type', t?.label ?? c.iso_type], ['Maximum permissible gross', `${t?.maxGrossKg ?? '—'} kg`]] },
        { banner: { text: `VERIFIED GROSS MASS: ${Number(c.vgm_kg).toLocaleString('en-IN')} kg`, fill: '#0369a1' } },
        { rows: [['Method', c.vgm_method === 1 ? 'Method 1 — packed container weighed' : 'Method 2 — cargo + packing + container tare'], ['Weighbridge slip', c.vgm_slip_no ?? '—'], ['Container tare', `${c.tare_kg ?? '—'} kg`], ['Cargo incl. packing', `${c.cargo_kg ?? '—'} kg`], ['Authorised signatory', c.vgm_signatory ?? '—'], ['Declared at', c.vgm_at ? new Date(c.vgm_at).toISOString() : '—']], signatures: ['Signature of authorised person'] },
      ],
      footer: 'The shipper is responsible for the accuracy of the VGM. Containers without a VGM are not loaded.',
    };
  } else {
    spec = {
      title: `Equipment Interchange Receipt — ${c.container_no}`,
      subtitle: `${j.ref} · ${j.direction === 'EXPORT' ? 'Empty pick-up / full gate-in' : 'Full gate-out / empty return'} · ${today()}`,
      sections: [
        { rows: [['Container', `${c.container_no} · ${t?.label ?? c.iso_type}`], ['Line seal', c.seal_line ?? '—'], ['Customs seal / RFID e-seal', `${c.seal_customs ?? '—'} / ${c.rfid_eseal ?? '—'}`], ['Shipping line', j.shipping_line ?? '—'], ['Vehicle', vehicle?.registration_no ?? '—'], ['Driver', driver?.name ?? '—']] },
        { heading: 'Condition (tick and photograph each side)', table: { columns: ['Area', 'OK', 'Damage', 'Remarks'], widths: [160, 60, 80, 215], rows: ['Front / doors', 'Left side', 'Right side', 'Roof', 'Floor', 'Under-structure', 'Corner castings', 'Reefer unit (if any)'].map((a) => [a, '☐', '☐', '']) } },
        { signatures: ['Yard surveyor', 'Driver / transporter'] },
      ],
      footer: 'Damage not recorded on the EIR at pick-up is presumed to have occurred in the transporter\'s custody.',
    };
  }
  const pdf = await renderGeneric(spec);
  await audit(sql, actor, { action: 'paperwork.generated', entityType: 'exim_container', entityId: containerId, data: { code } });
  return { pdf, number: `${code}-${c.container_no}`, filename: `${code.toLowerCase()}-${c.container_no}.pdf` };
}

// ---------------------------------------------------------------- renewals planner
const RENEW_GUIDE: Record<string, string> = {
  VEHICLE_FITNESS: 'Book a slot at the automated testing station via Parivahan (VAHAN) — fitness is checked with speed governor, reflective tape and PUC',
  VEHICLE_PUC: 'Any authorised PUC centre; the certificate is uploaded to VAHAN automatically',
  VEHICLE_INSURANCE: 'Renew with the insurer before expiry — a lapse voids the permit',
  VEHICLE_PERMIT: 'National permit authorisation is renewed online on Parivahan (VAHAN) with the annual fee',
  VEHICLE_RC: 'RC renewal at the registering RTO (re-registration)',
  VEHICLE_ROAD_TAX: 'Pay on the state transport portal / VAHAN tax module',
  VEHICLE_VLT: 'Renew the AIS-140 device subscription with the approved vendor',
  VEHICLE_SLD: 'Speed limiting device certificate from the device maker or authorised dealer',
  DRIVER_LICENSE: 'Renew on SARATHI; transport licences need a medical certificate (Form 1A)',
  DRIVER_HAZMAT: 'Dangerous-goods refresher training at an approved institute, then endorsement on SARATHI',
  ORG_FSSAI: 'Renew on FoSCoS before expiry',
  ORG_IEC: 'Update the IEC on the DGFT portal every year (April–June)',
};
const FLEET_REQUIRED = ['VEHICLE_RC', 'VEHICLE_FITNESS', 'VEHICLE_PERMIT', 'VEHICLE_INSURANCE', 'VEHICLE_PUC', 'VEHICLE_ROAD_TAX', 'VEHICLE_VLT'];

export async function renewals(sql: Sql, orgId: string) {
  const vehicles = await sql.query<Row>(`SELECT id, registration_no, vehicle_class FROM fleet.vehicles WHERE org_id = $1 AND status <> 'REMOVED' ORDER BY registration_no`, [orgId]);
  const drivers = await sql.query<Row>(`SELECT id, name FROM fleet.drivers WHERE org_id = $1 AND status <> 'INACTIVE' ORDER BY name`, [orgId]);
  const creds = await sql.query<Row>(`SELECT DISTINCT ON (subject_id, type) * FROM trust.credentials WHERE org_id = $1 ORDER BY subject_id, type, created_at DESC`, [orgId]);
  const out: Array<Row> = [];
  const label = (subjectType: string, id: string) => (subjectType === 'VEHICLE' ? vehicles.find((v) => v.id === id)?.registration_no : subjectType === 'DRIVER' ? drivers.find((d) => d.id === id)?.name : 'Organisation') ?? '—';
  for (const c of creds) {
    if (!c.valid_to) continue;
    const days = Math.floor((new Date(c.valid_to).getTime() - Date.now()) / day);
    if (days > 60) continue;
    out.push({ credentialId: c.id, subjectType: c.subject_type, subjectId: c.subject_id, subject: label(c.subject_type, c.subject_id), type: c.type, validTo: c.valid_to, daysLeft: days, status: days < 0 ? 'EXPIRED' : days <= 15 ? 'URGENT' : 'DUE', guide: RENEW_GUIDE[c.type] ?? 'Renew with the issuing authority' });
  }
  const missing: Array<Row> = [];
  for (const v of vehicles) for (const t of FLEET_REQUIRED) if (!creds.some((c) => c.subject_id === v.id && c.type === t && c.status !== 'REJECTED')) missing.push({ subjectType: 'VEHICLE', subjectId: v.id, subject: v.registration_no, type: t, guide: RENEW_GUIDE[t] ?? '' });
  for (const d of drivers) if (!creds.some((c) => c.subject_id === d.id && c.type === 'DRIVER_LICENSE')) missing.push({ subjectType: 'DRIVER', subjectId: d.id, subject: d.name, type: 'DRIVER_LICENSE', guide: RENEW_GUIDE.DRIVER_LICENSE });
  out.sort((a, b) => a.daysLeft - b.daysLeft);
  const tags = await sql.query<Row>(`SELECT a.status, v.registration_no FROM toll.fastag_accounts a JOIN fleet.vehicles v ON v.id = a.vehicle_id WHERE a.org_id = $1 AND a.status <> 'ACTIVE'`, [orgId]);
  return { due: out, missing, fastag: tags, vehicles: vehicles.length, drivers: drivers.length };
}

// ---------------------------------------------------------------- e-challans
export async function syncChallans(orgId: string | null = null): Promise<{ vehicles: number; upserted: number; unavailable: boolean }> {
  return S.db.system(async (sql) => {
    const vehicles = await sql.query<Row>(`SELECT id, org_id, registration_no FROM fleet.vehicles WHERE status <> 'REMOVED' AND ($1::uuid IS NULL OR org_id = $1)`, [orgId]);
    let upserted = 0;
    let unavailable = false;
    for (const v of vehicles) {
      const list = await S.adapters.enforcement.challans(v.registration_no);
      if (!list) { unavailable = true; continue; }
      for (const c of list) {
        // Attribute to the trip/driver that had the truck at that moment.
        const trip = await sql.maybe<Row>(`SELECT id, ref, driver_id FROM exec.trips WHERE vehicle_id = $1 AND coalesce(started_at, planned_pickup_at) <= $2 AND coalesce(delivered_at, planned_delivery_at + interval '1 day', now()) >= $2 ORDER BY planned_pickup_at DESC LIMIT 1`, [v.id, c.issuedAt]);
        const driver = trip ? await sql.maybe<Row>(`SELECT name FROM fleet.drivers WHERE id = $1`, [trip.driver_id]) : null;
        const r = await sql.maybe<{ inserted: boolean }>(
          `INSERT INTO compliance.challans (org_id, vehicle_id, challan_no, offence, section, amount_minor, issued_at, place, state, status, driver_id, trip_id, attribution, synced_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
           ON CONFLICT (challan_no) DO UPDATE SET status = CASE WHEN compliance.challans.status IN ('CONTESTED','DISMISSED') THEN compliance.challans.status ELSE EXCLUDED.status END, synced_at = now()
           RETURNING (xmax = 0) AS inserted`,
          [v.org_id, v.id, c.challanNo, c.offence, c.section, c.amountMinor, c.issuedAt, c.place, c.state, c.status, trip?.driver_id ?? null, trip?.id ?? null, trip ? `On trip ${trip.ref}${driver ? ` · driver ${driver.name}` : ''}` : 'No trip at that time — truck was idle or with another operator'],
        );
        if (r?.inserted) {
          upserted++;
          if (c.status === 'PENDING') await notifyOrg(sql, v.org_id, { template: 'challan.new', title: `New e-challan: ${v.registration_no}`, body: `${c.offence} · ₹${Math.round(c.amountMinor / 100).toLocaleString('en-IN')} · ${c.place}`, severity: 'WARNING', link: '/compliance' }, ['OWNER', 'ADMIN', 'FINANCE']);
        }
      }
    }
    return { vehicles: vehicles.length, upserted, unavailable };
  });
}

export async function actOnChallan(sql: Sql, actor: Actor, id: string, b: { action: 'PAY' | 'CONTEST' | 'RECOVER_FROM_DRIVER'; paidRef?: string; note?: string }) {
  const c = await sql.maybe<Row>(`SELECT * FROM compliance.challans WHERE id = $1`, [id]);
  if (!c) throw notFound('Challan');
  if (b.action === 'PAY') {
    if (!b.paidRef) throw badRequest('PAID_REF_REQUIRED', 'Enter the payment reference from the e-challan portal');
    await sql.query(`UPDATE compliance.challans SET status = 'PAID', paid_ref = $2, paid_at = now() WHERE id = $1`, [id, b.paidRef]);
  } else if (b.action === 'CONTEST') {
    await sql.query(`UPDATE compliance.challans SET status = 'CONTESTED' WHERE id = $1`, [id]);
  } else {
    if (!c.driver_id) throw badRequest('NO_DRIVER', 'This challan is not linked to a driver');
    await sql.query(`UPDATE compliance.challans SET recover_from_driver = true WHERE id = $1`, [id]);
  }
  await audit(sql, actor, { action: `challan.${b.action.toLowerCase()}`, entityType: 'challan', entityId: id, data: { note: b.note ?? null } });
  return { ok: true };
}

// ---------------------------------------------------------------- driver "show papers"
export async function driverPapers(sql: Sql, driverId: string) {
  const trip = await sql.maybe<Row>(`SELECT * FROM exec.trips WHERE driver_id = $1 AND state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK') ORDER BY planned_pickup_at LIMIT 1`, [driverId]);
  const driverCreds = await sql.query<Row>(`SELECT DISTINCT ON (type) type, valid_to, status, number_masked, verification_tier FROM trust.credentials WHERE subject_id = $1 ORDER BY type, created_at DESC`, [driverId]);
  if (!trip) return { trip: null, items: [], driver: driverCreds.map((c) => ({ type: c.type, ...credStatus(c) })) };
  const list = await checklist(sql, trip.shipment_id, trip.id);
  const ewb = await sql.maybe<Row>(`SELECT ewb_number, valid_until, status FROM compliance.eway_bills WHERE trip_id = $1`, [trip.id]);
  const vehicle = await sql.one<Row>(`SELECT registration_no FROM fleet.vehicles WHERE id = $1`, [trip.vehicle_id]);
  const show = list.items.filter((i) => ['TRIP', 'TAX', 'VEHICLE', 'DRIVER', 'CARGO', 'PERMIT'].includes(i.category) && i.need !== 'RECOMMENDED');
  return {
    trip: { id: trip.id, ref: trip.ref, lr: `LR ${trip.ref}`, vehicle: vehicle.registration_no, ewb: ewb ? { number: ewb.ewb_number, validUntil: ewb.valid_until, status: ewb.status } : null, hazmat: list.summary.hazmat },
    items: show.map((i) => ({ code: i.code, label: i.label, status: i.status, detail: i.detail, validUntil: i.validUntil, generator: i.generator })),
    shipmentId: trip.shipment_id,
  };
}
