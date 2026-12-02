// Smoke test against a real PostgreSQL server: boots the API (migrations + demo seed), signs in as several
// roles and checks the main read paths. Usage: DATABASE_URL=postgres://… node scripts/smoke-postgres.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const url = process.env.DATABASE_URL;
if (!url?.startsWith('postgres') && !url?.startsWith('pglite://')) {
  console.error('Set DATABASE_URL=postgres://user:pass@host:port/db (or pglite://<dir> for a local dry run)');
  process.exit(1);
}
const port = Number(process.env.SMOKE_PORT ?? 4100);
const base = `http://127.0.0.1:${port}`;
const apiDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api');
const child = spawn(process.execPath, ['src/server.ts'], {
  cwd: apiDir,
  env: { ...process.env, PORT: String(port), API_BASE_URL: base, NODE_ENV: 'development', SEED_DEMO: 'true', SIMULATOR: process.env.SIMULATOR ?? 'false', WORKERS: process.env.WORKERS ?? 'false', LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const stop = (code) => {
  child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
};

async function waitReady() {
  for (let i = 0; i < 180; i++) {
    try {
      const r = await fetch(`${base}/health/ready`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('API did not become ready within 180 s');
}

async function session(email) {
  const r = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fm-csrf': '1' }, body: JSON.stringify({ email, password: 'fleetmatch123' }) });
  if (!r.ok) throw new Error(`login ${email}: ${r.status} ${await r.text()}`);
  const cookie = r.headers.get('set-cookie')?.split(';')[0];
  return async (path) => {
    const res = await fetch(base + path, { headers: { cookie } });
    if (!res.ok) throw new Error(`${email} GET ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
}

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
};

try {
  await waitReady();
  const ops = await session('ops@fleetmatch.in');
  const tower = await ops('/api/v1/ops/tower');
  check('control tower', tower.kpi.active > 0, `${tower.kpi.active} active trips`);
  const fin = await ops('/api/v1/ops/finance');
  check('escrow reconciliation healthy', ['HEALTHY_ZERO_DRIFT', 'NEVER_RUN'].includes(fin.recon.status), fin.recon.status);
  const audit = await ops('/api/v1/ops/audit?limit=5');
  check('audit hash chain intact', audit.verification.first_broken === null, `${audit.verification.checked} entries`);

  const shipper = await session('priya@sundaramtextiles.in');
  const trips = await shipper('/api/v1/trips?limit=200');
  check('shipper sees own trips', trips.length > 0, `${trips.length}`);
  const carrier = await session('senthil@namakkalroadways.in');
  const ctrips = await carrier('/api/v1/trips?limit=200');
  check('carrier sees its trips', ctrips.length > 0, `${ctrips.length}`);
  const other = await session('arjun@kaveriagro.in');
  const otrips = await other('/api/v1/trips?limit=200');
  const overlap = otrips.filter((t) => trips.some((s) => s.id === t.id)).length;
  check('no cross-shipper visibility', overlap === 0, `${overlap} shared rows`);
  await carrier('/api/v1/loadboard');
  check('load board', true);
} catch (e) {
  check('smoke run', false, e.message);
}
stop(failures.length ? 1 : 0);
