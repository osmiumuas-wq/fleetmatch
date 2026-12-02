// Driver evidence chain (constitution P5): an offline-first, signed, hash-chained outbox in IndexedDB.
//
// Every milestone is written locally first — hashed with the same JCS preimage the server recomputes, signed
// with a non-extractable device key (Ed25519, ES256 fallback) — then synced in batches when there is signal.
// The server answers each entry with a receipt; accepted entries leave the outbox, quarantined ones stay
// visible so the driver can re-shoot. Photos are stored locally and uploaded before the entries that cite them.

import { entryHash, fromHex, genesisHash, sha256Hex, toBase64 } from '@fleetmatch/shared';
import { api, ApiError } from './api';

const DB = 'fm-driver';
const VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('media')) db.createObjectStore('media', { keyPath: 'sha256' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const r = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(r ? (r.result as T) : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const kvGet = <T>(k: string) => run<T>('kv', 'readonly', (s) => s.get(k) as IDBRequest<T>);
const kvSet = (k: string, v: unknown) => run('kv', 'readwrite', (s) => void s.put(v, k));

// ---------------------------------------------------------------- device key
interface DeviceKey { alg: 'Ed25519' | 'ES256'; privateKey: CryptoKey; publicSpki: string; registeredFor: string | null }

async function generateKey(): Promise<DeviceKey> {
  try {
    const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
    return { alg: 'Ed25519', privateKey: kp.privateKey, publicSpki: toBase64(spki), registeredFor: null };
  } catch {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey));
    return { alg: 'ES256', privateKey: kp.privateKey, publicSpki: toBase64(spki), registeredFor: null };
  }
}

// Creates the device key once and registers its public half for this driver. The private key never leaves the phone.
export async function ensureDeviceKey(driverId: string): Promise<DeviceKey> {
  let k = await kvGet<DeviceKey>('deviceKey');
  if (!k) {
    k = await generateKey();
    await kvSet('deviceKey', k);
  }
  if (k.registeredFor !== driverId) {
    await api.post('/api/v1/driver/device', { publicKeySpki: k.publicSpki, alg: k.alg, label: navigator.userAgent.slice(0, 60) });
    k = { ...k, registeredFor: driverId };
    await kvSet('deviceKey', k);
  }
  return k;
}

async function sign(k: DeviceKey, hashHex: string): Promise<string> {
  const data = new Uint8Array(fromHex(hashHex));
  const sig = k.alg === 'Ed25519' ? await crypto.subtle.sign({ name: 'Ed25519' }, k.privateKey, data) : await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, data);
  return toBase64(new Uint8Array(sig));
}

// ---------------------------------------------------------------- outbox
export interface TripChainInfo { id: string; deviceSessionSeq: number; fencingToken: number; serverChain?: { lastSeq: number; lastHash: string | null } }

export interface OutboxEntry {
  key: string;
  tripId: string;
  status: 'PENDING' | 'QUARANTINED';
  reason?: string | null;
  body: {
    deviceSessionSeq: number; seq: number; fencingToken: number; eventType: string; payloadSchemaVersion: number; createdUtc: string;
    mediaSha256: string | null; payload: Record<string, unknown>; prevHash: string; entryHash: string; signature: string; lat: number | null; lon: number | null;
  };
}

const headKey = (tripId: string, dss: number) => `head:${tripId}:${dss}`;

export async function appendEvidence(driverId: string, trip: TripChainInfo, eventType: string, payload: Record<string, unknown>, opts: { lat?: number | null; lon?: number | null; media?: Blob | null } = {}): Promise<OutboxEntry> {
  const k = await ensureDeviceKey(driverId).catch(async () => (await kvGet<DeviceKey>('deviceKey')) ?? generateKey());
  const dss = trip.deviceSessionSeq;
  let head = await kvGet<{ seq: number; hash: string }>(headKey(trip.id, dss));
  const server = trip.serverChain;
  if (server?.lastHash && (!head || server.lastSeq > head.seq)) head = { seq: server.lastSeq, hash: server.lastHash };
  const prevHash = head?.hash ?? (await genesisHash(trip.id, dss, trip.fencingToken));
  const seq = (head?.seq ?? 0) + 1;
  let mediaSha256: string | null = null;
  if (opts.media) {
    const bytes = new Uint8Array(await opts.media.arrayBuffer());
    mediaSha256 = await sha256Hex(bytes);
    await run('media', 'readwrite', (s) => void s.put({ sha256: mediaSha256, blob: opts.media, tripId: trip.id, uploaded: false }));
  }
  const createdUtc = new Date().toISOString();
  const input = { tripId: trip.id, deviceSessionSeq: dss, seq, fencingToken: trip.fencingToken, eventType, payloadSchemaVersion: 1, createdUtc, mediaSha256, payload, prevHash };
  const hash = await entryHash(input);
  const signature = await sign(k, hash);
  const entry: OutboxEntry = {
    key: `${trip.id}:${dss}:${String(seq).padStart(6, '0')}`,
    tripId: trip.id,
    status: 'PENDING',
    body: { deviceSessionSeq: dss, seq, fencingToken: trip.fencingToken, eventType, payloadSchemaVersion: 1, createdUtc, mediaSha256, payload, prevHash, entryHash: hash, signature, lat: opts.lat ?? null, lon: opts.lon ?? null },
  };
  await run('outbox', 'readwrite', (s) => void s.put(entry));
  await kvSet(headKey(trip.id, dss), { seq, hash });
  return entry;
}

