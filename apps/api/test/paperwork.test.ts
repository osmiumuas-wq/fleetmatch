// Paperwork, FASTag & tolls, EXIM port jobs and e-challans: rules, validation, isolation and money.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TARIFF, delhiEccMinor, dndCharge, estimateTolls, ewbValidityDays, iso6346CheckDigit, isOdc, requiredDocuments, tollCategoryFor, tollFlags, validContainerNumber } from '@fleetmatch/shared';
import { S } from '../src/platform/services.ts';
import { recordTollDebit, scanTollCrossings } from '../src/modules/tolls.ts';
import { syncChallans } from '../src/modules/paperwork.ts';
import { bookOpenTender, carrierWithFleet, platformAdmin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

const codes = (ctx: Parameters<typeof requiredDocuments>[0]) => requiredDocuments(ctx).filter((d) => d.need === 'MANDATORY').map((d) => d.code);
const base = { cargoType: 'GENERAL', cargoValueMinor: 10_000_000, tempControlled: false, interstate: true, supplyType: 'SALE' as const, insured: false, entersDelhi: false };

describe('paperwork rules engine', () => {
  it('requires an e-way bill above ₹50,000 and a delivery challan instead of an invoice for stock transfers', () => {
    expect(codes(base)).toContain('EWAY_BILL');
    expect(codes({ ...base, cargoValueMinor: 4_000_000 })).not.toContain('EWAY_BILL');
    const st = codes({ ...base, supplyType: 'STOCK_TRANSFER' });
    expect(st).toContain('DELIVERY_CHALLAN');
    expect(st).not.toContain('TAX_INVOICE');
    expect(codes({ ...base, cargoValueMinor: 1_000_000, supplyType: 'JOB_WORK' })).toContain('EWAY_BILL');
  });
  it('dangerous goods need a TREM card, SDS, placards and a trained driver; class 2 also needs PESO', () => {
    const c = codes({ ...base, hazmatClass: '2.1', unNumber: '1075' });
    for (const x of ['TREM_CARD', 'SDS', 'HAZCHEM_PLACARD', 'DRIVER_HAZMAT', 'PESO_LICENCE']) expect(c).toContain(x);
    expect(codes({ ...base, hazmatClass: '3' })).not.toContain('PESO_LICENCE');
  });
  it('over-dimensional cargo needs a permit, an escort and the 20 km/day e-way bill rate', () => {
    expect(isOdc({ widthM: 2.5, heightM: 3.7, lengthM: 11 })).toBe(false);
    expect(isOdc({ widthM: 3.2 })).toBe(true);
    expect(codes({ ...base, dims: { lengthM: 15 } })).toEqual(expect.arrayContaining(['ODC_PERMIT', 'ODC_ESCORT']));
    expect(ewbValidityDays(410)).toBe(3);
    expect(ewbValidityDays(410, true)).toBe(21);
  });
  it('EXIM exports need the shipping bill, VGM, Form 13 and EIR; imports need BE, duty and DO', () => {
    const e = codes({ ...base, exim: { direction: 'EXPORT', ftaClaim: true } });
    for (const x of ['IEC', 'SHIPPING_BILL', 'VGM', 'GATE_IN_FORM13', 'EIR', 'CERT_OF_ORIGIN', 'BILL_OF_LADING']) expect(e).toContain(x);
    const i = codes({ ...base, exim: { direction: 'IMPORT' } });
    for (const x of ['BILL_OF_ENTRY', 'DUTY_CHALLAN', 'DELIVERY_ORDER']) expect(i).toContain(x);
    expect(i).not.toContain('VGM');
  });
  it('food needs an FSSAI transporter, pharma a licensed buyer, Delhi entry the ECC', () => {
    expect(codes({ ...base, cargoType: 'PERISHABLE', tempControlled: true })).toEqual(expect.arrayContaining(['FSSAI_TRANSPORT', 'TEMP_LOG']));
    expect(codes({ ...base, cargoType: 'PHARMA' })).toContain('DRUG_LICENCE');
    expect(codes({ ...base, entersDelhi: true, vehicle: { axles: 3, gvwKg: 25000 } })).toContain('DELHI_ECC');
    expect(delhiEccMinor(3, 25000)).toBeGreaterThan(delhiEccMinor(2, 7000));
  });
});

describe('container numbers and detention/demurrage', () => {
  it('validates the ISO 6346 check digit', () => {
    expect(validContainerNumber('CSQU3054383')).toBe(true);
    expect(validContainerNumber('CSQU3054384')).toBe(false);
    expect(validContainerNumber('csqu 305438-3')).toBe(true);
    expect(iso6346CheckDigit('CSQU305438')).toBe(3);
  });
  it('charges nothing inside free time and slab rates after it (calendar days, 40 ft rate)', () => {
    const start = '2026-11-01T10:00:00Z';
    expect(dndCharge(DEFAULT_TARIFF.detention, 40, start, '2026-11-07T09:00:00Z').amountMinor).toBe(0);
    const c = dndCharge(DEFAULT_TARIFF.detention, 40, start, '2026-11-16T09:00:00Z');
    // Days 8–14 at slab 1 (7 days) + days 15–16 at slab 2 (2 days).
    expect(c.chargeableDays).toBe(9);
    expect(c.amountMinor).toBe(7 * 3_000_00 + 2 * 6_000_00);
    expect(c.freeUntil!.startsWith('2026-11-07')).toBe(true);
  });
});

describe('tolls', () => {
  it('maps vehicles to NH fee categories and estimates corridor plazas', () => {
    expect(tollCategoryFor(2, 7000)).toBe('LCV');
    expect(tollCategoryFor(2, 16000)).toBe('BUS_TRUCK');
    expect(tollCategoryFor(3, 25000)).toBe('THREE_AXLE');
    expect(tollCategoryFor(5, 40000)).toBe('HCM');
    const e = estimateTolls({ lat: 13.08, lon: 80.27 }, { lat: 12.97, lon: 77.59 }, 2, 16000);
    expect(e.plazas.length).toBeGreaterThan(2);
    expect(e.plazas.map((p) => p.name)).not.toContain('Nelamangala'); // beyond the destination
    expect(e.totalMinor).toBe(e.plazas.reduce((s, p) => s + p.amountMinor, 0));
  });
  it('flags a higher charged class, a double charge and a debit while the truck was elsewhere', () => {
    const h = [{ id: 'a', plazaCode: 'TP-KGI', amountMinor: 32_000, chargedCategory: 'BUS_TRUCK' as const, txnAt: '2026-11-10T10:00:00Z', onTrip: true }];
    expect(tollFlags({ id: 'b', plazaCode: 'TP-KGI', amountMinor: 32_000, chargedCategory: 'BUS_TRUCK', txnAt: '2026-11-10T10:05:00Z', onTrip: true }, 'BUS_TRUCK', h)).toContain('DUPLICATE_CHARGE');
    expect(tollFlags({ id: 'c', plazaCode: 'TP-ATB', amountMinor: 50_000, chargedCategory: 'HCM', txnAt: '2026-11-10T12:00:00Z', onTrip: true }, 'BUS_TRUCK', [])).toContain('CLASS_MISMATCH');
    expect(tollFlags({ id: 'd', plazaCode: 'TP-PNP', amountMinor: 50_000, chargedCategory: 'BUS_TRUCK', txnAt: '2026-11-10T12:00:00Z', onTrip: true, vehiclePosAt: { lat: 12.9, lon: 77.6 } }, 'BUS_TRUCK', [])).toContain('VEHICLE_ELSEWHERE');
  });

  it('links a FASTag, debits it per plaza (idempotent), flags anomalies, disputes and recharges', async () => {
    const c = await carrierWithFleet({ trucks: 1 });
    const vehicleId = c.vehicles[0]!;
    const bad = await c.api.post('/api/v1/tolls/accounts', { vehicleId, issuer: 'HDFC Bank', tagId: 'not-a-tag-id-000000' });
    expect(bad.status).toBe(400);
    const link = await c.api.post('/api/v1/tolls/accounts', { vehicleId, issuer: 'HDFC Bank', tagId: '34161FA820328E4002B3C1D0', balanceMinor: 1_000_00 });
    expect(link.status).toBe(201);
    await S.db.system(async (sql) => {
      const a = await recordTollDebit(sql, { vehicleId, plazaCode: 'TP-KGI', txnAt: new Date(Date.now() - 3_600_000).toISOString(), readerRef: `t-${vehicleId}-1` });
      const again = await recordTollDebit(sql, { vehicleId, plazaCode: 'TP-KGI', txnAt: new Date(Date.now() - 3_600_000).toISOString(), readerRef: `t-${vehicleId}-1` });
      expect(again.duplicate).toBe(true);
      expect(a.flags).toContain('OFF_TRIP');
      const dup = await recordTollDebit(sql, { vehicleId, plazaCode: 'TP-KGI', txnAt: new Date(Date.now() - 3_500_000).toISOString(), readerRef: `t-${vehicleId}-2` });
      expect(dup.flags).toContain('DUPLICATE_CHARGE');
    });
    const ov = await c.api.get('/api/v1/tolls');
    expect(ov.body.txns).toHaveLength(2);
    const acct = ov.body.accounts[0];
    expect(Number(acct.balance_minor)).toBeLessThan(1_000_00);
    const flagged = ov.body.txns.find((t: { flags: string[] }) => t.flags.includes('DUPLICATE_CHARGE'));
    const d = await c.api.post(`/api/v1/tolls/transactions/${flagged.id}/dispute`, { reason: 'Charged twice within minutes' });
    expect(d.body.disputeRef).toMatch(/^CB-/);
    expect((await c.api.post(`/api/v1/tolls/transactions/${flagged.id}/dispute`, { reason: 'again please' })).status).toBe(409);
    const r = await c.api.post(`/api/v1/tolls/accounts/${acct.id}/recharge`, { amountMinor: 2_000_00 });
    expect(r.body.balanceMinor).toBe(Number(acct.balance_minor) + 2_000_00);
    // Another carrier cannot see or recharge it.
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.get('/api/v1/tolls')).body.accounts).toHaveLength(0);
    expect((await other.api.post(`/api/v1/tolls/accounts/${acct.id}/recharge`, { amountMinor: 2_000_00 })).status).toBe(404);
    await scanTollCrossings();
  });
});

