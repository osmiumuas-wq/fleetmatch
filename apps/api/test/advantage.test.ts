// Cold-chain monitoring, shipper RFQs that award into contracts, carrier QuickPay and driver voice intents.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bidFeedback, coldChainSummary, excursions, meanKineticTemp, parseVoiceIntent, quickPayQuote, rankBids, timeInRange } from '@fleetmatch/shared';
import { S } from '../src/platform/services.ts';
import { ACC, postEntry } from '../src/modules/ledger.ts';
import { bookOpenTender, carrierWithFleet, driverLogin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

const t0 = Date.parse('2026-11-10T00:00:00Z');
const series = (temps: number[], everyMin = 5) => temps.map((tempC, i) => ({ at: t0 + i * everyMin * 60_000, tempC }));

describe('cold-chain maths', () => {
  it('finds excursions and only calls a breach past the 15-minute tolerance', () => {
    const brief = excursions(series([5, 5, 9, 9, 5, 5]), 2, 8, 15, t0 + 3_600_000); // 10 minutes warm
    expect(brief).toHaveLength(1);
    expect(brief[0]).toMatchObject({ kind: 'HIGH', minutes: 10, peakC: 9, breach: false, ongoing: false });
    const long = excursions(series([5, 10, 11, 12, 10, 9, 5]), 2, 8, 15, t0 + 3_600_000); // 25 minutes warm
    expect(long[0]).toMatchObject({ minutes: 25, peakC: 12, breach: true });
    const cold = excursions(series([5, 1, 0, 5]), 2, 8);
    expect(cold[0]!.kind).toBe('LOW');
    expect(coldChainSummary(series([5, 5, 5]), 2, 8).verdict).toBe('PASS');
    expect(coldChainSummary(series([5, 9, 5]), 2, 8).verdict).toBe('WATCH');
    expect(coldChainSummary(series([5, 10, 11, 12, 10, 9, 5]), 2, 8).verdict).toBe('FAIL');
    expect(coldChainSummary([], 2, 8).verdict).toBe('NO_DATA');
  });
  it('weights time in range by interval and computes mean kinetic temperature above the plain average', () => {
    expect(timeInRange(series([5, 5, 9, 5]), 2, 8)).toBeCloseTo(66.7, 1);
    const mkt = meanKineticTemp(series([2, 8, 2, 8]))!;
    expect(mkt).toBeGreaterThan(5);
    expect(mkt).toBeLessThan(6);
    expect(meanKineticTemp(series([5, 5]))).toBe(5);
  });
});

describe('procurement maths', () => {
  it('ranks bids on price, reliability and capacity, not price alone', () => {
    const r = rankBids([
      { carrierOrgId: 'cheap-unreliable', rateMinor: 95_000, capacityPerMonth: 2, trustScore: 30, onTimePct: 50 },
      { carrierOrgId: 'solid', rateMinor: 100_000, capacityPerMonth: 12, trustScore: 90, onTimePct: 96 },
    ], 10);
    expect(r[0]!.carrierOrgId).toBe('solid');
    expect(r.find((b) => b.carrierOrgId === 'cheap-unreliable')!.priceRank).toBe(1);
    expect(r[0]!.aboveLowestPct).toBeCloseTo(5.3, 1);
    expect(bidFeedback(100, [90, 100, 120])).toEqual({ rank: 2, of: 3 });
  });
  it('prices QuickPay by how long the carrier would otherwise wait', () => {
    expect(quickPayQuote(10_000_000, 'PA_ESCROW', 1)).toEqual({ rateBps: 25, feeMinor: 25_000, receiveMinor: 9_975_000 });
    expect(quickPayQuote(10_000_000, 'OFF_ESCROW_UTR', 30).rateBps).toBe(150);
    expect(quickPayQuote(10_000_000, 'OFF_ESCROW_UTR', 2).rateBps).toBe(50); // floor
    expect(quickPayQuote(10_000_000, 'OFF_ESCROW_UTR', 90).rateBps).toBe(300); // cap
    expect(quickPayQuote(100_000, 'PA_ESCROW', 1).feeMinor).toBe(2_500); // ₹25 minimum
  });
});

describe('voice intents', () => {
  it('understands English, Hindi and Tamil, and puts SOS first', () => {
    expect(parseVoiceIntent('I am hungry, where is food')).toBe('FOOD');
    expect(parseVoiceIntent('खाना कहाँ मिलेगा')).toBe('FOOD');
    expect(parseVoiceIntent('சாப்பாடு எங்கே')).toBe('FOOD');
    expect(parseVoiceIntent('diesel pump')).toBe('FUEL');
    expect(parseVoiceIntent('help accident food')).toBe('SOS');
    expect(parseVoiceIntent('बचाओ')).toBe('SOS');
    expect(parseVoiceIntent('kitna door hai')).toBe('ETA');
    expect(parseVoiceIntent('show my papers')).toBe('PAPERS');
    expect(parseVoiceIntent('take a seat')).toBeNull(); // "eat" inside "seat" is not food
    expect(parseVoiceIntent('')).toBeNull();
  });
});

async function reeferTrip() {
  const shipper = await signup('SHIPPER');
  const c = await carrierWithFleet({ trucks: 1, classCode: 'REEFER_32FT' });
  await S.db.system((sql) => sql.query(`UPDATE fleet.vehicles SET body_type = 'REEFER' WHERE id = $1`, [c.vehicles[0]]));
  const { tenderId } = await bookOpenTender(shipper, { vehicleClass: 'REEFER_32FT', bodyType: 'REEFER', tempMinC: 2, tempMaxC: 8, cargoType: 'PERISHABLE', commodity: 'Vaccines' });
  const acc = await c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[0], driverId: c.drivers[0] });
  expect(acc.status).toBe(200);
  return { shipper, c, tripId: acc.body.tripId as string };
}

