// Transactional outbox + in-process event dispatcher.
// Events are written in the same transaction as the state change (no dual-write), then delivered
// at-least-once to subscribers (notifications, webhooks, risk engine, analytics). Handlers must be idempotent.

import type { DomainEvent } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { S } from './services.ts';

export interface EventInput {
  type: DomainEvent;
  aggregateType: string;
  aggregateId: string;
  orgIds: string[];
  payload: Record<string, unknown>;
}

export interface OutboxEvent extends EventInput {
  id: string;
  seq: number;
  createdAt: string;
}

type Handler = (evt: OutboxEvent) => Promise<void>;
const handlers = new Map<string, Array<{ name: string; fn: Handler }>>();

export function on(type: DomainEvent | '*', name: string, fn: Handler) {
  const list = handlers.get(type) ?? [];
  if (!list.some((h) => h.name === name)) list.push({ name, fn });
  handlers.set(type, list);
}

let kickTimer: NodeJS.Timeout | null = null;
let draining = false;
let enabled = true;

export function setDispatchEnabled(v: boolean) {
  enabled = v;
  if (!v && kickTimer) {
    clearTimeout(kickTimer);
    kickTimer = null;
  }
}

export async function emit(sql: Sql, evt: EventInput): Promise<void> {
  await sql.query(
    `INSERT INTO core.outbox (event_type, aggregate_type, aggregate_id, org_ids, payload) VALUES ($1, $2, $3, $4, $5)`,
    [evt.type, evt.aggregateType, evt.aggregateId, [...new Set(evt.orgIds.filter(Boolean))], JSON.stringify(evt.payload)],
  );
  sql.onCommit(() => kick());
}

// Debounced nudge so events produced by a request are processed promptly after commit.
export function kick() {
  if (!enabled || kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void drainOutbox().catch((e) => S.log?.error({ err: e }, 'outbox drain failed'));
  }, 25);
}

// Claims a batch with a lease (available_at in the future) so a crashed worker's events are retried.
export async function drainOutbox(batch = 50): Promise<number> {
  if (draining) return 0;
  draining = true;
  let total = 0;
  try {
    for (;;) {
      const events = await S.db.system((sql) =>
        sql.query<{ id: string; seq: number; event_type: string; aggregate_type: string; aggregate_id: string; org_ids: string[]; payload: Record<string, unknown>; attempts: number; created_at: Date }>(
          `UPDATE core.outbox o SET available_at = now() + interval '60 seconds', attempts = attempts + 1
             WHERE o.id IN (SELECT id FROM core.outbox WHERE status = 'PENDING' AND available_at <= now() ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED)
           RETURNING o.id, o.seq, o.event_type, o.aggregate_type, o.aggregate_id, o.org_ids, o.payload, o.attempts, o.created_at`,
          [batch],
        ),
      );
      if (!events.length) break;
      events.sort((a, b) => a.seq - b.seq);
      for (const row of events) {
        const evt: OutboxEvent = {
          id: row.id,
          seq: Number(row.seq),
          type: row.event_type as DomainEvent,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          orgIds: row.org_ids,
          payload: row.payload,
          createdAt: new Date(row.created_at).toISOString(),
        };
        const subs = [...(handlers.get(evt.type) ?? []), ...(handlers.get('*') ?? [])];
        const errors: string[] = [];
        for (const h of subs) {
          try {
            await h.fn(evt);
          } catch (e) {
            errors.push(`${h.name}: ${(e as Error).message}`);
            S.log?.warn({ err: e, event: evt.type, handler: h.name }, 'event handler failed');
          }
        }
        await S.db.system((sql) =>
          errors.length === 0
            ? sql.query(`UPDATE core.outbox SET status = 'DONE', processed_at = now(), last_error = NULL WHERE id = $1`, [row.id])
            : sql.query(
                `UPDATE core.outbox SET status = CASE WHEN attempts >= 8 THEN 'DEAD' ELSE 'PENDING' END,
                        available_at = now() + make_interval(secs => least(3600, power(2, attempts))::int), last_error = $2 WHERE id = $1`,
                [row.id, errors.join('; ').slice(0, 2000)],
              ),
        );
        total++;
      }
      if (events.length < batch) break;
    }
  } finally {
    draining = false;
  }
  return total;
}
