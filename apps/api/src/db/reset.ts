// Development reset: deletes the embedded PGlite database and stored files so the next start re-runs
// migrations and re-seeds the demo network. Refuses to touch a real PostgreSQL server or a production config.

import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfig } from '../config.ts';

const cfg = loadConfig();
if (cfg.isProd) {
  console.error('db:reset is disabled when NODE_ENV=production.');
  process.exit(1);
}
if (!cfg.databaseUrl.startsWith('pglite://')) {
  console.error(`db:reset only resets the embedded PGlite database. DATABASE_URL is "${cfg.databaseUrl.replace(/\/\/[^@]*@/, '//***@')}".`);
  console.error('For PostgreSQL, drop and recreate the database yourself (for example: dropdb fleetmatch && createdb fleetmatch).');
  process.exit(1);
}
const dataDir = resolve(cfg.databaseUrl.slice('pglite://'.length));
const filesDir = resolve(cfg.storageDir);
for (const dir of [dataDir, filesDir]) {
  await rm(dir, { recursive: true, force: true });
  console.log(`removed ${dir}`);
}
console.log('Done. Start the API again to migrate and seed a fresh demo network.');
