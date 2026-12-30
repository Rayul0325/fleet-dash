#!/usr/bin/env node
// Records the output of every command collectors/mac/collect.sh runs, from THIS Mac, into a
// fixture directory the collector can replay (FLEET_MAC_FIXTURES=<dir>).
//
//   node test/fixtures/mac/record.mjs <out-dir> [samples=8] [interval-seconds=2] [--iokit-only]
//
// `--iokit-only` records just the I/O registry reader (iokit.<n>.out) into an existing set: it runs the
// very JavaScript text that collect.sh embeds, through osascript, once per interval, and keeps its reply
// lines. Call 1 is the discovery reading, call 2 the baseline, calls 3.. are rounds, so samples+2 are taken.
//
// File naming (see collectors/mac/README.md): <label>.<n>.out is what the n-th call of the
// command <label> printed; <label>.out is used for every call without a numbered file.
// Personal data is removed while recording: hardware serials and UUIDs, MAC and IP addresses,
// the user name, the host name, and every process except a short list (see trimProcs).
//
// Read-only: it only runs the same read-only commands as the collector.

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

const iokitOnly = process.argv.includes('--iokit-only');
const [, , outDir, samplesArg, intervalArg] = process.argv.filter((a) => a !== '--iokit-only');
if (!outDir) {
  console.error('usage: record.mjs <out-dir> [samples] [interval-seconds]');
  process.exit(2);
}
const SAMPLES = Number(samplesArg ?? 8);
const INTERVAL = Number(intervalArg ?? 2);
mkdirSync(outDir, { recursive: true });

const ioregArgs = (cls) => ['-r', '-d', '0', '-w', '0', '-y', '-c', cls];
const COMMANDS = {
  vm_stat: ['/usr/bin/vm_stat'],
  sysctl_mem: ['/usr/sbin/sysctl', 'vm.swapusage', 'kern.memorystatus_level'],
  netstat: ['/usr/sbin/netstat', '-inb'],
  ioreg_gpu: ['/usr/sbin/ioreg', ...ioregArgs('IOAccelerator')],
  ioreg_blk: ['/usr/sbin/ioreg', ...ioregArgs('IOBlockStorageDriver')],
  ioreg_batt: ['/usr/sbin/ioreg', ...ioregArgs('AppleSmartBattery')],
  df: ['/bin/df', '-kPl'],
  boottime: ['/usr/sbin/sysctl', 'kern.boottime'],
  ps: ['/bin/ps', '-Aco', 'pid,time,rss,comm'],
};
const ONCE = {
  ifconfig: ['/sbin/ifconfig', '-lu'],
  mount: ['/sbin/mount'],
  diskutil: ['/usr/sbin/diskutil', 'list', 'internal'],
  sysctl_hw: ['/usr/sbin/sysctl', 'hw.model', 'machdep.cpu.brand_string', 'hw.ncpu', 'hw.memsize'],
  sysprof: ['/usr/sbin/system_profiler', 'SPHardwareDataType', '-json'],
  sw_vers: ['/usr/bin/sw_vers'],
  hostname: ['/bin/hostname'],
};

const user = userInfo().username;
const run = (argv) => {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
  return r.stdout ?? '';
};

const scrub = {
  netstat: (t) =>
    t
      .replace(/\b[0-9a-f]{2}(:[0-9a-f]{2}){5}\b/gi, '00:00:00:00:00:00')
      .replace(/\b(\d{1,3}\.){3}\d{1,3}\b/g, '192.0.2.1')
      .replace(/\b[0-9a-f]{1,4}(:[0-9a-f]{0,4}){2,}\b/gi, 'fe80::1')
      .replace(/\bmacbook-pro\b/gi, 'test-mac'),
  mount: (t) => t.split(user).join('user'),
  hostname: () => 'test-mac.local\n',
  sysprof: (t) => {
    const row = JSON.parse(t).SPHardwareDataType[0];
    const keep = { _name: row._name, chip_type: row.chip_type, machine_model: row.machine_model, machine_name: row.machine_name, number_processors: row.number_processors, physical_memory: row.physical_memory };
    return JSON.stringify({ SPHardwareDataType: [keep] }, null, 2) + '\n';
  },
  ioreg_gpu: (t) => keepLines(t, /^\+-o |"PerformanceStatistics"|"model" =|"gpu-core-count"|^\s*[{}]\s*$/),
  ioreg_blk: (t) => keepLines(t, /^\+-o |"Statistics" =|^\s*[{}]\s*$/),
  // The battery registry entry carries the pack serial number: keep only what the collector reads.
  ioreg_batt: (t) => keepLines(t, /^\+-o AppleSmartBattery |"BatteryInstalled"|"ExternalConnected"|"CurrentCapacity" =|"IsCharging" =|"FullyCharged" =|"CycleCount"|"BatteryData" =|^\s*[{}]\s*$/),
};

