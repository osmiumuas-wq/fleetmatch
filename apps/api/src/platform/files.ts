// Document Vault: content-addressed uploads (SHA-256), retention tiers, entity links.

import type { Sql } from '../db/client.ts';
import { sha256Hex } from '../lib/crypto.ts';
import { badRequest } from '../lib/errors.ts';
import { uuidv7 } from '@fleetmatch/shared';
import { S } from './services.ts';

export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const ALLOWED_TYPES = /^(image\/(jpeg|png|webp|heic)|application\/pdf|text\/csv)$/;

export interface SavedFile {
  id: string;
  sha256: string;
  sizeBytes: number;
  contentType: string;
  filename: string;
}

export interface FileMeta {
  orgId: string;
  ownerUserId?: string | null;
  purpose: string;
  docType?: string | null;
  title?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  filename: string;
  contentType: string;
  retentionTier?: 'OPERATIONAL' | 'STATUTORY_72M' | 'LEGAL_HOLD';
  expiresAt?: string | null;
  expectedSha256?: string | null;
}

// Writes the object first, then the row: a crash leaves an orphan object, never a dangling row.
export async function storeFile(data: Buffer, meta: FileMeta): Promise<SavedFile> {
  if (data.length === 0) throw badRequest('EMPTY_FILE', 'File is empty');
  if (data.length > MAX_UPLOAD_BYTES) throw badRequest('FILE_TOO_LARGE', `Files must be under ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  if (!ALLOWED_TYPES.test(meta.contentType)) throw badRequest('UNSUPPORTED_TYPE', 'Only JPEG/PNG/WebP/HEIC images, PDF and CSV are accepted');
  const sha256 = sha256Hex(data);
  if (meta.expectedSha256 && meta.expectedSha256.toLowerCase() !== sha256) {
    throw badRequest('CHECKSUM_MISMATCH', 'Uploaded bytes do not match the declared SHA-256 (corrupted capture?)');
  }
  const id = uuidv7();
  const now = new Date();
  const key = `${meta.orgId}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}`;
  await S.adapters.storage.put(key, data, meta.contentType);
  await S.db.system((sql) =>
    sql.query(
      `INSERT INTO core.files (id, org_id, owner_user_id, purpose, doc_type, title, entity_type, entity_id, filename, content_type, size_bytes, sha256, storage_key, retention_tier, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [id, meta.orgId, meta.ownerUserId ?? null, meta.purpose, meta.docType ?? null, meta.title ?? null, meta.entityType ?? null, meta.entityId ?? null, meta.filename.slice(0, 200), meta.contentType, data.length, sha256, key, meta.retentionTier ?? 'OPERATIONAL', meta.expiresAt ?? null],
    ),
  );
  return { id, sha256, sizeBytes: data.length, contentType: meta.contentType, filename: meta.filename };
}

export interface FileRow {
  id: string;
  org_id: string;
  purpose: string;
  doc_type: string | null;
  entity_type: string | null;
  entity_id: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  storage_key: string;
  deleted_at: Date | null;
}

export async function fileRow(sql: Sql, id: string): Promise<FileRow | null> {
  return sql.maybe<FileRow>(`SELECT * FROM core.files WHERE id = $1`, [id]);
}

export async function readFileBytes(row: FileRow): Promise<Buffer | null> {
  if (row.deleted_at) return null;
  return S.adapters.storage.get(row.storage_key);
}
