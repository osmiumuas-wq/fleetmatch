// Append-only, hash-chained audit trail (chain computed by a PostgreSQL trigger).

import type { Sql } from '../db/client.ts';
import type { Actor } from './actor.ts';

const SENSITIVE = /(password|token|secret|otp|pin|pan|aadhaar|account_number|dl_number|phone|email|cogs|platform_fee|ceiling)/i;

export function scrub(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE.test(k) ? '[REDACTED]' : scrub(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

export interface AuditInput {
  action: string;
  entityType?: string;
  entityId?: string;
  orgId?: string | null; // the organisation whose data was touched (defaults to the actor's org)
  summary?: string;
  data?: Record<string, unknown>;
}

export async function audit(sql: Sql, actor: Actor | null, input: AuditInput): Promise<void> {
  await sql.query(
    `INSERT INTO core.audit_log (org_id, actor_user_id, actor_org_id, actor_type, action, entity_type, entity_id, summary, data, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      input.orgId ?? actor?.orgId ?? null,
      actor?.userId ?? null,
      actor?.orgId ?? null,
      actor ? (actor.kind === 'apikey' ? 'API_KEY' : 'USER') : 'SYSTEM',
      input.action,
      input.entityType ?? null,
      input.entityId ?? null,
      input.summary ?? null,
      JSON.stringify(scrub(input.data ?? {})),
      actor?.ip ?? null,
    ],
  );
}