describe('EXIM jobs', () => {
  it('creates a job with its document set, validates containers and VGM, and isolates it to owner + CHA', async () => {
    const shipper = await signup('SHIPPER');
    const cha = await signup('PARTNER', 'Test Customs Brokers');
    const stranger = await signup('SHIPPER');
    const job = await shipper.api.post('/api/v1/exim/jobs', { direction: 'EXPORT', portCode: 'INNSA1', etd: new Date(Date.now() + 48 * 3_600_000).toISOString(), commodity: 'Auto parts', cargoType: 'AUTO_PARTS', chaOrgId: cha.orgId });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    const detail = await shipper.api.get(`/api/v1/exim/jobs/${job.body.id}`);
    expect(detail.body.documents.map((d: { doc_type: string }) => d.doc_type)).toEqual(expect.arrayContaining(['SHIPPING_BILL', 'VGM', 'EIR', 'GATE_IN_FORM13']));
    expect(detail.body.cutoffs.map((c: { key: string }) => c.key)).toEqual(expect.arrayContaining(['vgmCutoff', 'gateCutoff']));
    expect((await shipper.api.post(`/api/v1/exim/jobs/${job.body.id}/containers`, { containerNo: 'CSQU3054384', isoType: '22G1' })).body.error.code).toBe('INVALID_CONTAINER_NUMBER');
    const c = await shipper.api.post(`/api/v1/exim/jobs/${job.body.id}/containers`, { containerNo: 'CSQU3054383', isoType: '22G1' });
    expect(c.status).toBe(201);
    expect((await shipper.api.post(`/api/v1/exim/containers/${c.body.id}/vgm`, { method: 2, cargoKg: 40_000, signatory: 'A Person' })).body.error.code).toBe('VGM_OVER_MAX_GROSS');
    const v = await shipper.api.post(`/api/v1/exim/containers/${c.body.id}/vgm`, { method: 2, cargoKg: 18_000, signatory: 'A Person' });
    expect(v.body.vgmKg).toBe(18_000 + 2_200);
    const pdf = await shipper.api.raw('GET', `/api/v1/exim/containers/${c.body.id}/documents/VGM`);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    // CHA works the job; a stranger sees nothing.
    expect((await cha.api.get('/api/v1/exim/jobs')).body.map((j: { id: string }) => j.id)).toContain(job.body.id);
    expect((await cha.api.post(`/api/v1/exim/jobs/${job.body.id}/events`, { containerId: c.body.id, event: 'GATE_IN_PORT', location: 'JNPA gate' })).status).toBe(201);
    expect((await stranger.api.get(`/api/v1/exim/jobs/${job.body.id}`)).status).toBe(404);
    expect((await stranger.api.get('/api/v1/exim/jobs')).body).toHaveLength(0);
    // Milestones drive document status and the demurrage clock; future milestones are refused.
    const after = await shipper.api.get(`/api/v1/exim/jobs/${job.body.id}`);
    expect(after.body.documents.find((d: { doc_type: string }) => d.doc_type === 'GATE_IN_FORM13').status).toBe('ISSUED');
    expect(after.body.containers[0].clocks.demurrage.running).toBe(true);
    expect((await shipper.api.post(`/api/v1/exim/jobs/${job.body.id}/events`, { event: 'SAILED', at: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(400);
  });
});

describe('load paperwork & e-challans', () => {
  it('builds a checklist for a booked load, generates documents for parties only, and records uploads', async () => {
    const shipper = await signup('SHIPPER');
    const { shipmentId } = await bookOpenTender(shipper);
    const ck = await shipper.api.get(`/api/v1/shipments/${shipmentId}/paperwork`);
    expect(ck.status).toBe(200);
    expect(ck.body.items.find((i: { code: string }) => i.code === 'LR').status).toBe('PENDING');
    const upd = await shipper.api.put(`/api/v1/shipments/${shipmentId}/paperwork`, { supplyType: 'STOCK_TRANSFER', dims: { widthM: 3.4 } });
    expect(upd.body.summary.odc).toBe(true);
    expect(upd.body.items.map((i: { code: string }) => i.code)).toEqual(expect.arrayContaining(['DELIVERY_CHALLAN', 'ODC_PERMIT']));
    const pdf = await shipper.api.raw('GET', `/api/v1/shipments/${shipmentId}/paperwork/generate/DELIVERY_CHALLAN`);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((await shipper.api.get(`/api/v1/shipments/${shipmentId}/paperwork/generate/VEHICLE_RC`)).status).toBe(400);
    const stranger = await signup('SHIPPER');
    expect((await stranger.api.get(`/api/v1/shipments/${shipmentId}/paperwork`)).status).toBe(404);
    const up = await shipper.api.post(`/api/v1/shipments/${shipmentId}/paperwork/documents`, { code: 'GATE_PASS', number: 'GP-7781' });
    expect(up.status).toBe(201);
  });

  it('syncs e-challans, attributes them, and lets the fleet pay or contest', async () => {
    const c = await carrierWithFleet({ trucks: 3 });
    await syncChallans(c.orgId);
    const list = await c.api.get('/api/v1/challans');
    expect(list.status).toBe(200);
    const pending = list.body.challans.find((x: { status: string }) => x.status === 'PENDING');
    if (pending) {
      expect((await c.api.post(`/api/v1/challans/${pending.id}/action`, { action: 'PAY' })).status).toBe(400);
      expect((await c.api.post(`/api/v1/challans/${pending.id}/action`, { action: 'PAY', paidRef: 'ECH-PAY-1' })).status).toBe(200);
    }
    // Re-sync is idempotent.
    await syncChallans(c.orgId);
    expect((await c.api.get('/api/v1/challans')).body.challans.length).toBe(list.body.challans.length);
  });

  it('only operations can edit the regulatory register; everyone can read it', async () => {
    const ops = await platformAdmin();
    const shipper = await signup('SHIPPER');
    const body = { code: 'TEST-RULE', title: 'A test regulation update', authority: 'Test authority', areas: ['TEST'], status: 'PROPOSED', summary: 'Summary of the test rule', impact: 'No impact' };
    expect((await shipper.api.put('/api/v1/regulatory', body)).status).toBe(403);
    expect((await ops.put('/api/v1/regulatory', body)).status).toBe(200);
    expect((await shipper.api.get('/api/v1/regulatory')).body.some((r: { code: string }) => r.code === 'TEST-RULE')).toBe(true);
  });
});
