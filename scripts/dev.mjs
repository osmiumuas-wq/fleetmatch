// Runs the API (with watch) and the web dev server together, with prefixed output.
// Ctrl+C stops both. Requires Node 24+.

import { spawn } from 'node:child_process';

const [major] = process.versions.node.split('.').map(Number);
if (major < 24) {
  console.error(`FleetMatch needs Node 24 or newer (you have ${process.versions.node}).`);
  process.exit(1);
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const procs = [
  { name: 'api', color: '\x1b[36m', args: ['run', 'dev', '-w', '@fleetmatch/api'] },
  { name: 'web', color: '\x1b[35m', args: ['run', 'dev', '-w', '@fleetmatch/web'] },
];

const children = procs.map((p) => {
  const child = spawn(npm, p.args, { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', env: { ...process.env, FORCE_COLOR: '1' } });
  const prefix = `${p.color}[${p.name}]\x1b[0m `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) out.write(prefix + l + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${prefix}exited with code ${code}`);
    shutdown(code ?? 0);
  });
  return child;
});

console.log('\nFleetMatch dev: web http://localhost:5173 · API http://localhost:4000 · docs http://localhost:4000/docs\n');

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (!c.killed) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
