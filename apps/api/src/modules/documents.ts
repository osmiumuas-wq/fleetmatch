// Role-scoped PDF documents (pdfkit): consignment note (LR) per commercial leg, POD receipt, GST invoices.
// Each party's copy shows only its own commercial terms (P7); the driver copy shows "As agreed".

import PDFDocument from 'pdfkit';
import { formatMoney } from '@fleetmatch/shared';
import { notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { S } from '../platform/services.ts';

function render(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: 'FleetMatch document', Producer: 'FleetMatch Ω' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    build(doc);
    doc.end();
  });
}

// pdfkit's built-in Helvetica has no ₹ glyph; use "Rs." in PDFs.
const money = (m: number | null | undefined) => (m === null || m === undefined ? '—' : formatMoney(m, 'INR', { decimals: true }).replace('₹', 'Rs. '));

function header(doc: PDFKit.PDFDocument, title: string, subtitle: string) {
  doc.rect(0, 0, doc.page.width, 70).fill('#0f172a');
  doc.fill('#ffffff').fontSize(18).font('Helvetica-Bold').text('FleetMatch', 40, 22, { continued: true }).font('Helvetica').fillColor('#38bdf8').text(' Ω');
  doc.fillColor('#cbd5e1').fontSize(9).text('FleetMatch Logistics Technologies Pvt Ltd · GSTIN 29AAICF1234M1Z5', 40, 46);
  doc.fillColor('#0f172a').fontSize(16).font('Helvetica-Bold').text(title, 40, 90);
  doc.fontSize(9).font('Helvetica').fillColor('#475569').text(subtitle, 40, 112);
  doc.moveDown(1.5);
}

function kv(doc: PDFKit.PDFDocument, rows: Array<[string, string]>, x = 40, width = 515) {
  for (const [k, v] of rows) {
    const y = doc.y;
    doc.fontSize(9).fillColor('#64748b').font('Helvetica').text(k, x, y, { width: 150 });
    doc.fillColor('#0f172a').font('Helvetica-Bold').text(v || '—', x + 155, y, { width: width - 155 });
    doc.moveDown(0.35);
  }
}

function footer(doc: PDFKit.PDFDocument, note: string) {
  doc.fontSize(7.5).fillColor('#94a3b8').font('Helvetica').text(note, 40, doc.page.height - 60, { width: 515 });
}