describe('cold chain', () => {
  it('records readings, alerts both parties on a long excursion, and issues a certificate', async () => {
    const { shipper, c, tripId } = await reeferTrip();
    const now = Date.now();
    const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
    // In range for an hour, then too warm for the last 25 minutes.
    const readings = [60, 50, 40, 30].map((m) => ({ recordedAt: at(m), tempC: 5 })).concat([25, 20, 15, 10, 5, 0].map((m) => ({ recordedAt: at(m), tempC: 11 })));
    const r = await c.api.post(`/api/v1/trips/${tripId}/temperature`, { readings });
    expect(r.status).toBe(201);
    expect(r.body.accepted).toBe(10);
    // Replays are ignored.
    expect((await c.api.post(`/api/v1/trips/${tripId}/temperature`, { readings: readings.slice(0, 2) })).body.accepted).toBe(0);
    const ex = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM exec.exceptions WHERE trip_id = $1 AND kind = 'TEMP_EXCURSION'`, [tripId]);
    expect(ex[0]!.n).toBe(1);
    const notes = await S.db.query<{ org_id: string }>(`SELECT org_id FROM core.notifications WHERE template = 'coldchain.excursion' AND link = $1`, [`/trips/${tripId}`]);
    expect(new Set(notes.map((n) => n.org_id))).toEqual(new Set([shipper.orgId, c.orgId]));
    // More warm readings do not raise a second alert.
    await c.api.post(`/api/v1/trips/${tripId}/temperature`, { readings: [{ recordedAt: new Date().toISOString(), tempC: 12 }] });
    expect((await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM exec.exceptions WHERE trip_id = $1 AND kind = 'TEMP_EXCURSION'`, [tripId]))[0]!.n).toBe(1);

    const view = await shipper.api.get(`/api/v1/trips/${tripId}/cold-chain`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ cold: true, verdict: 'FAIL', range: { minC: 2, maxC: 8 } });
    expect(view.body.excursions[0].breach).toBe(true);
    expect(view.body.series.length).toBe(11);
    const pdf = await shipper.api.raw('GET', `/api/v1/trips/${tripId}/cold-chain/certificate`);
    expect(pdf.status).toBe(200);
    expect(String(pdf.headers['content-type'])).toContain('application/pdf');

    // The driver of the trip can log a reading from the reefer display; strangers cannot see or post.
    const driver = await driverLogin(c.driverPhones[0]!);
    const d = await driver.post(`/api/v1/trips/${tripId}/temperature`, { readings: [{ recordedAt: new Date(Date.now() - 1000).toISOString(), tempC: 6 }] });
    expect(d.status).toBe(201);
    expect((await S.db.query<{ source: string }>(`SELECT source FROM exec.temperature_readings WHERE trip_id = $1 ORDER BY id DESC LIMIT 1`, [tripId]))[0]!.source).toBe('DRIVER');
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.get(`/api/v1/trips/${tripId}/cold-chain`)).status).toBe(404);
    expect((await other.api.post(`/api/v1/trips/${tripId}/temperature`, { readings: [{ recordedAt: new Date().toISOString(), tempC: 5 }] })).status).toBe(404);
    expect((await shipper.api.post(`/api/v1/trips/${tripId}/temperature`, { readings: [{ recordedAt: new Date().toISOString(), tempC: 5 }] })).status).toBe(404);
  });

  it('refuses readings for a load with no temperature range', async () => {
    const shipper = await signup('SHIPPER');
    const c = await carrierWithFleet({ trucks: 1 });
    const { tenderId } = await bookOpenTender(shipper);
    const tripId = (await c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[0], driverId: c.drivers[0] })).body.tripId;
    const r = await c.api.post(`/api/v1/trips/${tripId}/temperature`, { readings: [{ recordedAt: new Date().toISOString(), tempC: 5 }] });
    expect(r.status).toBe(400);
    expect((await shipper.api.get(`/api/v1/trips/${tripId}/cold-chain`)).body.cold).toBe(false);
  });
});

