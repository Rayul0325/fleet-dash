#!/usr/bin/env node
// Developer tool: run the Windows collector on a device over SSH for a while and record what it
// prints (spec 4.4, plan T4 "녹화본"). Read-only on the device. Not used by the hub.
//
//   node collectors/windows/record.js --host win3 --seconds 40 --out test/fixtures/windows/win3-normal
//       [--fail net,gpu]       force these query groups to fail (test switch in the script copy sent)
//       [--fail-names a/b/c,d/e/f]  drop these series names after their group ran (test switch):
//                              the script must report them in f
//       [--down-adapters yes]  also announce adapters that are down (test switch; Korean adapter names)
//       [--hangup kill|close]  how the session ends (default kill: SIGKILL of the local ssh)
//
// Writes <out>.ndjson (the exact bytes the device printed), <out>.times.json (receive time of
// each line in ms since the first byte, same order as the lines) and <out>.meta.json.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { remoteCommand, stdinPayload, readScript } from './index.js';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const host = args.get('host');
const seconds = Number(args.get('seconds') ?? 40);
const out = args.get('out');
const fail = (args.get('fail') ?? '').split(',').filter(Boolean);
const failNames = (args.get('fail-names') ?? '').split(',').filter(Boolean);
const hangup = args.get('hangup') ?? 'kill';
const downAdapters = args.get('down-adapters') === 'yes';
if (!host || !out) {
  console.error('usage: record.js --host <ssh name> --out <path prefix> [--seconds N] [--fail a,b] [--fail-names x,y] [--down-adapters yes] [--hangup kill|close]');
  process.exit(2);
}

let script = readScript();
if (fail.length > 0) {
  const quoted = fail.map((g) => `'${g}'`).join(', ');
  const replaced = script.replace(/^\$TestFailGroups = @\(\)/m, () => `$TestFailGroups = @(${quoted})`);
  if (replaced === script) throw new Error('could not set the test switch in the script copy');
  script = replaced;
}

if (failNames.length > 0) {
  const quoted = failNames.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');
  const replaced = script.replace(/^\$TestFailNames = @\(\)/m, () => `$TestFailNames = @(${quoted})`);
  if (replaced === script) throw new Error('could not set the name test switch in the script copy');
  script = replaced;
}

if (downAdapters) {
  const replaced = script.replace(/^\$TestIncludeDownAdapters = \$false/m, () => '$TestIncludeDownAdapters = $true');
  if (replaced === script) throw new Error('could not set the adapter test switch in the script copy');
  script = replaced;
}

const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, ...remoteCommand], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
const chunks = [];
const lineTimes = [];
let pending = Buffer.alloc(0);
let t0 = null;
const spawnedAt = Date.now();
child.stdout.on('data', (d) => {
  const now = Date.now();
  if (t0 === null) t0 = now;
  chunks.push(d);
  pending = Buffer.concat([pending, d]);
  let nl;
  while ((nl = pending.indexOf(0x0a)) >= 0) {
    lineTimes.push(now - t0);
    pending = pending.subarray(nl + 1);
  }
});
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d.toString('utf8').slice(0, 300)}\n`));
child.on('exit', (code, sig) => console.error(`ssh exited code=${code} signal=${sig}`));
child.stdin.write(stdinPayload(script));

setTimeout(() => {
  if (hangup === 'close') child.stdin.end();
  else child.kill('SIGKILL');
  setTimeout(() => {
    const raw = Buffer.concat(chunks);
    writeFileSync(`${out}.ndjson`, raw);
    writeFileSync(`${out}.times.json`, `${JSON.stringify(lineTimes)}\n`);
    const meta = { host, seconds, startToFirstByteMs: t0 === null ? null : t0 - spawnedAt, fail, failNames, downAdapters, hangup };
    writeFileSync(`${out}.meta.json`, `${JSON.stringify(meta)}\n`);
    console.error(`recorded ${raw.length} bytes, ${lineTimes.length} lines -> ${out}.ndjson`);
    if (hangup === 'close') child.kill('SIGKILL');
    process.exit(0);
  }, 500);
}, seconds * 1000);
