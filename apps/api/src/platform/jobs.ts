// PostgreSQL-backed job queue (FOR UPDATE SKIP LOCKED) and leader-safe recurring tasks.
// Promotion path (constitution Article III): pg-boss / Temporal when timer volume demands it.

import type { Sql } from '../db/client.ts';
import { S } from './services.ts';

type JobHandler = (payload: Record<string, unknown>) => Promise<void>;
const queues = new Map<string, JobHandler>();

export function registerJob(queue: string, fn: JobHandler) {
  queues.set(queue, fn);
}

export async function enqueue(sql: Sql, queue: string, payload: Record<string, unknown> = {}, opts: { runAt?: Date; dedupeKey?: string; maxAttempts?: number } = {}): Promise<void> {
  await sql.query(
    `INSERT INTO core.jobs (queue, payload, run_at, dedupe_key, max_attempts) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (queue, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('PENDING','RUNNING') DO NOTHING`,
    [queue, JSON.stringify(payload), (opts.runAt ?? new Date()).toISOString(), opts.dedupeKey ?? null, opts.maxAttempts ?? 5],
  );
}

export async function runDueJobs(limit = 20): Promise<number> {
  const jobs = await S.db.system((sql) =>
    sql.query<{ id: string; queue: string; payload: Record<string, unknown>; attempts: number; max_attempts: number }>(
      `UPDATE core.jobs j SET status = 'RUNNING', attempts = attempts + 1, locked_until = now() + interval '5 minutes'
         WHERE j.id IN (
           SELECT id FROM core.jobs
            WHERE (status = 'PENDING' AND run_at <= now()) OR (status = 'RUNNING' AND locked_until < now())
            ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING j.id, j.queue, j.payload, j.attempts, j.max_attempts`,
      [limit],
    ),
  );
  for (const job of jobs) {
    const fn = queues.get(job.queue);
    try {
      if (!fn) throw new Error(`No handler for queue ${job.queue}`);
      await fn(job.payload);
      await S.db.system((sql) => sql.query(`UPDATE core.jobs SET status = 'DONE', finished_at = now(), last_error = NULL WHERE id = $1`, [job.id]));
    } catch (e) {
      const msg = (e as Error).message?.slice(0, 2000) ?? 'error';
      S.log?.warn({ err: e, queue: job.queue }, 'job failed');
      await S.db.system((sql) =>
        sql.query(
          `UPDATE core.jobs SET status = CASE WHEN attempts >= max_attempts THEN 'DEAD' ELSE 'PENDING' END,
                  run_at = now() + make_interval(secs => least(3600, 5 * power(2, attempts))::int), last_error = $2 WHERE id = $1`,
          [job.id, msg],
        ),
      );
    }
  }
  return jobs.length;
}

// ---------------------------------------------------------------- recurring tasks
interface Task {
  name: string;
  everyMs: number;
  fn: () => Promise<void>;
  lastRunAt: number;
  lastOk: boolean | null;
  lastError: string | null;
  running: boolean;
}
const tasks = new Map<string, Task>();
const timers: NodeJS.Timeout[] = [];

export function schedule(name: string, everyMs: number, fn: () => Promise<void>) {
  tasks.set(name, { name, everyMs, fn, lastRunAt: 0, lastOk: null, lastError: null, running: false });
}

export async function runTask(name: string): Promise<void> {
  const t = tasks.get(name);
  if (!t) throw new Error(`Unknown task ${name}`);
  if (t.running) return;
  t.running = true;
  try {
    await t.fn();
    t.lastOk = true;
    t.lastError = null;
  } catch (e) {
    t.lastOk = false;
    t.lastError = (e as Error).message;
    S.log?.error({ err: e, task: name }, 'scheduled task failed');
  } finally {
    t.lastRunAt = Date.now();
    t.running = false;
  }
}

export function taskStatus() {
  return [...tasks.values()].map((t) => ({ name: t.name, everyMs: t.everyMs, lastRunAt: t.lastRunAt ? new Date(t.lastRunAt).toISOString() : null, lastOk: t.lastOk, lastError: t.lastError }));
}

export function startWorkers(extraLoops: Array<{ everyMs: number; fn: () => Promise<unknown> }> = []) {
  const loop = (everyMs: number, fn: () => Promise<unknown>) => {
    let busy = false;
    const h = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await fn();
      } catch (e) {
        S.log?.error({ err: e }, 'worker loop failed');
      } finally {
        busy = false;
      }
    }, everyMs);
    h.unref();
    timers.push(h);
  };
  loop(1000, () => runDueJobs());
  for (const l of extraLoops) loop(l.everyMs, l.fn);
  for (const t of tasks.values()) loop(t.everyMs, () => runTask(t.name));
}

export function stopWorkers() {
  for (const h of timers.splice(0)) clearInterval(h);
}