function keepLines(text, re) {
  // Only top-level objects: children (indented +-o lines) are dropped with everything inside them.
  return text
    .split('\n')
    .filter((l) => !/^\s+\|?\s*\+-o /.test(l) && re.test(l))
    .join('\n') + '\n';
}

// Keep a small, realistic subset of the process list: the biggest memory users and CPU
// users of the recording plus a few others, the same pids in every sample.
function trimProcs(samples) {
  const parse = (t) =>
    t.split('\n').flatMap((l) => {
      const m = /^\s*(\d+)\s+([\d:.]+)\s+(\d+)\s+(\S.*?)\s*$/.exec(l);
      return m ? [{ pid: Number(m[1]), secs: m[2].split(':').reduce((a, x) => a * 60 + Number(x), 0), rss: Number(m[3]), line: l }] : [];
    });
  const parsed = samples.map(parse);
  const first = new Map(parsed[0].map((p) => [p.pid, p]));
  const last = parsed.at(-1);
  const delta = last.filter((p) => first.has(p.pid)).map((p) => ({ pid: p.pid, d: p.secs - first.get(p.pid).secs }));
  const pick = new Set();
  [...parsed[0]].sort((a, b) => b.rss - a.rss).slice(0, 8).forEach((p) => pick.add(p.pid));
  delta.sort((a, b) => b.d - a.d).slice(0, 8).forEach((p) => pick.add(p.pid));
  parsed[0].filter((p) => p.pid < 400).slice(0, 4).forEach((p) => pick.add(p.pid));
  const header = samples[0].split('\n')[0];
  return samples.map((t) => [header, ...parse(t).filter((p) => pick.has(p.pid)).map((p) => p.line)].join('\n') + '\n');
}

function volumesListing() {
  const lines = [];
  for (const e of readdirSync('/Volumes')) {
    try {
      lines.push(`${e}\t${readlinkSync(join('/Volumes', e))}`);
    } catch {
      /* not a symlink */
    }
  }
  return lines.join('\n') + '\n';
}

const write = (name, text) => writeFileSync(join(outDir, name), text);
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

// The I/O registry reader: the JavaScript text is taken from collect.sh itself.
async function recordIokit() {
  const script = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../collectors/mac/collect.sh'), 'utf8');
  const js = /my \$IOK_JS = q\{\n([\s\S]*?)\n\};/.exec(script)?.[1];
  if (!js) throw new Error('reader script not found in collect.sh');
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', js], { stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  const waiting = [];
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      waiting.shift()?.(line);
    }
  });
  const total = SAMPLES + 2;
  for (let n = 1; n <= total; n++) {
    const reply = new Promise((res) => waiting.push(res));
    child.stdin.write(`${n}\n`);
    const line = await reply;
    write(`iokit.${n}.out`, line + '\n');
    if (n < total) await sleep(INTERVAL);
  }
  child.stdin.end();
  await new Promise((res) => child.on('close', res));
  console.log(`recorded ${total} reader replies into ${outDir}`);
}
if (iokitOnly) {
  await recordIokit();
  process.exit(0);
}

// The iostat stream: one header, the since-boot record, then SAMPLES+1 real records.
const io = spawn('/usr/sbin/iostat', ['-n', '0', '-C', '-w', String(INTERVAL), '-c', String(SAMPLES + 2)], { stdio: ['ignore', 'pipe', 'ignore'] });
let ioText = '';
io.stdout.on('data', (d) => (ioText += d));
const ioDone = new Promise((res) => io.on('close', res));

for (const [label, argv] of Object.entries(ONCE)) {
  const t = run(argv);
  write(`${label}.out`, (scrub[label] ?? ((x) => x))(t));
}
write('volumes.out', volumesListing());

const procSamples = [];
for (let i = 1; i <= SAMPLES; i++) {
  for (const [label, argv] of Object.entries(COMMANDS)) {
    const t = run(argv);
    if (label === 'ps') {
      procSamples.push(t);
      continue;
    }
    write(`${label}.${i}.out`, (scrub[label] ?? ((x) => x))(t));
  }
  if (i < SAMPLES) await sleep(INTERVAL);
}
trimProcs(procSamples).forEach((t, i) => write(`ps.${i + 1}.out`, t));
await ioDone;
write('iostat.stream', ioText);
await recordIokit();
console.log(`recorded ${SAMPLES} samples into ${outDir}`);
