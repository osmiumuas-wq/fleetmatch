// Dependency licence gate (DEC-015).
// Runtime dependencies — everything shipped in the production image — must carry a Category-1 permissive licence.
// Build-only tooling may additionally use weak-copyleft licences (e.g. MPL-2.0 in the CSS compiler) because it is
// never distributed. Anything else fails the build and must be reviewed.

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const RUNTIME_OK = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'PostgreSQL', 'ISC', 'Unlicense', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0']);
const BUILD_OK = new Set([...RUNTIME_OK, 'MPL-2.0', 'CC-BY-4.0', 'Python-2.0', 'Zlib']);

function npmLs(omitDev) {
  const args = ['ls', '--all', '--parseable', ...(omitDev ? ['--omit=dev'] : [])];
  try {
    return execSync(`npm ${args.join(' ')}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    return e.stdout ?? ''; // npm ls exits non-zero on extraneous/peer warnings but still prints the tree
  }
}

const paths = (out) => new Set(out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('node_modules')).map((l) => resolve(l)));
const runtime = paths(npmLs(true));
const all = paths(npmLs(false));

function licence(pkg) {
  const l = pkg.license ?? pkg.licenses;
  if (!l) return 'UNKNOWN';
  if (typeof l === 'string') return l;
  if (Array.isArray(l)) return l.map((x) => x.type ?? x).join(' OR ');
  return l.type ?? 'UNKNOWN';
}

function allowed(expr, set) {
  const clean = expr.replace(/[()]/g, '').trim();
  if (clean.includes(' OR ')) return clean.split(' OR ').some((x) => allowed(x, set));
  if (clean.includes(' AND ')) return clean.split(' AND ').every((x) => allowed(x, set));
  return set.has(clean);
}

const counts = new Map();
const bad = [];
for (const dir of all) {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    continue;
  }
  if (!pkg.name || pkg.name.startsWith('@fleetmatch/')) continue;
  const lic = licence(pkg);
  const scope = runtime.has(dir) ? 'runtime' : 'build';
  counts.set(`${scope}:${lic}`, (counts.get(`${scope}:${lic}`) ?? 0) + 1);
  if (!allowed(lic, scope === 'runtime' ? RUNTIME_OK : BUILD_OK)) bad.push(`${pkg.name}@${pkg.version} (${scope}): ${lic}`);
}

console.log(`Licences (${runtime.size} runtime, ${all.size - runtime.size} build-only packages):`);
for (const [k, n] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) console.log(`  ${String(n).padStart(5)}  ${k}`);
if (bad.length) {
  console.error(`\n${bad.length} package(s) violate DEC-015:`);
  for (const b of [...new Set(bad)].sort()) console.error(`  - ${b}`);
  process.exit(1);
}
console.log('\nAll licences comply with DEC-015.');
