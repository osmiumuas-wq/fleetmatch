// Tamper-evident evidence chain (constitution P5).
// The same functions run in the driver PWA (WebCrypto) and on the API (Node WebCrypto),
// so a hash computed offline on a phone verifies byte-for-byte on the server.

import { canonicalize } from './jcs.ts';

const enc = new TextEncoder();

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('invalid hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  // Copy into a fresh ArrayBuffer-backed view (satisfies both DOM and Node WebCrypto typings).
  const data = new Uint8Array(typeof input === 'string' ? enc.encode(input) : input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return toHex(digest);
}

export interface ChainEntryInput {
  tripId: string;
  deviceSessionSeq: number;
  seq: number;
  fencingToken: number;
  eventType: string;
  payloadSchemaVersion: number;
  createdUtc: string; // ISO-8601 UTC as recorded on the device
  mediaSha256: string | null;
  payload: unknown; // canonicalised with JCS
  prevHash: string;
}

export function genesisPreimage(tripId: string, deviceSessionSeq: number, fencingToken: number): string {
  return `GENESIS:${tripId}:${deviceSessionSeq}:${fencingToken}`;
}

export function genesisHash(tripId: string, deviceSessionSeq: number, fencingToken: number): Promise<string> {
  return sha256Hex(genesisPreimage(tripId, deviceSessionSeq, fencingToken));
}

export function entryPreimage(e: ChainEntryInput, canonicalPayload?: string): string {
  const payload = canonicalPayload ?? canonicalize(e.payload);
  return [
    e.tripId,
    e.deviceSessionSeq,
    e.seq,
    e.fencingToken,
    e.eventType,
    e.payloadSchemaVersion,
    e.createdUtc,
    e.mediaSha256 ?? '',
    payload,
    e.prevHash,
  ].join('|');
}

export function entryHash(e: ChainEntryInput, canonicalPayload?: string): Promise<string> {
  return sha256Hex(entryPreimage(e, canonicalPayload));
}

// Offline challenge QR shown by the driver at a dock with no signal (FMQR1 format).
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(sig);
}

export async function buildOfflineQr(secret: string, tripId: string, seq: number, nonceHex: string): Promise<string> {
  const mac = await hmacSha256Hex(secret, `${tripId}|${seq}|${nonceHex}`);
  return `FMQR1|${tripId}|${seq}|${nonceHex}|${mac}`;
}

// Short numeric code a consignee can read out or type when scanning is impossible.
export async function offlineDeliveryCode(secret: string, tripId: string, nonceHex: string): Promise<string> {
  const mac = await hmacSha256Hex(secret, `CODE|${tripId}|${nonceHex}`);
  return String(parseInt(mac.slice(0, 8), 16) % 1_000_000).padStart(6, '0');
}