describe('RFQ lane bidding', () => {
  it('runs invite → bid with rank feedback → close → award into contracts', async () => {
    const shipper = await signup('SHIPPER');
    const a = await carrierWithFleet({ trucks: 1 });
    const b = await carrierWithFleet({ trucks: 1 });
    const outsider = await carrierWithFleet({ trucks: 1 });
    const closesAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const lanes = [{ originCode: 'MAA', destCode: 'BLR', vehicleClass: 'MCV_22FT', loadsPerMonth: 10 }, { originCode: 'MAA', destCode: 'HYD', vehicleClass: 'MCV_22FT', loadsPerMonth: 4 }];
    expect((await shipper.api.post('/api/v1/rfqs', { title: 'Too soon', closesAt: new Date().toISOString(), validFrom: '2027-01-01', validTo: '2027-12-31', lanes })).status).toBe(400);
    expect((await a.api.post('/api/v1/rfqs', { title: 'Carrier cannot', closesAt, validFrom: '2027-01-01', validTo: '2027-12-31', lanes })).status).toBe(403);
    const r = await shipper.api.post('/api/v1/rfqs', { title: 'Chennai outbound 2027', closesAt, validFrom: '2027-01-01', validTo: '2027-12-31', invited: [a.orgId, b.orgId], lanes });
    expect(r.status).toBe(201);
    const id = r.body.id;

    // Only invited carriers see it.
    expect((await a.api.get('/api/v1/rfqs')).body.some((x: { id: string }) => x.id === id)).toBe(true);
    expect((await outsider.api.get('/api/v1/rfqs')).body.some((x: { id: string }) => x.id === id)).toBe(false);
    expect((await outsider.api.get(`/api/v1/rfqs/${id}`)).status).toBe(404);

    const view = (await a.api.get(`/api/v1/rfqs/${id}`)).body;
    const [l1, l2] = view.lanes;
    expect(l1.benchmark.medianMinor).toBeGreaterThan(0);
    expect(l1.bids).toBeUndefined(); // carriers never see other bids
    let mine = await a.api.put(`/api/v1/rfqs/${id}/bids`, { bids: [{ laneId: l1.id, rateMinor: 2_500_000, capacityPerMonth: 10 }, { laneId: l2.id, rateMinor: 5_000_000, capacityPerMonth: 4 }] });
    expect(mine.status).toBe(200);
    await b.api.put(`/api/v1/rfqs/${id}/bids`, { bids: [{ laneId: l1.id, rateMinor: 2_400_000, capacityPerMonth: 6 }] });
    mine = await a.api.get(`/api/v1/rfqs/${id}`);
    expect(mine.body.lanes[0].mine).toMatchObject({ rank: 2, of: 2, rateMinor: 2_500_000 });
    expect(JSON.stringify(mine.body)).not.toContain('2400000');
    // Re-bidding updates the same bid.
    await a.api.put(`/api/v1/rfqs/${id}/bids`, { bids: [{ laneId: l1.id, rateMinor: 2_350_000, capacityPerMonth: 10 }] });
    expect((await a.api.get(`/api/v1/rfqs/${id}`)).body.lanes[0].mine.rank).toBe(1);

    // The shipper sees every bid with carrier, score and gap to benchmark.
    const sv = (await shipper.api.get(`/api/v1/rfqs/${id}`)).body;
    expect(sv.lanes[0].bids).toHaveLength(2);
    expect(sv.lanes[0].bids[0]).toHaveProperty('score');
    expect(sv.lanes[0].bids[0]).toHaveProperty('vsBenchmarkPct');

    expect((await shipper.api.post(`/api/v1/rfqs/${id}/award`, { awards: [{ laneId: l1.id, carrierOrgId: a.orgId }] })).body.error.code).toBe('RFQ_STILL_OPEN');
    expect((await shipper.api.post(`/api/v1/rfqs/${id}/close`, {})).status).toBe(200);
    expect((await b.api.put(`/api/v1/rfqs/${id}/bids`, { bids: [{ laneId: l2.id, rateMinor: 4_000_000, capacityPerMonth: 4 }] })).body.error.code).toBe('RFQ_CLOSED');
    expect((await shipper.api.post(`/api/v1/rfqs/${id}/award`, { awards: [{ laneId: l2.id, carrierOrgId: b.orgId }] })).body.error.code).toBe('NO_SUCH_BID');

    const aw = await shipper.api.post(`/api/v1/rfqs/${id}/award`, { awards: [{ laneId: l1.id, carrierOrgId: a.orgId }, { laneId: l2.id, carrierOrgId: a.orgId }] });
    expect(aw.status).toBe(200);
    expect(aw.body.contracts).toHaveLength(1);
    const lanesRow = await S.db.query<{ rate_minor: string; origin_code: string; dest_code: string }>(`SELECT rate_minor, origin_code, dest_code FROM freight.contract_lanes WHERE contract_id = $1 ORDER BY dest_code`, [aw.body.contracts[0].contractId]);
    expect(lanesRow.map((l) => [l.dest_code, Number(l.rate_minor)])).toEqual([['BLR', 2_350_000], ['HYD', 5_000_000]]);
    const contract = await S.db.query<{ preferred_carriers: string[]; org_id: string }>(`SELECT preferred_carriers, org_id FROM freight.contracts WHERE id = $1`, [aw.body.contracts[0].contractId]);
    expect(contract[0]).toMatchObject({ preferred_carriers: [a.orgId], org_id: shipper.orgId });
    // The losing carrier is told how far off the winning rate it was.
    const n = await S.db.query<{ body: string }>(`SELECT body FROM core.notifications WHERE org_id = $1 AND template = 'rfq.not_awarded'`, [b.orgId]);
    expect(n[0]!.body).toMatch(/2% above/);
    expect((await shipper.api.post(`/api/v1/rfqs/${id}/award`, { awards: [{ laneId: l1.id, carrierOrgId: a.orgId }] })).body.error.code).toBe('ALREADY_AWARDED');
  });
});

