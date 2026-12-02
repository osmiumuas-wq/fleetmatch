// Database access layer.
//
// Two backends behind one interface:
//   * PGlite  (PostgreSQL compiled to WASM, in-process) for local development and tests — no Docker needed.
//   * pg Pool (node-postgres) for production PostgreSQL 17+.
//
// Two transaction flavours:
//   * db.tx(ctx, fn)  — tenant transaction: sets app.org_id / app.user_id / app.org_type / app.platform as
//                       transaction-local GUCs and drops to role fm_app, so FORCE ROW LEVEL SECURITY applies (P7).
//   * db.system(fn)   — owner transaction used by workers and by multi-party commands whose authorisation
//                       has already been checked in application code (e.g. awarding a tender writes rows
//                       for shipper, carrier and platform at once).

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import pg from 'pg';

export interface TenantContext {
  orgId: string;
  userId?: string | null;
  orgType: string;
  platform?: boolean;
}

export interface Sql {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(text: string, params?: unknown[]): Promise<T>;
  maybe<T = Row>(text: string, params?: unknown[]): Promise<T | null>;
  exec(text: string): Promise<void>;
  onCommit(fn: () => void | Promise<void>): void;
  readonly mode: 'tenant' | 'system';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export class NotFoundRowError extends Error {
  readonly sqlText: string;
  constructor(sqlText: string) {
    super('Expected one row, got none');
    this.sqlText = sqlText;
  }
}

interface Driver {
  kind: 'pglite' | 'pg';
  query(text: string, params?: unknown[]): Promise<Row[]>;
  exec(text: string): Promise<void>;
  transaction<T>(fn: (run: (text: string, params?: unknown[]) => Promise<Row[]>, exec: (text: string) => Promise<void>) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const txStore = new AsyncLocalStorage<{ mode: string }>();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// int8 -> number. Money is integer minor units; values beyond 2^53 paise (~₹90 trillion) are a data error.
function parseInt8(v: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 value ${v} exceeds the safe integer range`);
  return n;
}

function makeSql(run: (t: string, p?: unknown[]) => Promise<Row[]>, exec: (t: string) => Promise<void>, mode: 'tenant' | 'system', hooks: Array<() => void | Promise<void>>): Sql {
  return {
    mode,
    query: (t, p) => run(t, p) as Promise<never[]>,
    async one(t, p) {
      const rows = await run(t, p);
      if (!rows.length) throw new NotFoundRowError(t);
      return rows[0] as never;
    },
    async maybe(t, p) {
      const rows = await run(t, p);
      return (rows[0] ?? null) as never;
    },
    exec,
    onCommit(fn) {
      hooks.push(fn);
    },
  };
}

// ---------------------------------------------------------------- PGlite driver
async function pgliteDriver(url: string): Promise<Driver> {
  const dataDir = url.startsWith('pglite://') ? url.slice('pglite://'.length) : undefined;
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const db = await PGlite.create(dataDir ? dataDir : undefined, {
    extensions: { btree_gist },
    parsers: {
      20: parseInt8,
      1700: (v: string) => Number(v), // numeric -> number (never used for money)
      1082: (v: string) => v, // date -> 'YYYY-MM-DD'
    },
  });
  return {
    kind: 'pglite',
    async query(text, params) {
      const r = await db.query<Row>(text, params as unknown[]);
      return r.rows;
    },
    async exec(text) {
      await db.exec(text);
    },
    async transaction(fn) {
      return db.transaction(async (tx) =>
        fn(
          async (t, p) => (await tx.query<Row>(t, p as unknown[])).rows,
          async (t) => {
            await tx.exec(t);
          },
        ),
      );
    },
    async close() {
      await db.close();
    },
  };
}

// ---------------------------------------------------------------- node-postgres driver
function pgDriver(url: string, max: number): Driver {
  pg.types.setTypeParser(20, parseInt8);
  pg.types.setTypeParser(1700, (v: string) => Number(v));
  pg.types.setTypeParser(1082, (v: string) => v);
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, statement_timeout: 15_000 });
  return {
    kind: 'pg',
    async query(text, params) {
      return (await pool.query(text, params as unknown[])).rows;
    },
    async exec(text) {
      await pool.query(text);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(
          async (t, p) => (await client.query(t, p as unknown[])).rows,
          async (t) => {
            await client.query(t);
          },
        );
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

export class Database {
  private readonly driver: Driver;
  private constructor(driver: Driver) {
    this.driver = driver;
  }

  static async connect(url: string, opts: { poolSize?: number } = {}): Promise<Database> {
    const driver = url.startsWith('postgres://') || url.startsWith('postgresql://') ? pgDriver(url, opts.poolSize ?? 20) : await pgliteDriver(url === 'memory://' ? 'memory://' : url);
    return new Database(driver);
  }

  get kind() {
    return this.driver.kind;
  }

  private async run<T>(mode: 'tenant' | 'system', ctx: TenantContext | null, fn: (sql: Sql) => Promise<T>): Promise<T> {
    if (ctx && !UUID_RE.test(ctx.orgId)) {
      // Fail loud before touching the database: RLS on an empty result set would otherwise pass silently.
      throw Object.assign(new Error('RLS_CONTEXT_MISSING: tenant org id is not set'), { code: 'RLS_CONTEXT_MISSING' });
    }
    if (txStore.getStore()) {
      // PGlite has a single connection; a nested transaction would deadlock. Pass the Sql handle down instead.
      throw new Error('NESTED_TRANSACTION: pass the existing Sql handle instead of opening a new transaction');
    }
    const hooks: Array<() => void | Promise<void>> = [];
    const result = await txStore.run({ mode }, () =>
      this.driver.transaction(async (run, exec) => {
        await run("SELECT set_config('lock_timeout', '2000ms', true)");
        if (ctx) {
          await run(
            "SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true), set_config('app.org_type', $3, true), set_config('app.platform', $4, true)",
            [ctx.orgId, ctx.userId ?? '', ctx.orgType, ctx.platform ? 'on' : 'off'],
          );
          await exec('SET LOCAL ROLE fm_app');
        }
        return fn(makeSql(run, exec, mode, hooks));
      }),
    );
    for (const h of hooks) {
      try {
        await h();
      } catch {
        // post-commit hooks are best-effort (e.g. nudging the outbox dispatcher)
      }
    }
    return result;
  }

  tx<T>(ctx: TenantContext, fn: (sql: Sql) => Promise<T>): Promise<T> {
    return this.run('tenant', ctx, fn);
  }

  system<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
    return this.run('system', null, fn);
  }

  // Autocommit owner query for simple reads outside a transaction.
  async query<T = Row>(text: string, params?: unknown[]): Promise<T[]> {
    if (txStore.getStore()) throw new Error('NESTED_TRANSACTION: autocommit query issued inside an open transaction; use the Sql handle');
    return (await this.driver.query(text, params)) as T[];
  }

  async exec(text: string): Promise<void> {
    await this.driver.exec(text);
  }

  inTransaction(): boolean {
    return !!txStore.getStore();
  }

  close() {
    return this.driver.close();
  }
}
