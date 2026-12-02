// Identifier helpers shared by the API, web app and driver PWA.
// UUIDv7 (RFC 9562) gives time-ordered primary keys with good B-tree locality.

const hex = (b: number) => b.toString(16).padStart(2, '0');

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

let lastMs = 0;
let seq = 0;

export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  // Monotonic within the same millisecond: bump a 12-bit counter stored in rand_a.
  if (nowMs === lastMs) {
    seq = (seq + 1) & 0x0fff;
  } else {
    lastMs = nowMs;
    // Random 11-bit start leaves headroom for in-millisecond increments.
    seq = ((bytes[6]! << 8) | bytes[7]!) & 0x07ff;
  }
  const ms = BigInt(nowMs);
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = Array.from(bytes, hex).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Crockford base32 without ambiguous characters, for human-facing references.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function shortCode(len = 6): string {
  const bytes = randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += B32[bytes[i]! % 32];
  return s;
}

export function ref(prefix: string, len = 6): string {
  return `${prefix}-${shortCode(len)}`;
}

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}
