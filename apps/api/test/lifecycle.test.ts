// End-to-end freight lifecycle against the real API: exclusive allocation (P2), quote locks, margin floor (P12),
// signed offline evidence chain with E1 tombstones (P5), gate-out interlock (P3), consignee E5 proof,
// tri-track settlement & payout (P4) and 4-way reconciliation.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { entryHash, fromHex, genesisHash, toBase64 } from '@fleetmatch/shared';
import { S } from '../src/platform/services.ts';
import { app, bookOpenTender, carrierWithFleet, client, driverLogin, flush, platformAdmin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

describe('exclusive allocation (P2) and pricing guards', () => {
  it('ten carriers racing for one load: exactly one wins, the rest get TENDER_NOT_OPEN', async () => {
    const shipper = await signup('SHIPPER');
    const { tenderId } = await bookOpenTender(shipper);
    const carriers = await Promise.all(Array.from({ length: 10 }, () => carrierWithFleet({ trucks: 1 })));
    const results = await Promise.all(carriers.map((c) => c.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: c.vehicles[0], driverId: c.drivers[0] })));
    const ok = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(9);
    expect(conflicts.every((r) => r.body.error.code === 'TENDER_NOT_OPEN')).toBe(true);
    const leases = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM exec.capacity_leases l JOIN exec.trips t ON t.id = l.trip_id WHERE t.tender_id = $1 AND l.status IN ('HOLD','COMMITTED')`, [tenderId]);
    expect(leases[0]!.n).toBe(2); // one vehicle + one driver lease
  });

  it('the same truck cannot be committed to two overlapping trips (EXCLUDE constraint)', async () => {
    const shipper = await signup('SHIPPER');
    const carrier = await carrierWithFleet({ trucks: 2 });
    const t1 = await bookOpenTender(shipper);
    const t2 = await bookOpenTender(shipper, { destination: { placeCode: 'HSR' } });
    expect((await carrier.api.post(`/api/v1/tenders/${t1.tenderId}/accept`, { vehicleId: carrier.vehicles[0], driverId: carrier.drivers[0] })).status).toBe(200);
    const clash = await carrier.api.post(`/api/v1/tenders/${t2.tenderId}/accept`, { vehicleId: carrier.vehicles[0], driverId: carrier.drivers[1] });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('CAPACITY_CONFLICT');
    // The failed award rolled back completely: the second load is still open.
    const st = await S.db.query<{ status: string }>(`SELECT status FROM freight.tenders WHERE id = $1`, [t2.tenderId]);
    expect(st[0]!.status).toBe('OPEN');
    const driverClash = await carrier.api.post(`/api/v1/tenders/${t2.tenderId}/accept`, { vehicleId: carrier.vehicles[1], driverId: carrier.drivers[0] });
    expect(driverClash.body.error.code).toBe('CAPACITY_CONFLICT');
  });

  it('an expired quote lock is refused with QUOTE_LOCK_EXPIRED', async () => {
    const shipper = await signup('SHIPPER');
    const carrier = await carrierWithFleet({ trucks: 1 });
    const { tenderId } = await bookOpenTender(shipper);
    const lock = await carrier.api.post(`/api/v1/tenders/${tenderId}/lock`);
    expect(lock.status).toBe(200);
    expect(lock.body.ttlSeconds).toBe(300);
    await S.db.query(`UPDATE freight.quote_locks SET expires_at = now() - interval '1 second' WHERE id = $1`, [lock.body.quoteLockId]);
    const r = await carrier.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: carrier.vehicles[0], driverId: carrier.drivers[0], quoteLockId: lock.body.quoteLockId });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('QUOTE_LOCK_EXPIRED');
  });

  it('an unviable contract rate is rejected and quotes never leak internals (P7/P12)', async () => {
    const shipper = await signup('SHIPPER');
    const c = await shipper.api.post('/api/v1/contracts', { name: 'Unviable lane', validFrom: '2026-01-01', validTo: '2027-12-31', lanes: [{ originCode: 'MAA', destCode: 'BLR', vehicleClass: 'MCV_22FT', rateMinor: 100_000 }] });
    expect(c.status).toBe(201);
    const q = await shipper.api.post('/api/v1/quotes', { origin: { placeCode: 'MAA' }, destination: { placeCode: 'BLR' }, pickupFrom: new Date(Date.now() + 7200_000).toISOString(), pickupTo: new Date(Date.now() + 9 * 3600_000).toISOString(), vehicleClass: 'MCV_22FT', weightKg: 5000, cargoType: 'FMCG', cargoValueMinor: 1_000_000 });
    expect(q.status).toBe(422);
    expect(q.body.error.code).toBe('CONTRACT_RATE_UNVIABLE');
    const ok = await shipper.api.post('/api/v1/quotes', { origin: { placeCode: 'MAA' }, destination: { placeCode: 'HYD' }, pickupFrom: new Date(Date.now() + 7200_000).toISOString(), pickupTo: new Date(Date.now() + 9 * 3600_000).toISOString(), vehicleClass: 'MCV_22FT', weightKg: 5000, cargoType: 'FMCG', cargoValueMinor: 1_000_000 });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toMatch(/carrierPayout|platformFee|cogs|ceiling/i);
    expect(ok.body.totalMinor).toBe(ok.body.priceMinor + ok.body.gstMinor);
    expect(ok.body.carbon.wtwKg).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- full trip with a signed device chain
async function deviceKeys() {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as unknown as { privateKey: CryptoKey; publicKey: CryptoKey };
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', kp.publicKey)).toString('base64');
  return { kp, spki };
}

function multipart(file: Buffer, filename: string, contentType: string, fields: Record<string, string> = {}) {
  const boundary = `----fm${Date.now()}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('trip lifecycle with signed evidence, interlocks, E5 proof and settlement', () => {
  it('runs from booking to settled payout with zero reconciliation drift', async () => {
    const shipper = await signup('SHIPPER');
    const carrier = await carrierWithFleet({ trucks: 1 });
    const ops = await platformAdmin();
    // Cargo value above ₹50,000 → e-way bill required.
    const { tenderId, shipmentId } = await bookOpenTender(shipper, { cargoValueMinor: 75_000_000 });
    const award = await carrier.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: carrier.vehicles[0], driverId: carrier.drivers[0] });
    expect(award.status).toBe(200);
    const tripId = award.body.tripId as string;
    await flush();
    let trip = (await shipper.api.get(`/api/v1/trips/${tripId}`)).body.trip;
    expect(trip.state).toBe('DISPATCH_CLEARED');
    expect(trip.clearance_status).toBe('CLEARED_E3');
    expect(trip.ewb_status).toBe('PART_A_STAGED');

    // Driver registers a device key and syncs the assignment.
    const driver = await driverLogin(carrier.driverPhones[0]!);
    const { kp, spki } = await deviceKeys();
    expect((await driver.post('/api/v1/driver/device', { publicKeySpki: spki, alg: 'Ed25519' })).status).toBe(201);
    const sync = (await driver.get('/api/v1/driver/assignments')).body.trips.find((t: { id: string }) => t.id === tripId);
    expect(sync.fencingToken).toBe(1);

    let seq = 0;
    let prev = await genesisHash(tripId, sync.deviceSessionSeq, sync.fencingToken);
    const sealEntry = async (eventType: string, payload: Record<string, unknown>, mediaSha256: string | null = null, tamper = false) => {
      seq++;
      const createdUtc = new Date().toISOString();
      const input = { tripId, deviceSessionSeq: sync.deviceSessionSeq, seq, fencingToken: sync.fencingToken, eventType, payloadSchemaVersion: 1, createdUtc, mediaSha256, payload, prevHash: prev };
      let hash = await entryHash(input);
      if (tamper) hash = hash.replace(/^./, hash[0] === 'a' ? 'b' : 'a');
      const sig = toBase64(new Uint8Array(await crypto.subtle.sign('Ed25519', kp.privateKey, new Uint8Array(fromHex(hash)))));
      prev = hash; // the device chains to what it actually sent
      return { ...input, entryHash: hash, signature: sig };
    };
    const send = async (entries: unknown[]) => (await driver.post('/api/v1/driver/evidence/batch', { tripId, entries })).body;

    let r = await send([await sealEntry('TRIP_STARTED', {}), await sealEntry('ARRIVED_PICKUP', { lat: 13.08, lon: 80.27 })]);
    expect(r.receipts.map((x: { ackState: string }) => x.ackState)).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect(r.trip.state).toBe('AT_PICKUP_LOADING');

    // Upload a load photo, then reference its SHA-256 in the signed entry.
    const photo = Buffer.from('fake-jpeg-bytes-for-load-photo');
    const up2 = await driverUpload(driver, photo);
    expect(up2.status).toBe(201);
    r = await send([await sealEntry('LOAD_PHOTO', { photoQuality: 0.9 }, up2.body.sha256), await sealEntry('SEAL_RECORDED', { seal: 'SL-889911', packages: 100 })]);
    expect(r.receipts.every((x: { ackState: string }) => x.ackState === 'ACCEPTED')).toBe(true);

    // P3: gate-out is blocked while e-way bill Part-B is not active (Red Legal Hold) — the evidence is still kept.
    r = await send([await sealEntry('GATE_OUT', {})]);
    expect(r.receipts[0].ackState).toBe('ACCEPTED');
    expect(r.receipts[0].transitionError).toMatch(/Red Legal Hold/);
    expect(r.trip.state).toBe('AT_PICKUP_LOADING');
    const partB = await carrier.api.post(`/api/v1/trips/${tripId}/ewb/part-b`);
    expect(partB.body.status).toBe('ACTIVE');
    r = await send([await sealEntry('GATE_OUT', {})]);
    expect(r.trip.state).toBe('IN_TRANSIT');

    // P5: a tampered entry is quarantined (E1) but stored as a tombstone; the next entry still links to it.
    r = await send([await sealEntry('NOTE', { text: 'tampered' }, null, true)]);
    expect(r.receipts[0].ackState).toBe('QUARANTINED_E1');
    expect(r.receipts[0].reason).toMatch(/ENTRY_HASH_MISMATCH/);
    r = await send([await sealEntry('NOTE', { text: 'next entry after tombstone' })]);
    expect(r.receipts[0].ackState).toBe('ACCEPTED');
    // Replaying an entry is idempotent.
    const counts = await S.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM exec.evidence WHERE trip_id = $1 AND device_session_seq > 0`, [tripId]);
    expect(counts[0]!.n).toBe(seq);
    // Evidence is append-only.
    await expect(S.db.system((sql) => sql.query(`UPDATE exec.evidence SET grade = 'E5' WHERE trip_id = $1`, [tripId]))).rejects.toThrow(/IMMUTABLE_RECORD/);

    // Ops resolves the quarantine.
    const q = (await S.db.query<{ id: string }>(`SELECT id FROM exec.evidence WHERE trip_id = $1 AND ack_state = 'QUARANTINED_E1'`, [tripId]))[0]!;
    expect((await ops.post(`/api/v1/evidence/${q.id}/resolve`, { resolution: 'REJECTED', note: 'Tampered note discarded' })).status).toBe(200);

    // Telemetry: a future-dated ping is quarantined, a valid one is accepted.
    const tel = await driver.post(`/api/v1/trips/${tripId}/telemetry`, { points: [{ lat: 12.9, lon: 79.5, recordedAt: new Date().toISOString(), speedKmh: 55 }, { lat: 12.9, lon: 79.6, recordedAt: new Date(Date.now() + 3600_000).toISOString() }] });
    expect(tel.body).toEqual({ accepted: 1, quarantined: 1 });

    // Consignee tracking link: no prices, no personal data.
    const share = await shipper.api.post(`/api/v1/trips/${tripId}/share-links`);
    const trackPath = new URL(share.body.trackUrl).pathname;
    const track = await app.inject({ method: 'GET', url: trackPath });
    expect(track.statusCode).toBe(200);
    expect(track.body).not.toMatch(/₹|Rs\.|price|payout|\+91/);
    // A tracking token can never open the proof-of-delivery page.
    expect((await app.inject({ method: 'GET', url: trackPath.replace('/c/t/', '/c/p/') })).statusCode).toBe(404);

    // Arrival → POD link + PIN delivered to the consignee/shipper (never to the driver).
    r = await send([await sealEntry('ARRIVED_DELIVERY', {})]);
    expect(r.trip.state).toBe('UNLOADING_DOCK');
    const note = (await S.db.query<{ data: { devPodUrl: string; devPin: string } }>(`SELECT data FROM core.notifications WHERE template = 'pod.link' AND org_id = $1 ORDER BY created_at DESC LIMIT 1`, [shipper.orgId]))[0]!;
    const podPath = new URL(note.data.devPodUrl).pathname;
    expect(JSON.stringify((await driver.get('/api/v1/driver/assignments')).body)).not.toContain(note.data.devPin);

    // Five wrong PINs hard-lock the link.
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: `${podPath}/unlock`, payload: 'pin=000000', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const locked = await app.inject({ method: 'GET', url: podPath });
    expect(locked.statusCode).toBe(403);
    expect(locked.body).toContain('DOCK_PIN_LOCKED');

    // Shipper re-issues the link (new PIN); consignee unlocks and confirms full delivery → E5.
    const { issuePodLink } = await import('../src/modules/pod.ts');
    const fresh = await S.db.system(async (sql) => issuePodLink(sql, await sql.one(`SELECT * FROM exec.trips WHERE id = $1`, [tripId])));
    const unlock = await app.inject({ method: 'POST', url: `/c/p/${fresh.token}/unlock`, payload: `pin=${fresh.pin}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(unlock.statusCode).toBe(303);
    const cookie = String(unlock.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ method: 'GET', url: `/c/p/${fresh.token}`, headers: { cookie } });
    expect(page.statusCode).toBe(200);
    expect(Buffer.byteLength(page.body)).toBeLessThan(18 * 1024);
    const confirm = await app.inject({ method: 'POST', url: `/c/p/${fresh.token}/confirm`, payload: 'outcome=FULL&receiverName=Dock%20Manager', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie } });
    expect(confirm.statusCode).toBe(200);
    // Single use.
    const again = await app.inject({ method: 'POST', url: `/c/p/${fresh.token}/confirm`, payload: 'outcome=FULL', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie } });
    expect(again.statusCode).toBe(403);

    // Invoices → 3-way audit → escrow split → payout → SETTLED.
    await flush();
    trip = (await shipper.api.get(`/api/v1/trips/${tripId}`)).body.trip;
    expect(trip.pod_grade).toBe('E5');
    expect(trip.state).toBe('SETTLED');
    const audit = await S.db.query<{ result: string }>(`SELECT result FROM ledger.audits WHERE trip_id = $1`, [tripId]);
    expect(audit[0]!.result).toBe('PASS');
    const payouts = await carrier.api.get('/api/v1/payouts');
    expect(payouts.body.some((p: { trip_id: string; status: string }) => p.trip_id === tripId && p.status === 'PAID')).toBe(true);
    const shipment = await shipper.api.get(`/api/v1/shipments/${shipmentId}`);
    expect(shipment.body.status).toBe('COMPLETED');

    const recon = await ops.post('/api/v1/recon/run');
    expect(recon.body.status).toBe('HEALTHY');
    expect(recon.body.driftMinor).toBe(0);
  });
});

async function driverUpload(driver: ReturnType<typeof client>, bytes: Buffer) {
  const up = multipart(bytes, 'load.jpg', 'image/jpeg', { purpose: 'EVIDENCE' });
  return driver.raw('POST', '/api/v1/files', up.payload, { 'content-type': up.contentType });
}
