// Server-side cryptographic primitives (Node crypto, no third-party dependencies).

import { createHash, createHmac, createPublicKey, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: object) => Promise<Buffer>;

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hmacHex(key: string | Buffer, msg: string): string {
  return createHmac('sha256', key).update(msg).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function numericCode(digits = 6): string {
  return String(randomInt(0, 10 ** digits)).padStart(digits, '0');
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) return false;
  const [alg, n, r, p, saltB64, keyB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64url');
  const key = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64url'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export function normalizePhone(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return digits;
}

export function maskPhone(phone: string): string {
  const p = normalizePhone(phone);
  if (p.length < 8) return '••••';
  return `${p.slice(0, p.length - 10 > 0 ? p.length - 10 : 0)} ${p.slice(-10, -8)}•••••${p.slice(-3)}`.trim();
}

export function maskTail(value: string, keep = 4): string {
  const v = value.replace(/\s/g, '');
  if (v.length <= keep) return '•'.repeat(v.length);
  return `${'•'.repeat(Math.min(8, v.length - keep))}${v.slice(-keep)}`;
}

// Verifies a device signature over the raw 32-byte entry hash (Ed25519 or ECDSA P-256 in IEEE-P1363 form).
export function verifyDeviceSignature(alg: string, spkiBase64: string, entryHashHex: string, signatureBase64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' });
    const data = Buffer.from(entryHashHex, 'hex');
    const sig = Buffer.from(signatureBase64, 'base64');
    if (alg === 'Ed25519') return cryptoVerify(null, data, key, sig);
    if (alg === 'ES256') return cryptoVerify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
    return false;
  } catch {
    return false;
  }
}
