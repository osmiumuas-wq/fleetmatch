// DPDP Act 2023 personal-data vault with per-subject, per-retention-tier data encryption keys (DEC-007).
//
//   OPERATIONAL_ERASABLE : phone, e-mail, selfies, GPS traces — destroyed on erasure (crypto-shredding)
//   CGST_72M             : legal name, PAN, GSTIN, DL number, DOB, bank account — retained 72 months (CGST s.36)
//   LEGAL_HOLD           : anything under an active dispute or legal hold
//
// Each value is AES-256-GCM encrypted under the subject's tier DEK; DEKs are wrapped by the master key.
// Destroying a DEK makes every value under it unreadable in O(1) without rewriting backups.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Sql } from '../db/client.ts';
import { hmacHex, sha256Hex } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { S } from './services.ts';

export type PiiField = 'PHONE' | 'EMAIL' | 'SELFIE' | 'GPS_TRACE' | 'LEGAL_NAME' | 'PAN' | 'GSTIN' | 'DL_NUMBER' | 'DOB' | 'AADHAAR_REF' | 'BANK_ACCOUNT' | 'ADDRESS';
export type RetentionTier = 'OPERATIONAL_ERASABLE' | 'CGST_72M' | 'LEGAL_HOLD';

export const FIELD_TIER: Record<PiiField, RetentionTier> = {
  PHONE: 'OPERATIONAL_ERASABLE',
  EMAIL: 'OPERATIONAL_ERASABLE',
  SELFIE: 'OPERATIONAL_ERASABLE',
  GPS_TRACE: 'OPERATIONAL_ERASABLE',
  ADDRESS: 'OPERATIONAL_ERASABLE',
  LEGAL_NAME: 'CGST_72M',
  PAN: 'CGST_72M',
  GSTIN: 'CGST_72M',
  DL_NUMBER: 'CGST_72M',
  DOB: 'CGST_72M',
  AADHAAR_REF: 'CGST_72M',
  BANK_ACCOUNT: 'CGST_72M',
};

const TAX_FIELDS: PiiField[] = ['PAN', 'GSTIN'];

function masterKey(): Buffer {
  return Buffer.from(S.cfg.piiMasterKeyHex, 'hex');
}

function seal(key: Buffer, plaintext: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function open(key: Buffer, sealed: string, aad: string): Buffer {
  const buf = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

export function mask(field: PiiField, value: string): string {
  const v = value.trim();
  switch (field) {
    case 'PHONE': {
      const d = v.replace(/\D/g, '');
      return d.length >= 10 ? `+91 ${d.slice(-10, -8)}•••••${d.slice(-3)}` : '•••';
    }
    case 'EMAIL':
      return v.replace(/^(.).*(@.*)$/, '$1•••$2');
    case 'PAN':
      return `${v.slice(0, 2)}•••••${v.slice(-3)}`;
    case 'GSTIN':
      return `${v.slice(0, 2)}••••••••${v.slice(-4)}`;
    case 'DL_NUMBER':
    case 'BANK_ACCOUNT':
    case 'AADHAAR_REF':
      return `••••${v.replace(/\s/g, '').slice(-4)}`;
    case 'DOB':
      return `••-••-${v.slice(0, 4)}`;
    case 'LEGAL_NAME':
      return v.split(/\s+/).map((p) => `${p[0] ?? ''}${'•'.repeat(Math.max(0, p.length - 1))}`).join(' ');
    default:
      return '••••';
  }
}

export function lookupHash(field: PiiField, value: string): string {
  return hmacHex(S.cfg.tokenPepper, `${field}:${value.trim().toUpperCase()}`);
}

async function dekFor(sql: Sql, subjectId: string, tier: RetentionTier, create: boolean): Promise<Buffer | null> {
  const row = await sql.maybe<{ wrapped_key: string | null }>(`SELECT wrapped_key FROM trust.pii_keys WHERE subject_id = $1 AND tier = $2`, [subjectId, tier]);
  if (row) {
    if (!row.wrapped_key) return null; // shredded
    return open(masterKey(), row.wrapped_key, `${subjectId}:${tier}`);
  }
  if (!create) return null;
  const dek = randomBytes(32);
  await sql.query(`INSERT INTO trust.pii_keys (subject_id, tier, wrapped_key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [subjectId, tier, seal(masterKey(), dek, `${subjectId}:${tier}`)]);
  return dek;
}

export interface VaultRef {
  id: string;
  masked: string;
  lookupHash: string;
}

export async function vaultPut(sql: Sql, subjectId: string, field: PiiField, value: string, jurisdiction = 'IN'): Promise<VaultRef> {
  const tier = FIELD_TIER[field];
  const dek = await dekFor(sql, subjectId, tier, true);
  if (!dek) throw new AppError(409, 'DEK_SHREDDED', 'This subject has been erased; new personal data cannot be stored under the erased key');
  const masked = mask(field, value);
  const lh = lookupHash(field, value);
  const structural = TAX_FIELDS.includes(field) ? sha256Hex(`${jurisdiction}|${subjectId}|${tier}|${value.trim().toUpperCase()}`) : null;
  const row = await sql.one<{ id: string }>(
    `INSERT INTO trust.pii_vault (subject_id, tier, field, ciphertext, masked, lookup_hash, structural_hash) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [subjectId, tier, field, '', masked, lh, structural],
  );
  const ct = seal(dek, Buffer.from(value, 'utf8'), `${row.id}:${field}`);
  await sql.query(`UPDATE trust.pii_vault SET ciphertext = $2 WHERE id = $1`, [row.id, ct]);
  return { id: row.id, masked, lookupHash: lh };
}

export async function vaultGet(sql: Sql, id: string): Promise<string> {
  const row = await sql.maybe<{ subject_id: string; tier: RetentionTier; field: string; ciphertext: string | null }>(`SELECT subject_id, tier, field, ciphertext FROM trust.pii_vault WHERE id = $1`, [id]);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Vault record not found');
  const dek = await dekFor(sql, row.subject_id, row.tier, false);
  if (!dek || !row.ciphertext) throw new AppError(410, 'DEK_SHREDDED', 'Personal data was erased (crypto-shredded)');
  return open(dek, row.ciphertext, `${id}:${row.field}`).toString('utf8');
}

// O(1) erasure: destroy the tier DEK, scrub masks. Statutory tiers survive (retention_until enforced by policy).
export async function shredSubject(sql: Sql, subjectId: string, tier: RetentionTier = 'OPERATIONAL_ERASABLE'): Promise<number> {
  await sql.query(`UPDATE trust.pii_keys SET wrapped_key = NULL, destroyed_at = now() WHERE subject_id = $1 AND tier = $2`, [subjectId, tier]);
  const rows = await sql.query(
    `UPDATE trust.pii_vault SET ciphertext = NULL, masked = '[SHREDDED]', lookup_hash = NULL, shredded_at = now()
      WHERE subject_id = $1 AND tier = $2 AND shredded_at IS NULL RETURNING id`,
    [subjectId, tier],
  );
  return rows.length;
}
