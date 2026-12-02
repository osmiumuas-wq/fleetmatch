import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from './client.ts';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export interface MigrationResult {
  applied: string[];
  skipped: number;
}

// Forward-only, checksum-verified migrations. Each file runs in its own transaction.
export async function migrate(db: Database, log: (msg: string) => void = () => undefined): Promise<MigrationResult> {
  await db.exec(`CREATE TABLE IF NOT EXISTS public.fm_schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const applied = new Map((await db.query<{ version: string; checksum: string }>('SELECT version, checksum FROM public.fm_schema_migrations')).map((r) => [r.version, r.checksum]));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const result: MigrationResult = { applied: [], skipped: 0 };
  for (const file of files) {
    const sqlText = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const checksum = createHash('sha256').update(sqlText).digest('hex');
    const prior = applied.get(file);
    if (prior) {
      if (prior !== checksum) throw new Error(`Migration ${file} was modified after being applied (checksum mismatch). Create a new migration instead.`);
      result.skipped++;
      continue;
    }
    const started = Date.now();
    await db.system(async (sql) => {
      await sql.exec(sqlText);
      await sql.query('INSERT INTO public.fm_schema_migrations (version, checksum) VALUES ($1, $2)', [file, checksum]);
    });
    log(`migration ${file} applied in ${Date.now() - started} ms`);
    result.applied.push(file);
  }
  return result;
}
