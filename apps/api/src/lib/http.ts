// HTTP helpers shared by route modules.

import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest, RawReplyDefaultExpression, RawRequestDefaultExpression, RawServerDefault } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type as T, type TSchema } from 'typebox';
import type { Actor } from '../platform/actor.ts';
import { unauthenticated } from './errors.ts';

// Fastify instance with the TypeBox type provider, so request bodies/params/queries are typed from their schemas.
export type App = FastifyInstance<RawServerDefault, RawRequestDefaultExpression<RawServerDefault>, RawReplyDefaultExpression<RawServerDefault>, FastifyBaseLogger, TypeBoxTypeProvider>;

declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor | null;
  }
}

export function auth(req: FastifyRequest): Actor {
  if (!req.actor) throw unauthenticated();
  return req.actor;
}

export const Uuid = T.String({ format: 'uuid' });
export const IdParams = T.Object({ id: Uuid });
export const Paging = T.Object({
  limit: T.Optional(T.Integer({ minimum: 1, maximum: 200, default: 50 })),
  offset: T.Optional(T.Integer({ minimum: 0, default: 0 })),
  q: T.Optional(T.String({ maxLength: 120 })),
  status: T.Optional(T.String({ maxLength: 60 })),
});

export function paging(q: { limit?: number; offset?: number } | undefined) {
  return { limit: Math.min(200, q?.limit ?? 50), offset: q?.offset ?? 0 };
}

export function nullable<S extends TSchema>(s: S) {
  return T.Union([s, T.Null()]);
}

export function sendCsv(reply: FastifyReply, filename: string, rows: Array<Record<string, unknown>>) {
  const cols = rows.length ? Object.keys(rows[0]!) : [];
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
    // Neutralise spreadsheet formula injection.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const body = [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${filename}"`).send(body);
}
