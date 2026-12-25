// Runs every suite in this folder, one after the other (they share one server and one database),
// prints each suite's failures and summary line, and exits non-zero if any suite failed.
//   node e2e/run-all.mjs            all suites
//   node e2e/run-all.mjs auth pages only these
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const FIRST = ['money', 'booking', 'auth', 'dashboard', 'pages']; // this order; anything else in the folder follows
const present = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !['lib.mjs', 'clock.mjs', 'fakes.mjs', 'run-all.mjs', 'static.mjs'].includes(f)).map((f) => f.slice(0, -4));
const wanted = process.argv.slice(2).map((a) => a.replace(/\.mjs$/, ''));
const suites = [...FIRST.filter((s) => present.includes(s)), ...present.filter((s) => !FIRST.includes(s)).sort()].filter((s) => !wanted.length || wanted.includes(s));
for (const w of wanted) if (!present.includes(w)) console.log(`(no suite called ${w})`);

function run(suite) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join(dir, `${suite}.mjs`)], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => done({ suite, code, out, seconds: Math.round((Date.now() - started) / 1000) }));
  });
}

const results = [];
for (const suite of suites) {
  process.stdout.write(`▶ ${suite} …\n`);
  const r = await run(suite);
  const lines = r.out.trim().split('\n');
  // The summary is the suite's last "<name>: x/y passed" line; a crashed suite has none.
  r.summary = [...lines].reverse().find((l) => /^\S+: \d+\/\d+ passed$/.test(l)) ?? `${suite}: crashed (exit ${r.code}) — ${lines.slice(-3).join(' / ').slice(0, 300)}`;
  for (const l of lines) if (l.startsWith('FAIL') || l.startsWith('NOTE') || l.startsWith('SKIP')) console.log('  ' + l);
  console.log(`  ${r.summary} (${r.seconds} s)`);
  results.push(r);
}

console.log('\n──────── summary ────────');
for (const r of results) console.log(`${r.code === 0 ? '✔' : '✘'} ${r.summary}`);
const failed = results.filter((r) => r.code !== 0);
console.log(failed.length ? `\n${failed.length} of ${results.length} suites failed: ${failed.map((r) => r.suite).join(', ')}` : `\nall ${results.length} suites passed`);
process.exitCode = failed.length ? 1 : 0;
