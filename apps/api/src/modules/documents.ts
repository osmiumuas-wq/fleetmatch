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

// ---------------------------------------------------------------- generic paperwork renderer
// Every generated paperwork PDF (challan, declarations, TREM card, VGM, EIR, packing list…) is described as
// data and drawn by one renderer, so layout fixes apply everywhere at once.
export interface GenericSection {
  heading?: string;
  rows?: Array<[string, string]>;
  table?: { columns: string[]; widths: number[]; rows: string[][] };
  text?: string;
  banner?: { text: string; fill: string };
  signatures?: string[];
}

export function renderGeneric(spec: { title: string; subtitle: string; sections: GenericSection[]; footer: string }): Promise<Buffer> {
  return render((doc) => {
    header(doc, spec.title, spec.subtitle);
    for (const s of spec.sections) {
      if (doc.y > doc.page.height - 140) doc.addPage();
      if (s.banner) {
        const y = doc.y;
        doc.rect(40, y, 515, 34).fill(s.banner.fill);
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text(s.banner.text, 50, y + 11, { width: 495 });
        doc.y = y + 44;
      }
      if (s.heading) {
        doc.moveDown(0.4);
        doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#0f172a').text(s.heading, 40);
        doc.moveTo(40, doc.y + 2).lineTo(555, doc.y + 2).strokeColor('#e2e8f0').stroke();
        doc.moveDown(0.5);
      }
      if (s.rows) kv(doc, s.rows);
      if (s.table) {
        const { columns, widths, rows } = s.table;
        const draw = (cells: string[], bold: boolean) => {
          const y = doc.y;
          let x = 40;
          let h = 0;
          cells.forEach((c, i) => {
            doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor(bold ? '#475569' : '#0f172a');
            const w = widths[i] ?? 80;
            h = Math.max(h, doc.heightOfString(c || '—', { width: w - 6 }));
            doc.text(c || '—', x, y, { width: w - 6 });
            x += w;
          });
          doc.y = y + h + 4;
        };
        draw(columns, true);
        for (const r of rows) {
          if (doc.y > doc.page.height - 100) doc.addPage();
          draw(r, false);
        }
        doc.moveDown(0.4);
      }
      if (s.text) {
        doc.font('Helvetica').fontSize(8.8).fillColor('#334155').text(s.text, 40, doc.y, { width: 515 });
        doc.moveDown(0.6);
      }
      if (s.signatures) {
        doc.moveDown(1.6);
        const y = doc.y;
        const w = 515 / s.signatures.length;
        s.signatures.forEach((sig, i) => {
          doc.moveTo(40 + i * w, y).lineTo(40 + i * w + w - 20, y).strokeColor('#94a3b8').stroke();
          doc.font('Helvetica').fontSize(8).fillColor('#64748b').text(sig, 40 + i * w, y + 4, { width: w - 20 });
        });
        doc.y = y + 24;
      }
    }
    footer(doc, spec.footer);
  });
}

export const pdfMoney = money;