export async function outbox(): Promise<OutboxEntry[]> {
  return ((await run<OutboxEntry[]>('outbox', 'readonly', (s) => s.getAll() as IDBRequest<OutboxEntry[]>)) ?? []).sort((a, b) => a.key.localeCompare(b.key));
}

export interface SyncResult { sent: number; accepted: number; quarantined: number; errors: string[]; offline: boolean }

let syncing: Promise<SyncResult> | null = null;

// Uploads pending photos, then pending entries per trip in chain order. Safe to call repeatedly.
export function syncOutbox(): Promise<SyncResult> {
  if (syncing) return syncing;
  syncing = doSync().finally(() => (syncing = null));
  return syncing;
}

async function doSync(): Promise<SyncResult> {
  const res: SyncResult = { sent: 0, accepted: 0, quarantined: 0, errors: [], offline: false };
  if (!navigator.onLine) return { ...res, offline: true };
  const pending = (await outbox()).filter((e) => e.status === 'PENDING');
  const media = ((await run<Array<{ sha256: string; blob: Blob; tripId: string; uploaded: boolean }>>('media', 'readonly', (s) => s.getAll() as IDBRequest<Array<{ sha256: string; blob: Blob; tripId: string; uploaded: boolean }>>)) ?? []).filter((m) => !m.uploaded);
  try {
    for (const m of media) {
      await api.upload(m.blob, { purpose: 'EVIDENCE', entityType: 'trip', entityId: m.tripId, sha256: m.sha256, retentionTier: 'STATUTORY_72M' }, `evidence-${m.sha256.slice(0, 12)}.jpg`);
      await run('media', 'readwrite', (s) => void s.put({ ...m, uploaded: true }));
    }
    const byTrip = new Map<string, OutboxEntry[]>();
    for (const e of pending) byTrip.set(e.tripId, [...(byTrip.get(e.tripId) ?? []), e]);
    for (const [tripId, entries] of byTrip) {
      for (let i = 0; i < entries.length; i += 100) {
        const batch = entries.slice(i, i + 100);
        const r = await api.post<{ receipts: Array<{ seq: number; deviceSessionSeq: number; ackState: string; reason: string | null; transitionError?: string }> }>('/api/v1/driver/evidence/batch', { tripId, entries: batch.map((e) => e.body) });
        res.sent += batch.length;
        for (const rc of r.receipts) {
          const e = batch.find((x) => x.body.seq === rc.seq && x.body.deviceSessionSeq === rc.deviceSessionSeq);
          if (!e) continue;
          if (rc.transitionError) res.errors.push(rc.transitionError);
          if (rc.ackState === 'QUARANTINED_E1') {
            res.quarantined++;
            await run('outbox', 'readwrite', (s) => void s.put({ ...e, status: 'QUARANTINED', reason: rc.reason }));
          } else {
            if (rc.ackState === 'ACCEPTED') res.accepted++;
            await run('outbox', 'readwrite', (s) => void s.delete(e.key));
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === 'NETWORK') res.offline = true;
    else res.errors.push(err instanceof Error ? err.message : String(err));
  }
  return res;
}

export async function dismissQuarantined(key: string) {
  await run('outbox', 'readwrite', (s) => void s.delete(key));
}

// Rough photo quality (0–1) from luminance contrast; very dark or blank frames score low and the server
// quarantines them (E1) instead of accepting unreadable proof.
export async function photoQuality(blob: Blob): Promise<number> {
  try {
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 64;
    const ctx = c.getContext('2d');
    if (!ctx) return 1;
    ctx.drawImage(bmp, 0, 0, 64, 64);
    const d = ctx.getImageData(0, 0, 64, 64).data;
    let sum = 0;
    let sq = 0;
    for (let i = 0; i < d.length; i += 4) {
      const y = 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
      sum += y;
      sq += y * y;
    }
    const n = d.length / 4;
    const mean = sum / n;
    const sd = Math.sqrt(Math.max(0, sq / n - mean * mean));
    const exposure = mean < 25 || mean > 240 ? 0.3 : 1;
    return Math.round(Math.min(1, (sd / 50) * exposure) * 100) / 100;
  } catch {
    return 1;
  }
}

export function randomNonce(bytes = 4): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}