export async function renderTripDocument(actor: Actor, tripId: string, kind: 'lr' | 'pod' | 'invoice', invoiceId: string | null): Promise<Buffer> {
  const d = await S.db.system(async (sql) => {
    const t = await sql.maybe<Record<string, any>>(`SELECT * FROM exec.trips WHERE id = $1`, [tripId]);
    if (!t) throw notFound('Trip');
    const ship = await sql.one<Record<string, any>>(`SELECT * FROM freight.shipments WHERE id = $1`, [t.shipment_id]);
    const shipper = await sql.one<Record<string, any>>(`SELECT name, gstin, city FROM core.orgs WHERE id = $1`, [t.shipper_org_id]);
    const carrier = await sql.one<Record<string, any>>(`SELECT name, gstin, city FROM core.orgs WHERE id = $1`, [t.carrier_org_id]);
    const vehicle = await sql.one<Record<string, any>>(`SELECT registration_no, vehicle_class FROM fleet.vehicles WHERE id = $1`, [t.vehicle_id]);
    const driver = await sql.one<Record<string, any>>(`SELECT name FROM fleet.drivers WHERE id = $1`, [t.driver_id]);
    const ewb = await sql.maybe<Record<string, any>>(`SELECT ewb_number, valid_until FROM compliance.eway_bills WHERE trip_id = $1`, [tripId]);
    const envs = await sql.query<Record<string, any>>(`SELECT * FROM freight.envelopes WHERE trip_id = $1`, [tripId]);
    const lastEvidence = await sql.maybe<Record<string, any>>(`SELECT entry_hash, grade, event_type, received_at FROM exec.evidence WHERE trip_id = $1 ORDER BY received_at DESC LIMIT 1`, [tripId]);
    const invoice = invoiceId ? await sql.maybe<Record<string, any>>(`SELECT * FROM ledger.invoices WHERE id = $1 AND trip_id = $2`, [invoiceId, tripId]) : null;
    return { t, ship, shipper, carrier, vehicle, driver, ewb, envs, lastEvidence, invoice };
  });
  const { t, ship, shipper, carrier, vehicle, driver, ewb, envs } = d;
  const isShipper = actor.orgId === t.shipper_org_id;
  const isCarrier = actor.orgId === t.carrier_org_id && actor.role !== 'DRIVER';
  const leg = actor.isPlatform ? null : isShipper ? envs.find((e) => e.leg === 'SHIPPER_PLATFORM') : isCarrier ? envs.find((e) => e.leg === 'PLATFORM_CARRIER') : null;

  if (kind === 'lr') {
    return render((doc) => {
      header(doc, `Consignment Note (LR) ${t.ref}`, `${isShipper ? 'Consignor copy' : isCarrier ? 'Transporter copy' : actor.isPlatform ? 'Platform copy' : 'Driver copy'} · issued ${new Date(t.created_at).toUTCString()}`);
      kv(doc, [
        ['Consignor', `${shipper.name}${shipper.gstin ? ` · GSTIN ${shipper.gstin}` : ''}`],
        ['From', `${t.load.origin.name}${t.load.origin.address ? `, ${t.load.origin.address}` : ''}`],
        ['Consignee', `${ship.consignee?.name ?? '—'}${ship.consignee?.gstin ? ` · GSTIN ${ship.consignee.gstin}` : ''}`],
        ['To', `${t.load.destination.name}${t.load.destination.address ? `, ${t.load.destination.address}` : ''}`],
        ['Transporter', `${carrier.name}${carrier.gstin ? ` · GSTIN ${carrier.gstin}` : ''}`],
        ['Vehicle / driver', `${vehicle.registration_no} (${t.load.vehicleLabel ?? vehicle.vehicle_class}) · ${driver.name}`],
        ['Goods', `${ship.commodity ?? ship.cargo_type}${ship.packages ? ` · ${ship.packages} packages` : ''} · ${ship.weight_kg} kg${ship.hsn_code ? ` · HSN ${ship.hsn_code}` : ''}`],
        ['Declared value', money(Number(ship.cargo_value_minor))],
        ['E-way bill', ewb?.ewb_number ? `${ewb.ewb_number}${ewb.valid_until ? ` · valid until ${new Date(ewb.valid_until).toUTCString()}` : ''}` : t.load.ewbRequired ? 'Pending' : 'Not required (value ≤ Rs. 50,000)'],
        ['Freight', leg ? `${money(Number(leg.amount_minor))} + GST (${leg.gst_regime.replace(/_/g, ' ')})` : 'As agreed'],
        ['GST payable by', leg?.gst_regime === 'GTA_RCM_5' ? 'Recipient under reverse charge' : 'Transporter (forward charge)'],
      ]);
      doc.moveDown(1);
      doc.fontSize(8.5).fillColor('#334155').text('Goods Transport Agency declaration: the GTA is exempt from e-invoice (IRN) generation under CGST Rule 48(4); this consignment note carries the particulars required by Rule 54(3). Each party copy shows only that party\'s commercial terms.', { width: 515 });
      footer(doc, `Evidence chain head: ${d.lastEvidence?.entry_hash ?? 'n/a'} · Verify at FleetMatch with trip ${t.ref}.`);
    });
  }

  if (kind === 'pod') {
    return render((doc) => {
      header(doc, `Proof of Delivery ${t.ref}`, `Status ${t.state} · evidence grade ${t.pod_grade ?? 'pending'}`);
      const o = t.delivery_outcome ?? {};
      kv(doc, [
        ['Lane', `${t.load.origin.name} → ${t.load.destination.name} (${t.distance_km} km)`],
        ['Vehicle', vehicle.registration_no],
        ['Delivered at', t.delivered_at ? new Date(t.delivered_at).toUTCString() : 'Awaiting confirmation'],
        ['Outcome', `${o.outcome ?? '—'}${o.shortPackages ? ` · short ${o.shortPackages}` : ''}${o.damagedPackages ? ` · damaged ${o.damagedPackages}` : ''}`],
        ['Received by', o.receiverName ?? ship.consignee?.name ?? '—'],
        ['Method', t.pod_method ?? '—'],
        ['Remarks', o.remarks ?? '—'],
        ['Evidence chain head', d.lastEvidence?.entry_hash ?? '—'],
      ]);
      footer(doc, 'E5 = consignee co-signed with a one-time dock PIN or the driver-hosted offline code; E3 = signed paper LR captured by the driver. Evidence is append-only and SHA-256 hash-chained.');
    });
  }

  const inv = d.invoice;
  if (!inv) throw notFound('Invoice');
  if (!actor.isPlatform && inv.issuer_org_id !== actor.orgId && inv.recipient_org_id !== actor.orgId) throw notFound('Invoice');
  return render((doc) => {
    header(doc, `${inv.kind === 'CREDIT_NOTE' ? 'Credit Note' : inv.kind === 'DEBIT_NOTE' ? 'Debit Note' : 'Tax Invoice'} ${inv.number}`, `Issued ${new Date(inv.issued_at).toUTCString()} · trip ${t.ref} · place of supply ${inv.place_of_supply ?? '—'}`);
    kv(doc, [
      ['Supplier', inv.issuer_org_id === t.shipper_org_id ? shipper.name : inv.issuer_org_id === t.carrier_org_id ? carrier.name : 'FleetMatch Logistics Technologies Pvt Ltd'],
      ['Recipient', inv.recipient_org_id === t.shipper_org_id ? shipper.name : inv.recipient_org_id === t.carrier_org_id ? carrier.name : 'FleetMatch Logistics Technologies Pvt Ltd'],
      ['SAC', '996511 — road transport of goods'],
      ['Taxable value', money(Number(inv.taxable_minor))],
      ['GST mode', `${inv.gst_regime}${inv.reverse_charge ? ' (reverse charge — recipient pays)' : ''}`],
      ['IGST / CGST / SGST', `${money(Number(inv.igst_minor))} / ${money(Number(inv.cgst_minor))} / ${money(Number(inv.sgst_minor))}`],
      ['Invoice total', money(Number(inv.total_minor))],
      ['TDS', inv.tds_section ? `${inv.tds_section} · ${money(Number(inv.tds_minor))}` : '—'],
      ['e-Invoice (IRN)', inv.irn_exempt ? 'Exempt — GTA (CGST Rule 48(4))' : 'IRN required'],
      ['Tax rule snapshot', inv.tax_snapshot_code ?? '—'],
    ]);
    doc.moveDown(0.8);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text('Lines');
    for (const l of inv.lines ?? []) doc.font('Helvetica').fontSize(9).fillColor('#334155').text(`• ${l.description} — ${money(l.amountMinor)}`);
    footer(doc, 'Computer-generated document. Amounts in Indian Rupees. Retained for 72 months under CGST Act s.36.');
  });
}