describe('QuickPay', () => {
  async function pendingPayout(track: 'PA_ESCROW' | 'OFF_ESCROW_UTR', amount: number) {
    const shipper = await signup('SHIPPER');
    const c = await carrierWithFleet({ trucks: 1 });
    const { tenderId } = await bookOpenTender(shipper);
    const tripId = (await c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[0], driverId: c.drivers[0] })).body.tripId;
    // Stand in for a completed settlement: the carrier is owed `amount` and a payout is queued.
    const payoutId = await S.db.system(async (sql) => {
      await postEntry(sql, {
        track, kind: 'TEST_SETTLEMENT', description: 'test settlement', tripId, idempotencyKey: `test-settle:${tripId}`,
        postings: track === 'PA_ESCROW'
          ? [{ code: ACC.escrowOmnibus, direction: 'D', amountMinor: amount }, { code: ACC.carrierPayable(c.orgId), direction: 'C', amountMinor: amount }]
          : [{ code: ACC.offShipperReceivable(shipper.orgId), direction: 'D', amountMinor: amount }, { code: ACC.offCarrierPayable(c.orgId), direction: 'C', amountMinor: amount }],
      });
      return (await sql.one<{ id: string }>(`INSERT INTO ledger.payouts (org_id, trip_id, track, amount_minor, status, hold_reason) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [c.orgId, tripId, track, amount, track === 'PA_ESCROW' ? 'PENDING' : 'ON_HOLD', track === 'PA_ESCROW' ? null : 'AWAITING_SHIPPER_UTR'])).id;
    });
    return { shipper, c, tripId, payoutId };
  }

  it('pays a carrier waiting on shipper credit now, for a disclosed fee, within limits', async () => {
    const { shipper, c, payoutId } = await pendingPayout('OFF_ESCROW_UTR', 10_000_000);
    const offers = (await c.api.get('/api/v1/quickpay')).body.offers;
    let o = offers.find((x: { payoutId: string }) => x.payoutId === payoutId);
    expect(o.blocked).toMatch(/not KYC-verified/);
    await S.db.system((sql) => sql.query(`UPDATE core.orgs SET kyc_status = 'VERIFIED' WHERE id = $1`, [shipper.orgId]));
    o = (await c.api.get('/api/v1/quickpay')).body.offers.find((x: { payoutId: string }) => x.payoutId === payoutId);
    expect(o).toMatchObject({ blocked: null, track: 'OFF_ESCROW_UTR', rateBps: 150, feeMinor: 150_000, receiveMinor: 9_850_000 });

    expect((await c.api.post(`/api/v1/quickpay/${payoutId}`, { feeMinor: 1 })).body.error.code).toBe('QUOTE_CHANGED');
    const other = await carrierWithFleet({ trucks: 1 });
    expect((await other.api.post(`/api/v1/quickpay/${payoutId}`, { feeMinor: o.feeMinor })).status).toBe(404);
    const ok = await c.api.post(`/api/v1/quickpay/${payoutId}`, { feeMinor: o.feeMinor });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ receiveMinor: 9_850_000, feeMinor: 150_000 });
    const { flush } = await import('./helpers.ts');
    await flush();
    const p = (await S.db.query<{ status: string; amount_minor: string; quickpay_fee_minor: string }>(`SELECT status, amount_minor, quickpay_fee_minor FROM ledger.payouts WHERE id = $1`, [payoutId]))[0]!;
    expect([p.status, Number(p.amount_minor), Number(p.quickpay_fee_minor)]).toEqual(['PAID', 9_850_000, 150_000]);
    // The fee is platform revenue and the carrier's payable is fully cleared.
    const { balance } = await import('../src/modules/ledger.ts');
    expect(await S.db.system((sql) => balance(sql, ACC.offCarrierPayable(c.orgId)))).toBe(0);
    // Taken once only.
    expect((await c.api.post(`/api/v1/quickpay/${payoutId}`, { feeMinor: o.feeMinor })).status).toBe(404);
    expect((await c.api.get('/api/v1/quickpay')).body.history[0]).toMatchObject({ payoutId, feeMinor: 150_000, status: 'PAID' });
  });

  it('respects the per-shipper exposure limit', async () => {
    const { shipper, c, payoutId } = await pendingPayout('OFF_ESCROW_UTR', 1_200_000_00); // ₹12 lakh > ₹10 lakh limit
    await S.db.system((sql) => sql.query(`UPDATE core.orgs SET kyc_status = 'VERIFIED' WHERE id = $1`, [shipper.orgId]));
    const o = (await c.api.get('/api/v1/quickpay')).body.offers.find((x: { payoutId: string }) => x.payoutId === payoutId);
    expect(o.blocked).toMatch(/limit/);
    expect((await c.api.post(`/api/v1/quickpay/${payoutId}`, { feeMinor: o.feeMinor })).body.error.code).toBe('QUICKPAY_UNAVAILABLE');
  });
});
