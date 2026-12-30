// Tests for the macOS collector (collect.sh).
//
// Fixture mode (FLEET_MAC_FIXTURES=<dir>) replays recorded command outputs instead of running
// commands, with a fake clock, so every number below is exact. The recordings come from a real
// Apple Silicon MacBook (test/fixtures/mac/real, made by test/fixtures/mac/record.mjs). The
// expected values were computed independently from those recordings with a second program
// (python arithmetic over the raw files), not copied from the collector output.
//
// GPU load, disk counters and the memory figures (vm_stat / sysctl values) come from the reader (a long-lived
// osascript process) when the recording set has `iokit.<n>.out` files, else from the recorded `ioreg`, `vm_stat`
// and `sysctl` outputs (the fallback). iokit.1 is the discovery reading, iokit.2 the baseline, iokit.3.. the rounds.
//
// Tests that run real commands on this machine are skipped unless FLEET_MAC_LIVE=1.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, parseDeviceLine, parseHelperLine } from '../../hub/contract.js';
import { localCommand, readScript, remoteCommand, scriptPath } from './index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const REAL = join(ROOT, 'test/fixtures/mac/real');
const FAKE_HELPER = join(ROOT, 'test/fixtures/mac/fake-helper.sh');
const FAKE_IOKIT = join(ROOT, 'test/fixtures/mac/fake-iokit.sh');
const SCRIPT = readFileSync(scriptPath, 'utf8');
const LIVE = process.env.FLEET_MAC_LIVE === '1';

const tmpRoot = mkdtempSync(join(tmpdir(), 'fleet-mac-test-'));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

let counter = 0;
/** A private copy of the real recording set that a test may change. */
function copyFixtures() {
  const dir = join(tmpRoot, `fx${++counter}`);
  cpSync(REAL, dir, { recursive: true });
  return dir;
}

/** A copy without the reader's recordings: the collector falls back to the recorded command outputs (ioreg, vm_stat, sysctl). */
function copyNoReaderFixtures() {
  const dir = copyFixtures();
  for (const f of readdirSync(dir)) if (f.startsWith('iokit.')) rmSync(join(dir, f));
  return dir;
}

/** A copy whose reader replies are rewritten by `change(reply, n)` (n = call number, 1 = discovery). */
function copyReaderFixtures(change) {
  const dir = copyFixtures();
  for (let n = 1; n <= 10; n++) {
    const f = join(dir, `iokit.${n}.out`);
    writeFileSync(f, JSON.stringify(change(JSON.parse(readFileSync(f, 'utf8')), n)) + '\n');
  }
  return dir;
}

/** The environment that runs the stand-in reader process instead of replaying `iokit.<n>.out` directly. */
const readerEnv = (mode, extra = {}) => ({
  FLEET_MAC_IOKIT_CMD: FAKE_IOKIT,
  FAKE_IOKIT_FIXTURES: REAL,
  FAKE_IOKIT_MODE: mode,
  FLEET_MAC_CMD_TIMEOUT_S: '1',
  ...extra,
});

/** Make a command fail from its n-th call on (call 1 = start-up reading, kept when fromCall = 2). */
function breakCommand(dir, label, fromCall = 1) {
  for (const f of readdirSync(dir)) {
    const m = new RegExp(`^${label}\\.(\\d+)\\.out$`).exec(f);
    if (m && Number(m[1]) >= fromCall) rmSync(join(dir, f));
  }
  if (fromCall === 1 && existsSync(join(dir, `${label}.out`))) rmSync(join(dir, `${label}.out`));
  writeFileSync(join(dir, `${label}.fail`), '');
}

function baseEnv(extra = {}) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: tmpRoot,
    FLEET_MAC_FIXTURES: REAL,
    FLEET_MAC_ROUNDS: '5',
    FLEET_MAC_SLOW_MS: '6000',
    FLEET_MAC_PROCS_MS: '4000',
    FLEET_MAC_HELLO_WAIT_MS: '1500',
    ...extra,
  };
}

/** Run the collector to completion and parse every line it printed with the contract parser. */
function run({ env = {}, input = 'stdin' } = {}) {
  const e = baseEnv(env);
  const r =
    input === 'file'
      ? spawnSync('/bin/sh', [scriptPath], { env: e, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawnSync('/bin/sh', ['-s'], { env: e, input: SCRIPT, encoding: 'utf8', timeout: 30000 });
  return analyse(r.stdout, r.stderr, r.status);
}

/** Like run(), but the script pipe stays open after the script was sent (as a hub may keep it). */
function runOpen({ env = {} } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn('/bin/sh', ['-s'], { env: baseEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.write(SCRIPT); // never ended
    const t = setTimeout(() => { child.kill(); reject(new Error('collector did not finish')); }, 10000);
    let exited = null;
    let ended = false;
    const done = () => { if (exited !== null && ended) { clearTimeout(t); child.stdin.destroy(); resolveRun(analyse(out, err, exited)); } };
    child.on('exit', (code) => { exited = code ?? -1; done(); });
    child.stdout.on('end', () => { ended = true; done(); });
  });
}

function analyse(stdout, stderr, status) {
  assert.ok(stdout === '' || stdout.endsWith('\n'), 'output must end with a newline');
  const raw = stdout.split('\n').filter((l) => l !== '');
  const msgs = [];
  const bad = [];
  for (const line of raw) {
    const p = parseDeviceLine(line);
    if (p.ok) msgs.push(p.msg);
    else bad.push({ line: line.slice(0, 200), error: p.error });
  }
  return {
    status,
    stderr,
    stdout,
    raw,
    bad,
    msgs,
    hello: msgs[0],
    samples: msgs.filter((m) => m.t === 's'),
    procs: msgs.filter((m) => m.t === 'p'),
    specs: msgs.filter((m) => m.t === 'spec'),
  };
}

const sorted = (a) => [...a].sort();
const SLOW_PREFIXES = ['disk/Macintosh HD/', 'battery/', 'uptime/'];
const isSlow = (n) => SLOW_PREFIXES.some((p) => n.startsWith(p));

describe('collector: recorded Mac outputs, exact values', () => {
  const r = run();

  it('exits 0, prints only lines the contract parser accepts, hello first', () => {
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    assert.deepEqual(r.bad, []);
    assert.equal(r.hello.t, 'hello');
    assert.equal(r.hello.kind, 'mac');
    assert.equal(r.samples.length, 5);
  });

  it('hello carries the spec card (spec 6.3)', () => {
    assert.deepEqual(r.hello.spec, {
      model: 'MacBook Pro (Mac17,11)',
      chip: 'Apple M5 Max',
      cores: 18,
      ramTotal: 38654705664,
      gpus: [{ name: 'Apple M5 Max', memory: null }],
      osName: 'macOS',
      osVersion: '27.3',
      hostname: 'test-mac.local',
    });
  });

  it('hello.series lists what a MacBook without helper can provide, and nothing else', () => {
    const s = r.hello.series;
    for (const n of [
      'cpu/total/usage', 'cpu/total/load1', 'gpu/0/usage', 'vram/0/used',
      'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/pressure',
      'disk/all/readRate', 'disk/all/writeRate', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total',
      'net/en0/rxRate', 'net/en0/txRate', 'net/utun5/rxRate', 'net/utun5/txRate',
      'battery/main/percent', 'battery/main/charging', 'battery/main/health', 'uptime/main/seconds',
    ]) {
      assert.ok(s.includes(n), `missing ${n}`);
    }
    assert.ok(!s.includes('vram/0/total'), 'Apple GPUs share memory: no vram total');
    // Loopback is skipped; interfaces that are down never appear.
    assert.ok(!s.some((n) => n.startsWith('net/lo0/')));
    assert.ok(!s.some((n) => n.startsWith('net/gif0') || n.startsWith('net/stf0')));
    // Volumes: only the user-visible data volume of the internal disk, reported once.
    const vols = new Set(s.filter((n) => n.startsWith('disk/') && !n.startsWith('disk/all/')).map((n) => n.split('/')[1]));
    assert.deepEqual([...vols], ['Macintosh HD']);
    // Without the helper nothing from fan, temp, power, ssd and no per-core load.
    assert.ok(!s.some((n) => /^(fan|temp|power|ssd)\//.test(n) || /^cpu\/core/.test(n)));
    assert.equal(new Set(s).size, s.length);
  });

  it('round 1 values equal an independent calculation', () => {
    const v = r.samples[0].v;
    assert.deepEqual(r.samples[0].f, []);
    assert.equal(v['cpu/total/usage'], 25); // iostat record 2: us 10 + sy 15
    assert.equal(v['cpu/total/load1'], 5.84);
    assert.equal(v['ram/main/used'], 21604597760); // iokit.3: (anonymous - purgeable + wired + compressor) pages * 16384
    assert.equal(v['ram/main/total'], 38654705664);
    assert.equal(v['ram/main/swapUsed'], 3098479165); // used 3098476544 bytes = 2954.94 MiB as sysctl prints it, back to bytes
    assert.equal(v['ram/main/pressure'], 25); // 100 - memorystatus_level 75
    assert.equal(v['gpu/0/usage'], 0);
    assert.equal(v['vram/0/used'], 21889024);
    assert.equal(v['net/en0/rxRate'], 97178); // counter difference / 2 s
    assert.equal(v['net/en0/txRate'], 15697);
    assert.equal(v['disk/all/readRate'], 3162112); // (sum of the 4 drivers' read bytes in iokit.3 - in iokit.2) / 2 s
    assert.equal(v['disk/all/writeRate'], 36646912);
    assert.equal(v['disk/Macintosh HD/used'], 780868640768); // (blocks - available) * 1024
    assert.equal(v['disk/Macintosh HD/total'], 1994956021760);
    assert.equal(v['battery/main/percent'], 98);
    assert.equal(v['battery/main/charging'], 1);
    assert.equal(v['battery/main/health'], 99.21); // raw max 6146 / design 6195
    assert.equal(v['uptime/main/seconds'], 82888); // fake now 1796300002 - boot 1796217114
  });

  it('round 2 has the fast group only; the slow group comes back every SLOW interval', () => {
    const v = r.samples[1].v;
    assert.equal(v['cpu/total/usage'], 35);
    assert.equal(v['ram/main/used'], 21648621568); // iokit.4
    assert.equal(v['gpu/0/usage'], 0);
    assert.equal(v['vram/0/used'], 21889024);
    assert.equal(v['net/en0/rxRate'], 289765.5);
    assert.equal(v['net/en0/txRate'], 85719);
    assert.equal(v['disk/all/readRate'], 4982784);
    assert.equal(v['disk/all/writeRate'], 51144704);
    const slowRounds = r.samples.map((s) => Object.keys(s.v).some(isSlow));
    assert.deepEqual(slowRounds, [true, false, false, true, false]);
    assert.equal(r.samples[3].v['uptime/main/seconds'], 82894);
  });

  it('every series is read each round it is due: values + failures cover the whole group, never both', () => {
    const series = r.hello.series;
    r.samples.forEach((s, i) => {
      const keys = Object.keys(s.v);
      assert.equal(keys.filter((k) => s.f.includes(k)).length, 0);
      const due = series.filter((n) => !isSlow(n) || [0, 3].includes(i));
      assert.deepEqual(sorted([...keys, ...s.f]), sorted(due), `round ${i + 1}`);
    });
  });

  it('process list: top 5 by CPU and by memory, names only, no GPU figure', () => {
    assert.equal(r.procs.length, 2); // every 4 s of fake time, first after one interval
    const p = r.procs[0];
    assert.deepEqual(
      p.cpu.map((x) => [x.name, x.pid, x.cpu, x.ram, x.gpu]),
      [
        ['mds', 371, 51.25, 113737728, null],
        ['fileproviderd', 22945, 18, 28377088, null],
        ['WindowServer', 416, 15.25, 331595776, null],
        ['syspolicyd', 509, 11.5, 23560192, null],
        ['Codex (Aperitif Renderer)', 39180, 7.5, 503529472, null],
      ],
    );
    assert.deepEqual(
      p.ram.map((x) => [x.name, x.pid, x.cpu, x.ram]),
      [
        ['claude', 48588, 2, 870662144],
        ['claude', 21097, 0.75, 750600192],
        ['claude', 20612, 1.5, 591413248],
        ['Microsoft Teams WebView Helper (Aperitif Renderer)', 36355, 0, 575733760],
        ['claude', 20870, 1, 555368448],
      ],
    );
    assert.equal(p.gpu, null);
  });

  it('a p line comes right after the s line of its round', () => {
    assert.deepEqual(r.msgs.map((m) => m.t), ['hello', 's', 's', 'p', 's', 's', 'p', 's']);
  });
});

describe('collector: one command fails, only its values go to f (spec 5.3)', () => {
  const rounds = 5;
  const cases = [
    // [label, first failing call, names that must land in f, rounds in which they are read]
    ['iostat', 1, ['cpu/total/usage', 'cpu/total/load1'], 'all'],
    ['vm_stat', 1, ['ram/main/used'], 'all'], // fallback set: no reader recordings
    ['sysctl_mem', 1, ['ram/main/swapUsed', 'ram/main/pressure'], 'all'],
    ['ioreg_gpu', 2, ['gpu/0/usage', 'vram/0/used'], 'all'], // fallback set: no reader recordings
    ['ioreg_blk', 2, ['disk/all/readRate', 'disk/all/writeRate'], 'all'],
    // the reader stops answering after the baseline and neither do the commands it replaces
    ['iokit', 3, ['gpu/0/usage', 'vram/0/used', 'disk/all/readRate', 'disk/all/writeRate', 'ram/main/used', 'ram/main/swapUsed', 'ram/main/pressure'], 'all'],
    ['netstat', 2, null, 'all'], // every net/* value
    ['df', 2, ['disk/Macintosh HD/used', 'disk/Macintosh HD/total'], 'slow'],
    ['ioreg_batt', 2, ['battery/main/percent', 'battery/main/charging', 'battery/main/health'], 'slow'],
    ['boottime', 1, ['uptime/main/seconds'], 'slow'],
  ];
  for (const [label, from, expected, when] of cases) {
    it(`${label} failing -> only its values in f, the rest normal`, () => {
      const ioreg = label.startsWith('ioreg_') || ['vm_stat', 'sysctl_mem'].includes(label);
      const dir = ioreg ? copyNoReaderFixtures() : copyFixtures();
      if (label === 'iostat') writeFileSync(join(dir, 'iostat.stream'), '');
      else breakCommand(dir, label, from);
      if (label === 'iokit') for (const l of ['ioreg_gpu', 'ioreg_blk', 'vm_stat', 'sysctl_mem']) breakCommand(dir, l, 1);
      const good = ioreg ? run({ env: { FLEET_MAC_FIXTURES: copyNoReaderFixtures() } }) : run();
      const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
      assert.equal(r.status, 0);
      assert.deepEqual(r.bad, []);
      assert.deepEqual(r.hello.series, good.hello.series, 'the series list must not change when a read fails');
      const want = expected ?? good.hello.series.filter((n) => n.startsWith('net/'));
      r.samples.forEach((s, i) => {
        const slowRound = [0, 3].includes(i);
        if (when === 'slow' && !slowRound) {
          assert.deepEqual(s.f, [], `round ${i + 1}: slow group not due`);
        } else {
          assert.deepEqual(sorted(s.f), sorted(want), `round ${i + 1}`);
        }
        for (const n of want) assert.ok(!(n in s.v), `${n} must not be sent as a value (round ${i + 1})`);
        // Everything else is exactly what the undisturbed run reported.
        const keep = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !want.includes(k)));
        assert.deepEqual(keep(s.v), keep(good.samples[i].v), `round ${i + 1} other values`);
        for (const n of want) assert.notEqual(s.v[n], 0);
      });
      assert.equal(r.samples.length, rounds);
    });
  }

  it('ps failing -> no p line, the s lines are untouched', () => {
    const dir = copyFixtures();
    breakCommand(dir, 'ps', 2);
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.equal(r.procs.length, 0);
    assert.deepEqual(r.samples.map((s) => s.f), [[], [], [], [], []]);
  });

  it('memory size unknown (sysctl hw failing) -> ram/main/total is read-failed, spec fields null', () => {
    const dir = copyFixtures();
    breakCommand(dir, 'sysctl_hw');
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(r.hello.series.includes('ram/main/total'));
    assert.ok(r.samples.every((s) => s.f.includes('ram/main/total') && !('ram/main/total' in s.v)));
    assert.equal(r.hello.spec.chip, null);
    assert.equal(r.hello.spec.ramTotal, null);
    assert.equal(r.hello.spec.model, 'MacBook Pro (Mac17,11)'); // still known from system_profiler
  });

  it('a command that exits non-zero with partial output keeps the values it did print', () => {
    const dir = copyNoReaderFixtures();
    // sysctl printed the swap line but not the memory level
    for (let i = 1; i <= 8; i++) {
      const f = join(dir, `sysctl_mem.${i}.out`);
      writeFileSync(f, readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('vm.swapusage')).join('\n') + '\n');
    }
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(r.samples.every((s) => s.v['ram/main/swapUsed'] === 3666933187 && s.f.join() === 'ram/main/pressure'));
  });
});

describe('collector: a Mac without a battery, odd names', () => {
  it('desktop Mac: no battery series, nothing in f for it', () => {
    const dir = copyFixtures();
    for (let i = 1; i <= 8; i++) writeFileSync(join(dir, `ioreg_batt.${i}.out`), '');
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(!r.hello.series.some((n) => n.startsWith('battery/')));
    assert.ok(r.samples.every((s) => s.f.length === 0 && !Object.keys(s.v).some((k) => k.startsWith('battery/'))));
  });

  it('volume and interface names go through the contract sanitising rule', () => {
    const dir = copyFixtures();
    // the boot volume is called "Mac/HD" (slash!); a second internal volume has a control character
    writeFileSync(join(dir, 'volumes.out'), 'Mac/HD\t/\n');
    const mount = readFileSync(join(dir, 'mount.out'), 'utf8') + '/dev/disk3s7 on /Volumes/작업\u0001디스크 (apfs, local, journaled)\n/dev/disk9s1 on /Volumes/External (exfat, local)\n/dev/disk3s8 on /Volumes/Hidden (apfs, local, nobrowse)\n';
    writeFileSync(join(dir, 'mount.out'), mount);
    for (let i = 1; i <= 8; i++) {
      const f = join(dir, `df.${i}.out`);
      writeFileSync(f, readFileSync(f, 'utf8') +
        '/dev/disk3s7  1948199240  100  1188295120  1% /Volumes/작업\u0001디스크\n' +
        '/dev/disk9s1  1000  500  500  50% /Volumes/External\n' +
        '/dev/disk3s8  1948199240  100  1188295120  1% /Volumes/Hidden\n');
      const n = join(dir, `netstat.${i}.out`);
      writeFileSync(n, readFileSync(n, 'utf8') +
        'en/9       1500  <Link#90>   00:00:00:00:00:00   10     0       1000       10     0       2000     0\n' +
        'e\u0001n       1500  <Link#91>                      10     0       1000       10     0       2000     0\n');
    }
    writeFileSync(join(dir, 'ifconfig.out'), readFileSync(join(dir, 'ifconfig.out'), 'utf8').trimEnd() + ' en/9 e\u0001n\n');
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    const s = r.hello.series;
    assert.ok(s.includes('disk/Mac_HD/used') && s.includes('disk/Mac_HD/total'));
    assert.ok(s.includes('disk/작업_디스크/used'));
    assert.ok(!s.some((n) => n.includes('External') || n.includes('Hidden') || n.includes('Macintosh HD')));
    assert.ok(s.includes('net/en_9/rxRate') && s.includes('net/e_n/txRate'));
    assert.ok(!s.some((n) => /[\u0000-\u001f]/.test(n)));
    // the newly added interfaces have constant counters in the recordings -> rate 0 is a real reading
    assert.equal(r.samples[1].v['net/en_9/rxRate'], 0);
  });

  it('process names with quotes, backslashes, spaces and non-ASCII text survive as valid JSON', () => {
    const dir = copyFixtures();
    const names = ['Quote "Q" Helper', 'back\\slash', '한글 앱 ✓', 'tab\there', 'ünï cödé'];
    const header = '  PID      TIME    RSS COMM\n';
    const snap = (extra) =>
      header + names.map((n, i) => `${100 + i}  0:0${i + 1}.00 ${1000 + i} ${n}`).join('\n') + '\n' +
      `200  0:10.0${extra} 50 plain\n`;
    writeFileSync(join(dir, 'ps.1.out'), snap(0));
    writeFileSync(join(dir, 'ps.2.out'), snap(4));
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    const p = r.procs[0];
    assert.deepEqual(sorted(p.ram.map((x) => x.name)), sorted(names));
    assert.ok(p.cpu.some((x) => x.name === 'plain' && x.cpu === 1)); // 0.04 s over 4 s
    const rawP = r.raw.find((l) => l.startsWith('{"t":"p"'));
    assert.ok(rawP.includes('Quote \\"Q\\" Helper') && rawP.includes('back\\\\slash') && rawP.includes('\\u0009'));
    assert.ok(rawP.includes('한글 앱 ✓'));
  });

  it('invalid UTF-8 in a process name becomes U+FFFD instead of breaking the line', () => {
    const dir = copyFixtures();
    const bad = Buffer.concat([Buffer.from('  PID      TIME    RSS COMM\n  100  0:01.00  1000 bad'), Buffer.from([0xff, 0xfe]), Buffer.from('name\n  101  0:01.00  1000 ok\n')]);
    writeFileSync(join(dir, 'ps.1.out'), bad);
    writeFileSync(join(dir, 'ps.2.out'), bad);
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    assert.ok(r.procs[0].ram.some((x) => x.name === 'bad��name'));
  });
});

/**
 * Rewrite the address rows of one interface in the n-th recorded `netstat -inb`: drop its IPv4 rows and,
 * when `addr` is given, add one (the counters are copied from the interface's own link row).
 */
function setAddress(dir, n, iface, addr) {
  const f = join(dir, `netstat.${n}.out`);
  const lines = readFileSync(f, 'utf8').split('\n').filter((l) => !new RegExp(`^${iface}\\s+\\d+\\s+\\d+\\.\\d+\\.\\d+\\.\\d+\\s`).test(l));
  if (addr) {
    const i = lines.findIndex((l) => l.startsWith(`${iface} `) && l.includes('<Link#'));
    const c = lines[i].split(/\s+/);
    lines.splice(i + 1, 0, `${iface}  ${c[1]}  ${addr} ${addr}  ${c[3]} - ${c[5]} ${c[6]} - ${c[8]} -`);
  }
  writeFileSync(f, lines.join('\n'));
}

describe('collector: the Tailscale interface of a Mac is reported as Tailscale', () => {
  const ALL = [1, 2, 3, 4, 5, 6];
  const names = (r) => r.hello.series.filter((n) => n.startsWith('net/'));

  it('the utun that carries an address inside 100.64.0.0/10 becomes net/Tailscale; other utun keep their names', () => {
    const dir = copyFixtures();
    for (const n of ALL) setAddress(dir, n, 'utun5', '100.64.0.10');
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    const s = names(r);
    assert.ok(s.includes('net/Tailscale/rxRate') && s.includes('net/Tailscale/txRate'));
    assert.ok(!s.some((n) => n.startsWith('net/utun5/')), 'the raw name of that interface is not reported as well');
    assert.ok(s.includes('net/utun7/rxRate') && s.includes('net/en0/rxRate'), 'other interfaces keep their names');
    // utun5 in netstat.1 -> netstat.2: Ibytes 35171948224 -> 35171951925, Obytes 7138906077 -> 7138911355, over 2 s
    assert.equal(r.samples[0].v['net/Tailscale/rxRate'], 1850.5);
    assert.equal(r.samples[0].v['net/Tailscale/txRate'], 2639);
    assert.deepEqual(r.samples[0].f, []);
  });

  it('without such an address nothing changes (a recording whose utun carries no 100.x address)', () => {
    const r = run();
    const s = names(r);
    assert.ok(s.includes('net/utun5/rxRate') && s.includes('net/utun5/txRate'));
    assert.ok(!s.some((n) => n.includes('Tailscale')));
  });

  it('only the range 100.64.0.0/10 on a utun counts: its edges, other utun, and a Wi-Fi address in that range', () => {
    const inside = (addr) => {
      const dir = copyFixtures();
      for (const n of ALL) setAddress(dir, n, 'utun5', addr);
      return names(run({ env: { FLEET_MAC_FIXTURES: dir } })).includes('net/Tailscale/rxRate');
    };
    assert.equal(inside('100.64.0.1'), true);
    assert.equal(inside('100.127.255.254'), true);
    assert.equal(inside('100.63.255.254'), false);
    assert.equal(inside('100.128.0.1'), false);
    assert.equal(inside('10.100.0.1'), false);
    // a carrier-grade NAT address on Wi-Fi is not Tailscale's
    const dir = copyFixtures();
    for (const n of ALL) { setAddress(dir, n, 'utun5', null); setAddress(dir, n, 'en0', '100.100.1.1'); }
    const s = names(run({ env: { FLEET_MAC_FIXTURES: dir } }));
    assert.ok(s.includes('net/en0/rxRate') && s.includes('net/utun5/rxRate') && !s.some((n) => n.includes('Tailscale')));
  });

  it('while the mapped utun is still listed, which utun feeds the series is looked at again on the slow cycle only, not every round', () => {
    const dir = copyFixtures();
    // the address is on utun5 for the start-up reading and round 1, then moves to utun7 from the recording
    // that round 2 reads (a fast-only round); the slow cycle is round 4, so rounds 2-4 still read utun5
    for (const n of [1, 2]) setAddress(dir, n, 'utun5', '100.64.0.10');
    for (const n of [3, 4, 5, 6]) { setAddress(dir, n, 'utun5', null); setAddress(dir, n, 'utun7', '100.64.0.10'); }
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    const rx = r.samples.map((x) => x.v['net/Tailscale/rxRate']);
    // rounds 1-4 read utun5 (round 4 reads netstat.5 and only then looks again), round 5 reads utun7 (constant counters: 0)
    assert.deepEqual(rx.slice(0, 4).map((x) => x > 0), [true, true, true, true]);
    assert.equal(rx[4], 0);
    assert.equal(r.samples[4].v['net/Tailscale/txRate'], 0);
    assert.ok(!names(r).some((n) => n.startsWith('net/utun5/')));
  });

  it('when the address is gone at the next slow cycle the series is a failed reading, never 0', () => {
    const dir = copyFixtures();
    for (const n of [1, 2]) setAddress(dir, n, 'utun5', '100.64.0.10');
    for (const n of [3, 4, 5, 6]) setAddress(dir, n, 'utun5', null);
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(names(r).includes('net/Tailscale/rxRate'));
    assert.ok(r.samples[3].v['net/Tailscale/rxRate'] > 0);
    assert.ok(!('net/Tailscale/rxRate' in r.samples[4].v));
    assert.ok(r.samples[4].f.includes('net/Tailscale/rxRate') && r.samples[4].f.includes('net/Tailscale/txRate'));
  });

  it('a failed netstat read at the slow cycle keeps the mapping', () => {
    const dir = copyFixtures();
    for (const n of ALL) setAddress(dir, n, 'utun5', '100.64.0.10');
    writeFileSync(join(dir, 'netstat.5.fail'), ''); // the read of round 4 (a slow round)
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(r.samples[3].f.includes('net/Tailscale/rxRate'), 'the failed read itself is a failed reading');
    // the next read works again and the series is fed by utun5 as before (if the mapping had been lost it would stay failed)
    assert.ok(r.samples[4].v['net/Tailscale/rxRate'] > 0, JSON.stringify(r.samples[4]));
    assert.ok(!r.samples[4].f.includes('net/Tailscale/rxRate'));
  });

  // ---- the tunnel moves to another utun and the old interface disappears from netstat
  // samples[i] is round i+1; round 1 reads netstat.2, round 2 reads netstat.3, ... the slow cycle is round 4 (netstat.5)

  /** Rename every row of `from` to `to` in the n-th recorded `netstat -inb` (the counters stay as recorded). */
  function renameInterface(dir, n, from, to) {
    const f = join(dir, `netstat.${n}.out`);
    const lines = readFileSync(f, 'utf8').split('\n').map((l) => (new RegExp(`^${from}\\s`).test(l) ? l.replace(from, to.padEnd(from.length)) : l));
    writeFileSync(f, lines.join('\n'));
  }
  /** Remove every row of an interface from the n-th recording. */
  function dropInterface(dir, n, iface) {
    const f = join(dir, `netstat.${n}.out`);
    writeFileSync(f, readFileSync(f, 'utf8').split('\n').filter((l) => !new RegExp(`^${iface}\\s`).test(l)).join('\n'));
  }
  /** The recorded byte counters of one interface's link row in the n-th recording: [Ibytes, Obytes]. */
  function counters(dir, n, iface) {
    const row = readFileSync(join(dir, `netstat.${n}.out`), 'utf8').split('\n').find((l) => new RegExp(`^${iface}\\s`).test(l) && l.includes('<Link#'));
    const f = row.split(/\s+/);
    return [Number(f[f.length - 5]), Number(f[f.length - 2])];
  }

  it('the tunnel moves to a NEW utun and the old one is gone: the series follows at once; the first round on the new interface is a failed reading, not a delta', () => {
    const dir = copyFixtures();
    for (const n of [1, 2]) setAddress(dir, n, 'utun5', '100.64.0.10');
    for (const n of [3, 4, 5, 6]) { renameInterface(dir, n, 'utun5', 'utun21'); setAddress(dir, n, 'utun21', '100.64.0.10'); }
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    const rx = (i) => r.samples[i].v['net/Tailscale/rxRate'];
    assert.ok(rx(0) > 0, 'round 1 reads utun5');
    // round 2 (netstat.3): utun5 is gone, utun21 exists but was not in the previous reading: no previous counters -> failed
    assert.ok(!('net/Tailscale/rxRate' in r.samples[1].v) && r.samples[1].f.includes('net/Tailscale/rxRate') && r.samples[1].f.includes('net/Tailscale/txRate'));
    // round 3 (netstat.4) is two reads of utun21 itself: netstat.3 -> netstat.4 over 2 s (before the fix: still failed until the slow cycle)
    const [a, b] = [counters(dir, 3, 'utun21'), counters(dir, 4, 'utun21')];
    assert.equal(rx(2), (b[0] - a[0]) / 2);
    assert.equal(r.samples[2].v['net/Tailscale/txRate'], (b[1] - a[1]) / 2);
    assert.ok(!r.samples[2].f.includes('net/Tailscale/rxRate'));
    assert.ok(rx(3) > 0 && rx(4) > 0, 'it keeps following through the slow cycle');
    assert.ok(!names(r).some((n) => n.startsWith('net/utun21/')), 'the raw name is never reported');
  });

  it('the tunnel moves to a utun that was already listed: the rate is that interface\'s own delta, never a mix with the old interface\'s counters', () => {
    const dir = copyFixtures();
    for (const n of [1, 2]) setAddress(dir, n, 'utun5', '100.64.0.10');
    // utun7 (constant, small counters) takes over the address from round 2 and utun5 disappears
    for (const n of [3, 4, 5, 6]) { dropInterface(dir, n, 'utun5'); setAddress(dir, n, 'utun7', '100.64.0.10'); }
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    // netstat.2 -> netstat.3 for utun7: 60480 -> 60480, i.e. 0 (a mix with utun5's 35171951925 would be negative and fail)
    assert.equal(r.samples[1].v['net/Tailscale/rxRate'], 0);
    assert.equal(r.samples[1].v['net/Tailscale/txRate'], 0);
    assert.ok(!r.samples[1].f.includes('net/Tailscale/rxRate'));
    assert.ok(names(r).includes('net/utun7/rxRate'), 'utun7 itself is still reported under its own name');
  });

  it('the tunnel is gone completely (old utun disappears, no new address): a failed reading every round, never 0', () => {
    const dir = copyFixtures();
    for (const n of [1, 2]) setAddress(dir, n, 'utun5', '100.64.0.10');
    for (const n of [3, 4, 5, 6]) dropInterface(dir, n, 'utun5');
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(r.samples[0].v['net/Tailscale/rxRate'] > 0);
    for (const i of [1, 2, 3, 4]) {
      assert.ok(!('net/Tailscale/rxRate' in r.samples[i].v) && !('net/Tailscale/txRate' in r.samples[i].v), `round ${i + 1}: no value, no 0`);
      assert.ok(r.samples[i].f.includes('net/Tailscale/rxRate') && r.samples[i].f.includes('net/Tailscale/txRate'));
    }
  });

  it('a failed netstat read in an ordinary round fails that round only and keeps the mapping', () => {
    const dir = copyFixtures();
    for (const n of ALL) setAddress(dir, n, 'utun5', '100.64.0.10');
    writeFileSync(join(dir, 'netstat.3.fail'), ''); // the read of round 2
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.ok(r.samples[1].f.includes('net/Tailscale/rxRate'));
    assert.ok(r.samples[2].v['net/Tailscale/rxRate'] > 0 && !r.samples[2].f.includes('net/Tailscale/rxRate'));
  });

  it('the hello and the samples never carry the raw utun name of that interface', () => {
    const dir = copyFixtures();
    for (const n of ALL) setAddress(dir, n, 'utun5', '100.64.0.10');
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    for (const x of r.samples) assert.ok(![...Object.keys(x.v), ...x.f].some((n) => n.startsWith('net/utun5/')));
  });
});

describe('collector: the optional helper (fleet-helper --stream)', () => {
  const HELPER_NAMES = ['fan/0/rpm', 'temp/CPU die/celsius', 'cpu/core0/usage', 'cpu/core1/usage', 'power/system/watts', 'ssd/disk0/health'];
  const helperEnv = (mode, extra = {}) => ({ FLEET_MAC_HELPER: FAKE_HELPER, FAKE_HELPER_MODE: mode, FLEET_MAC_PACE_MS: '60', ...extra });

  it('the fake helper itself prints lines the contract accepts', () => {
    const r = spawnSync(FAKE_HELPER, ['--stream', '2'], { env: { PATH: '/usr/bin:/bin', FAKE_HELPER_MODE: 'die-early' }, encoding: 'utf8' });
    const lines = r.stdout.trim().split('\n').map(parseHelperLine);
    assert.ok(lines.every((l) => l.ok));
  });

  it('merges its series into hello and its values and failures into the s lines', () => {
    const good = run();
    const r = run({ env: helperEnv('normal') });
    assert.equal(r.status, 0);
    assert.deepEqual(r.bad, []);
    assert.deepEqual(r.hello.series, [...good.hello.series, ...HELPER_NAMES]);
    for (const s of r.samples) {
      assert.equal(s.v['fan/0/rpm'], 1200);
      assert.equal(s.v['temp/CPU die/celsius'], 55.5);
      assert.equal(s.v['cpu/core0/usage'], 12.5);
      assert.equal(s.v['cpu/core1/usage'], 3);
      assert.deepEqual(s.f, ['power/system/watts']); // the helper reported this one as failed
      assert.ok(!('ssd/disk0/health' in s.v) && !s.f.includes('ssd/disk0/health')); // not read this time (slow value)
    }
    // the built-in values are untouched by the helper
    assert.equal(r.samples[0].v['cpu/total/usage'], 25);
  });

  it('a helper that dies mid-session: its names move to f, everything else keeps going, no exit', () => {
    const r = run({ env: helperEnv('die-early', { FLEET_MAC_ROUNDS: '6' }) });
    assert.equal(r.status, 0);
    assert.deepEqual(r.bad, []);
    assert.equal(r.samples.length, 6);
    assert.ok(HELPER_NAMES.every((n) => r.hello.series.includes(n)), 'its names are still announced');
    const last = r.samples.at(-1);
    assert.deepEqual(sorted(last.f), sorted(HELPER_NAMES));
    assert.ok(!HELPER_NAMES.some((n) => n in last.v), 'a dead helper never leaves stale numbers');
    assert.ok(r.samples.every((s) => s.v['cpu/total/usage'] !== undefined && s.v['ram/main/used'] !== undefined));
  });

  it('a helper that stays alive but falls silent: after 2.5 intervals its names are read failures', () => {
    // fast interval 40 ms (fake clock steps of 40 ms): the freshness window is 100 ms of real time
    const r = run({ env: helperEnv('silent', { FLEET_MAC_FAST_MS: '40', FLEET_MAC_ROUNDS: '7' }) });
    assert.equal(r.status, 0);
    assert.deepEqual(r.bad, []);
    assert.equal(r.samples.length, 7);
    assert.equal(r.samples[0].v['fan/0/rpm'], 1200, 'its one record is fresh at first');
    const last = r.samples.at(-1);
    assert.deepEqual(sorted(last.f), sorted(HELPER_NAMES));
    assert.ok(!HELPER_NAMES.some((n) => n in last.v), 'a silent helper never leaves stale numbers');
  });

  it('invalid hello (a value a helper may not provide) -> helper ignored, names absent', () => {
    const r = run({ env: helperEnv('bad-hello', { FLEET_MAC_HELLO_WAIT_MS: '300' }) });
    assert.equal(r.status, 0);
    assert.ok(!r.hello.series.some((n) => /^(fan|temp|power|ssd)\//.test(n)));
    assert.ok(r.samples.every((s) => !('fan/0/rpm' in s.v) && s.f.length === 0));
  });

  it('hello that arrives too late -> helper ignored and stopped', () => {
    const dir = join(tmpRoot, `pid${++counter}`);
    const pidfile = `${dir}.pid`;
    const r = run({ env: helperEnv('slow-hello', { FLEET_MAC_HELLO_WAIT_MS: '300', FAKE_HELPER_PIDFILE: pidfile }) });
    assert.ok(!r.hello.series.includes('fan/0/rpm'));
    assert.ok(r.samples.every((s) => s.f.length === 0));
    const pid = Number(readFileSync(pidfile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });

  it('missing or non-executable helper -> same as no helper', () => {
    const good = run();
    const none = run({ env: { FLEET_MAC_HELPER: join(tmpRoot, 'does-not-exist') } });
    assert.deepEqual(none.hello.series, good.hello.series);
    const plain = join(tmpRoot, 'not-executable');
    writeFileSync(plain, '#!/bin/sh\necho hi\n', { mode: 0o644 });
    const noexec = run({ env: { FLEET_MAC_HELPER: plain } });
    assert.deepEqual(noexec.hello.series, good.hello.series);
  });

  it('junk from the helper is ignored line by line; it cannot overwrite built-in values', () => {
    const r = run({ env: helperEnv('junk') });
    assert.deepEqual(r.bad, []);
    for (const s of r.samples) {
      assert.equal(s.v['fan/0/rpm'], 1200);
      assert.deepEqual(s.f, ['power/system/watts']);
    }
    assert.equal(r.samples[0].v['cpu/total/usage'], 25); // the helper tried to send cpu/total/usage: 5
  });

  it('UTF-8 sensor names pass through unharmed', () => {
    const r = run({ env: helperEnv('unicode') });
    assert.deepEqual(r.bad, []);
    assert.ok(r.hello.series.includes('temp/배터리 온도/celsius'));
    assert.ok(r.samples.every((s) => s.v['temp/배터리 온도/celsius'] === 31.25));
  });

  it('children get standard input from /dev/null, never the script stream', async () => {
    const probe = join(tmpRoot, `probe${++counter}`);
    // The script pipe stays open and silent. A child that inherited it would block in its read,
    // miss the hello deadline and be dropped; one with /dev/null reads end-of-file at once.
    const r = await runOpen({ env: helperEnv('normal', { FAKE_HELPER_PROBE: probe, FLEET_MAC_HELLO_WAIT_MS: '800' }) });
    assert.ok(r.hello.series.includes('fan/0/rpm'), 'the helper finished its stdin probe in time');
    assert.equal(readFileSync(probe, 'utf8').trim(), '0');
  });
});

describe('collector: GPU and disk counters, ioreg fallback (no reader recordings)', () => {
  const ioregDir = copyNoReaderFixtures();
  const r = run({ env: { FLEET_MAC_FIXTURES: ioregDir } });
  const viaReader = run();

  it('same series, same lines shape; values come from the recorded ioreg outputs', () => {
    assert.equal(r.status, 0);
    assert.deepEqual(r.bad, []);
    assert.deepEqual(r.hello.series, viaReader.hello.series);
    assert.deepEqual(r.hello.spec, viaReader.hello.spec);
    assert.deepEqual(r.samples.map((s) => s.f), [[], [], [], [], []]);
  });

  it('round 1 and 2 values equal an independent calculation over the ioreg recordings', () => {
    assert.equal(r.samples[0].v['gpu/0/usage'], 0);
    assert.equal(r.samples[0].v['vram/0/used'], 1106984960);
    assert.equal(r.samples[0].v['disk/all/readRate'], 86429696);
    assert.equal(r.samples[0].v['disk/all/writeRate'], 343777280);
    assert.equal(r.samples[1].v['gpu/0/usage'], 19);
    assert.equal(r.samples[1].v['vram/0/used'], 1772847104);
    assert.equal(r.samples[1].v['disk/all/readRate'], 139374592);
    assert.equal(r.samples[1].v['disk/all/writeRate'], 121649152);
  });

  it('memory figures come from the recorded vm_stat and sysctl outputs', () => {
    assert.equal(r.samples[0].v['ram/main/used'], 21523365888); // (anonymous - purgeable + wired + compressor) pages * 16384
    assert.equal(r.samples[0].v['ram/main/swapUsed'], 3666933187); // 3497.06 MiB
    assert.equal(r.samples[0].v['ram/main/pressure'], 18); // 100 - memorystatus_level 82
    assert.equal(r.samples[1].v['ram/main/used'], 21697740800);
  });

  it('FLEET_MAC_IOKIT=0 forces ioreg even when reader recordings exist', () => {
    const off = run({ env: { FLEET_MAC_IOKIT: '0' } });
    assert.equal(off.stdout, r.stdout);
  });
});

describe('collector: the I/O registry reader, partial and odd replies', () => {
  it('a second GPU and a counter that goes down: counted per rule, decreasing counters are ignored', () => {
    const dir = copyReaderFixtures((o, n) => {
      o.gpu.push({ model: 'Second GPU', usage: 37, mem: 5000 });
      o.blk['9000000000'] = n === 4 ? [10, 10] : [1000 * n, 2000 * n];
      return o;
    });
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    assert.deepEqual(r.hello.spec.gpus, [{ name: 'Apple M5 Max', memory: null }, { name: 'Second GPU', memory: null }]);
    assert.ok(['gpu/0/usage', 'vram/0/used', 'gpu/1/usage', 'vram/1/used'].every((n) => r.hello.series.includes(n)));
    assert.ok(r.samples.every((s) => s.v['gpu/1/usage'] === 37 && s.v['vram/1/used'] === 5000 && s.f.length === 0));
    // round 1: the new driver adds (3000-2000)/2 = 500 read and (6000-4000)/2 = 1000 written bytes per second
    assert.equal(r.samples[0].v['disk/all/readRate'], 3162112 + 500);
    assert.equal(r.samples[0].v['disk/all/writeRate'], 36646912 + 1000);
    // round 2: its counters went down (10 < 4000): that driver is left out, the rest is unchanged
    assert.equal(r.samples[1].v['disk/all/readRate'], 4982784);
    assert.equal(r.samples[1].v['disk/all/writeRate'], 51144704);
    // round 3: back up, measured from the lowered value: (5000-10)/2 and (10000-10)/2
    assert.equal(r.samples[2].v['disk/all/readRate'], 5464064 + 2495);
    assert.equal(r.samples[2].v['disk/all/writeRate'], 52201472 + 4995);
  });

  it('a reply without a GPU figure: that value alone is read-failed, never 0', () => {
    const dir = copyReaderFixtures((o, n) => {
      if (n >= 3) o.gpu[0].usage = null;
      return o;
    });
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    assert.ok(r.samples.every((s) => s.f.join() === 'gpu/0/usage' && !('gpu/0/usage' in s.v)));
    assert.equal(r.samples[0].v['vram/0/used'], 21889024);
    assert.equal(r.samples[0].v['disk/all/readRate'], 3162112);
  });

  it('a reply that leaves out the GPU class: ioreg supplies the GPU values, the disk values stay from the reader', () => {
    const dir = copyReaderFixtures((o, n) => {
      if (n >= 3) o.gpu = null;
      return o;
    });
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    assert.ok(r.samples.every((s) => s.f.length === 0));
    assert.equal(r.samples[0].v['gpu/0/usage'], 23); // ioreg_gpu.1
    assert.equal(r.samples[0].v['vram/0/used'], 1005977600);
    assert.equal(r.samples[0].v['disk/all/readRate'], 3162112);
  });

  it('a reply that leaves out the disk class and ioreg fails too: only the disk rates are read-failed', () => {
    const dir = copyReaderFixtures((o, n) => {
      if (n >= 3) o.blk = null;
      return o;
    });
    breakCommand(dir, 'ioreg_blk', 1);
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    assert.deepEqual(r.bad, []);
    assert.ok(r.samples.every((s) => s.f.join() === 'disk/all/readRate,disk/all/writeRate'));
    assert.equal(r.samples[0].v['vram/0/used'], 21889024);
  });

  describe('memory figures the reply does not carry', () => {
    // [what the reply lacks, expected ram/main/used, swapUsed, pressure in round 1]
    // vm_stat.1 / sysctl_mem.1 are the recorded command outputs: used 21523365888, swap 3666933187, level 82.
    const reader = { used: 21604597760, swap: 3098479165, pressure: 25 };
    const cmd = { used: 21523365888, swap: 3666933187, pressure: 18 };
    const cases = [
      ['vm (wrong length)', (o) => { o.vm = 'AAAA'; }, { ...reader, used: cmd.used }],
      ['vm (null)', (o) => { o.vm = null; }, { ...reader, used: cmd.used }],
      ['swap', (o) => { o.sw = null; }, { ...reader, swap: cmd.swap }],
      ['level', (o) => { o.lv = null; }, { ...reader, pressure: cmd.pressure }],
      ['page size', (o) => { o.pg = 0; }, { ...reader, used: cmd.used }],
      ['everything', (o) => { o.vm = o.sw = o.lv = null; }, cmd],
      ['everything (not base64)', (o) => { o.vm = 'not base64!'; o.sw = '??'; o.lv = 7; }, cmd],
    ];
    for (const [what, change, want] of cases) {
      it(`${what} missing: that figure alone comes from the command, the others from the reader`, () => {
        const dir = copyReaderFixtures((o, n) => { if (n >= 3) change(o); return o; });
        const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
        assert.deepEqual(r.bad, []);
        assert.deepEqual(r.samples.map((s) => s.f), [[], [], [], [], []]);
        assert.equal(r.samples[0].v['ram/main/used'], want.used);
        assert.equal(r.samples[0].v['ram/main/swapUsed'], want.swap);
        assert.equal(r.samples[0].v['ram/main/pressure'], want.pressure);
      });
    }

    it('missing from the reply and the command fails too: only that figure is read-failed', () => {
      const dir = copyReaderFixtures((o, n) => { if (n >= 3) { o.vm = null; o.lv = null; } return o; });
      breakCommand(dir, 'vm_stat', 1);
      breakCommand(dir, 'sysctl_mem', 1);
      const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
      assert.deepEqual(r.bad, []);
      assert.ok(r.samples.every((s) => s.f.join() === 'ram/main/used,ram/main/pressure'));
      assert.ok(r.samples.every((s) => s.v['ram/main/swapUsed'] === 3098479165 && !('ram/main/used' in s.v)));
    });
  });

  it('the reader fails at the first reading: ioreg is used from the start, series unchanged', () => {
    const dir = copyFixtures();
    breakCommand(dir, 'iokit', 1);
    const r = run({ env: { FLEET_MAC_FIXTURES: dir } });
    const ioreg = run({ env: { FLEET_MAC_FIXTURES: copyNoReaderFixtures() } });
    assert.equal(r.stdout, ioreg.stdout);
  });
});

describe('collector: the reader as a real process (stand-in for osascript)', () => {
  const reference = run();
  const ioregRef = run({ env: { FLEET_MAC_FIXTURES: copyNoReaderFixtures() } });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid) => { for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };
  const withPid = (mode, extra = {}) => {
    const pidfile = join(tmpRoot, `reader${++counter}.pid`);
    return { pidfile, env: readerEnv(mode, { FAKE_IOKIT_PIDFILE: pidfile, ...extra }) };
  };

  it('answers every request: output identical to replaying the recordings directly', async () => {
    const { pidfile, env } = withPid('normal');
    const r = run({ env });
    assert.equal(r.stdout, reference.stdout);
    assert.ok(await gone(Number(readFileSync(pidfile, 'utf8'))), 'the reader ends with the script');
  });

  it('older replies and non-JSON lines in between are dropped', () => {
    assert.equal(run({ env: readerEnv('stale') }).stdout, reference.stdout);
    assert.equal(run({ env: readerEnv('junk') }).stdout, reference.stdout);
  });

  it('a reader that never answers: after the timeout ioreg is used for everything, the reader is stopped', async () => {
    const { pidfile, env } = withPid('silent');
    const r = run({ env });
    assert.equal(r.stdout, ioregRef.stdout);
    assert.ok(await gone(Number(readFileSync(pidfile, 'utf8'))), 'a hung reader is stopped');
  });

  it('a reader that hangs mid-session: earlier rounds stay, later rounds come from ioreg, no round is lost', async () => {
    const { pidfile, env } = withPid('hang-after:4');
    const r = run({ env });
    assert.equal(r.status, 0);
    assert.deepEqual(r.bad, []);
    assert.equal(r.samples.length, 5);
    assert.deepEqual(r.samples.map((s) => s.f), [[], [], [], [], []]);
    assert.equal(r.samples[1].v['vram/0/used'], 21889024); // reader (iokit.4)
    assert.equal(r.samples[2].v['gpu/0/usage'], 23); // ioreg_gpu.1
    assert.equal(r.samples[2].v['vram/0/used'], 1005977600);
    assert.equal(r.samples[3].v['vram/0/used'], 1106984960); // ioreg_gpu.2
    assert.ok(await gone(Number(readFileSync(pidfile, 'utf8'))));
  });

  for (const mode of ['die-after:4', 'die-on:5']) {
    it(`a reader that dies mid-session (${mode}): same, and the script keeps going`, async () => {
      const { pidfile, env } = withPid(mode);
      const r = run({ env });
      assert.equal(r.status, 0);
      assert.deepEqual(r.bad, []);
      assert.deepEqual(r.samples.map((s) => s.f), [[], [], [], [], []]);
      assert.equal(r.samples[2].v['vram/0/used'], 1005977600);
      assert.ok(await gone(Number(readFileSync(pidfile, 'utf8'))));
    });
  }

  it('after one request goes unanswered the reader is given up for the rest of the session', () => {
    const r = run({ env: readerEnv('skip:5') });
    assert.deepEqual(r.samples.map((s) => s.f), [[], [], [], [], []]);
    assert.equal(r.samples[1].v['vram/0/used'], 21889024); // request 4: the reader
    assert.equal(r.samples[2].v['vram/0/used'], 1005977600); // request 5 timed out: ioreg_gpu.1
    assert.equal(r.samples[3].v['vram/0/used'], 1106984960); // the reader would answer 6 (215629824); it is no longer asked
    assert.equal(r.samples[4].v['vram/0/used'], 1772847104);
  });

  it('after the pipe closes the script, its reader and its helper are all gone within a few seconds', async () => {
    const readerPid = join(tmpRoot, `life${++counter}.rpid`);
    const helperPid = join(tmpRoot, `life${++counter}.hpid`);
    const env = baseEnv({
      ...readerEnv('normal', { FAKE_IOKIT_PIDFILE: readerPid, FLEET_MAC_CMD_TIMEOUT_S: '4' }),
      FLEET_MAC_HELPER: FAKE_HELPER, FAKE_HELPER_MODE: 'normal', FAKE_HELPER_PIDFILE: helperPid,
      FLEET_MAC_ROUNDS: '100000', FLEET_MAC_PACE_MS: '30',
    });
    const child = spawn('/bin/sh', ['-s'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(SCRIPT);
    let got = '';
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no output')), 10000);
      child.stdout.on('data', (d) => { got += d; if ((got.match(/"t":"s"/g) ?? []).length >= 3) { clearTimeout(t); res(); } });
    });
    const pids = [Number(readFileSync(readerPid, 'utf8')), Number(readFileSync(helperPid, 'utf8'))];
    assert.ok(pids.every(alive), 'both are alive while the reader of the output is there');
    child.stdout.destroy();
    for (const pid of pids) assert.ok(await gone(pid), `child ${pid} must be gone`);
  });

  it('the reader dies on its own when the script is killed (its input pipe closes)', async () => {
    const readerPid = join(tmpRoot, `orphan${++counter}.rpid`);
    const env = baseEnv({ ...readerEnv('normal', { FAKE_IOKIT_PIDFILE: readerPid, FLEET_MAC_CMD_TIMEOUT_S: '4' }), FLEET_MAC_ROUNDS: '100000', FLEET_MAC_PACE_MS: '30' });
    const child = spawn('/bin/sh', ['-s'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(SCRIPT);
    let got = '';
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no output')), 10000);
      child.stdout.on('data', (d) => { got += d; if ((got.match(/"t":"s"/g) ?? []).length >= 2) { clearTimeout(t); res(); } });
    });
    const table = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout;
    const perlPid = table.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).find(([, ppid]) => ppid === child.pid)?.[0];
    assert.ok(perlPid);
    process.kill(perlPid, 'SIGKILL'); // no chance to clean up: only the closed pipe can end the reader
    assert.ok(await gone(Number(readFileSync(readerPid, 'utf8'))), 'the reader sees end of input and exits');
    child.kill();
  });
});

describe('collector: how the script is started', () => {
  const reference = run();

  it('is identical via `sh -s` (stdin), `sh collect.sh` (file) and a slowly written pipe', async () => {
    assert.equal(run({ input: 'file' }).stdout, reference.stdout);
    const chunk = await new Promise((resolveRun) => {
      const child = spawn('/bin/sh', ['-s'], { env: baseEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const cut = SCRIPT.indexOf('use strict;') + 40; // inside the perl part
      child.stdin.write(SCRIPT.slice(0, 300));
      setTimeout(() => {
        child.stdin.write(SCRIPT.slice(300, cut));
        setTimeout(() => child.stdin.end(SCRIPT.slice(cut)), 100);
      }, 100);
      child.on('close', () => resolveRun(out));
    });
    assert.equal(chunk, reference.stdout);
  });

  it('a copy under any other file name works as a file too (no stdin needed)', () => {
    const copy = join(tmpRoot, 'renamed-copy.sh');
    writeFileSync(copy, SCRIPT);
    const r = spawnSync('/bin/sh', [copy], { env: baseEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    assert.equal(r.stdout, reference.stdout);
  });

  it('works when the hub keeps standard input open after sending the script', async () => {
    const r = await runOpen();
    assert.equal(r.stdout, reference.stdout);
  });

  it('index.js exports separate-argument commands for the hub', () => {
    assert.deepEqual([...remoteCommand], ['/bin/sh', '-s']);
    assert.deepEqual([...localCommand], ['/bin/sh', scriptPath]);
    assert.ok(Array.isArray(remoteCommand) || Object.isFrozen(remoteCommand));
    assert.ok(scriptPath.startsWith('/') && scriptPath.endsWith('collectors/mac/collect.sh'));
    assert.equal(readScript(), SCRIPT);
    const viaLocal = spawnSync(localCommand[0], localCommand.slice(1), { env: baseEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(viaLocal.stdout, reference.stdout);
  });

  it('script constants equal the contract DEFAULTS', () => {
    const num = (name) => Number(new RegExp(`env_num\\('${name}', (\\d+)\\)`).exec(SCRIPT)[1]);
    assert.equal(num('FLEET_MAC_FAST_MS'), DEFAULTS.fastIntervalMs);
    assert.equal(num('FLEET_MAC_PROCS_MS'), DEFAULTS.procsIntervalMs);
    assert.equal(num('FLEET_MAC_SLOW_MS'), DEFAULTS.slowIntervalMs);
    assert.equal(num('FLEET_MAC_RARE_MS'), DEFAULTS.rareIntervalMs);
    assert.equal(num('FLEET_MAC_PROCS_TOP'), DEFAULTS.procsTop);
  });

  it('hourly spec line: sent again with the same card, after the interval', () => {
    const r = run({ env: { FLEET_MAC_RARE_MS: '6000' } });
    assert.equal(r.specs.length, 1); // 5 rounds = 10 s of fake time: one refresh, at 6 s
    assert.deepEqual(r.specs[0].spec, r.hello.spec);
  });

  it('safety: nothing that writes, elevates or reaches the network is in the script', () => {
    const perl = SCRIPT.slice(SCRIPT.indexOf('#!/usr/bin/perl'));
    assert.ok(!/\bsudo\b|\bdoas\b|\bcurl\b|\bwget\b|https?:\/\/|\bssh\b|\bkillall\b|\bpkill\b|\bnc\b|\bscp\b/.test(SCRIPT.replace(/^#.*$/gm, '')));
    // every file open in the perl part reads; there is no write, append or temp file
    const opens = [...perl.matchAll(/(?<![:\w])open\s*\(([^;]*?)\)\s*(?:or|;)/g)].map((m) => m[1]);
    assert.ok(opens.length > 0);
    for (const o of opens) assert.ok(/'<(:raw)?'/.test(o), `open must be read-only: ${o}`);
    assert.ok(!/<<\s*['"]?[A-Z_]+/.test(SCRIPT.replace(/^#.*$/gm, '')), 'no here-documents (the shell would write temp files)');
    assert.ok(!/\bunlink\b|\brename\b|\bmkdir\b|\bchmod\b|File::Temp/.test(perl));
    // the process list never asks ps for arguments: -c prints only the executable name
    assert.ok(perl.includes("'-Aco', 'pid,time,rss,comm'"));
    assert.ok(!/\bargs\b|\bcommand\b\s*[,']|\bucomm\b/.test(perl.replace(/^\s*#.*$/gm, '').replace(/#[^'"\n]*$/gm, '')));
  });
});

describe('collector: the reader goes away', () => {
  it('after the pipe closes the script and its helper are gone within a few seconds', async () => {
    const pidfile = join(tmpRoot, `life${++counter}.pid`);
    const env = baseEnv({ ...{ FLEET_MAC_HELPER: FAKE_HELPER, FAKE_HELPER_MODE: 'normal', FAKE_HELPER_PIDFILE: pidfile }, FLEET_MAC_ROUNDS: '100000', FLEET_MAC_PACE_MS: '30' });
    const child = spawn('/bin/sh', ['-s'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(SCRIPT);
    let got = '';
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no output')), 10000);
      child.stdout.on('data', (d) => {
        got += d;
        if ((got.match(/"t":"s"/g) ?? []).length >= 3) { clearTimeout(t); res(); }
      });
    });
    const helperPid = Number(readFileSync(pidfile, 'utf8'));
    process.kill(helperPid, 0); // alive while the reader is there
    child.stdout.destroy(); // the reader goes away
    const exited = await new Promise((res) => {
      const t = setTimeout(() => res(false), 5000);
      child.on('exit', () => { clearTimeout(t); res(true); });
    });
    assert.ok(exited, 'the shell must exit by itself after its output pipe closed');
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      try { process.kill(helperPid, 0); await new Promise((r) => setTimeout(r, 50)); } catch { gone = true; }
    }
    assert.ok(gone, 'the helper must be gone too');
  });
});

describe('collector: the shell that started it is killed', () => {
  it('it notices and stops itself and its helper (nobody is left to supervise it)', async () => {
    const pidfile = join(tmpRoot, `orphan${++counter}.pid`);
    const env = baseEnv({ FLEET_MAC_HELPER: FAKE_HELPER, FAKE_HELPER_MODE: 'normal', FAKE_HELPER_PIDFILE: pidfile, FLEET_MAC_ROUNDS: '100000', FLEET_MAC_PACE_MS: '30' });
    const child = spawn('/bin/sh', ['-s'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(SCRIPT);
    let got = '';
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no output')), 10000);
      child.stdout.on('data', (d) => {
        got += d;
        if ((got.match(/"t":"s"/g) ?? []).length >= 2) { clearTimeout(t); res(); }
      });
    });
    const table = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout;
    const perlPid = table.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).find(([, ppid]) => ppid === child.pid)?.[0];
    assert.ok(perlPid, 'perl is a child of the shell');
    const helperPid = Number(readFileSync(pidfile, 'utf8'));
    child.kill('SIGKILL'); // only the shell dies; its output pipe stays open, so no SIGPIPE can help
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 80 && (alive(perlPid) || alive(helperPid)); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!alive(perlPid), 'the collector must stop when its shell is gone');
    assert.ok(!alive(helperPid), 'and take the helper with it');
  });
});

describe('collector on this Mac (set FLEET_MAC_LIVE=1)', { skip: !LIVE }, () => {
  it('runs the real commands: hello first, valid lines, plausible numbers', async () => {
    const env = { PATH: '/usr/bin:/bin', HOME: tmpRoot, FLEET_MAC_FAST_MS: '1000', FLEET_MAC_PROCS_MS: '2000', FLEET_MAC_ROUNDS: '3' };
    const r = spawnSync('/bin/sh', ['-s'], { env, input: SCRIPT, encoding: 'utf8', timeout: 30000 });
    const a = analyse(r.stdout, r.stderr, r.status);
    assert.equal(r.status, 0);
    assert.deepEqual(a.bad, []);
    assert.equal(a.hello.kind, 'mac');
    assert.equal(a.samples.length, 3);
    for (const n of ['cpu/total/usage', 'ram/main/used', 'gpu/0/usage', 'vram/0/used', 'uptime/main/seconds']) {
      assert.ok(a.hello.series.includes(n), n);
    }
    const first = a.samples[0];
    assert.ok(first.v['cpu/total/usage'] >= 0 && first.v['cpu/total/usage'] <= 100);
    assert.ok(first.v['ram/main/used'] > 0 && first.v['ram/main/used'] <= first.v['ram/main/total']);
    assert.deepEqual(first.f, []);
    assert.ok(a.procs.length >= 1 && a.procs[0].cpu.length === 5 && a.procs[0].gpu === null);
  });

  it('the reader (osascript) and the commands announce the same series and give plausible, close values', () => {
    const env = { PATH: '/usr/bin:/bin', HOME: tmpRoot, FLEET_MAC_FAST_MS: '1000', FLEET_MAC_PROCS_MS: '100000', FLEET_MAC_ROUNDS: '4' };
    const go = (extra) => {
      const r = spawnSync('/bin/sh', ['-s'], { env: { ...env, ...extra }, input: SCRIPT, encoding: 'utf8', timeout: 30000 });
      return analyse(r.stdout, r.stderr, r.status);
    };
    const reader = go({});
    const ioreg = go({ FLEET_MAC_IOKIT: '0' });
    assert.deepEqual(reader.bad, []);
    assert.deepEqual(sorted(reader.hello.series), sorted(ioreg.hello.series));
    assert.deepEqual(reader.hello.spec.gpus, ioreg.hello.spec.gpus);
    for (const s of reader.samples.slice(1)) {
      assert.deepEqual(s.f.filter((n) => /^(gpu|vram|disk\/all)/.test(n)), []);
      assert.ok(s.v['gpu/0/usage'] >= 0 && s.v['gpu/0/usage'] <= 100);
      assert.ok(s.v['vram/0/used'] > 0);
      assert.ok(s.v['disk/all/readRate'] >= 0 && s.v['disk/all/writeRate'] >= 0);
    }
    // the same quantities by two routes, a few seconds apart: close, and the swap figure on the same rounding
    const [a, b] = [reader.samples[1].v, ioreg.samples[1].v];
    assert.ok(Math.abs(a['ram/main/used'] - b['ram/main/used']) / b['ram/main/used'] < 0.2, `ram ${a['ram/main/used']} vs ${b['ram/main/used']}`);
    assert.ok(Math.abs(a['ram/main/swapUsed'] - b['ram/main/swapUsed']) / Math.max(1, b['ram/main/swapUsed']) < 0.2);
    assert.ok(Math.abs(a['ram/main/pressure'] - b['ram/main/pressure']) <= 10);
  });

  it('the real reader process is a child of the script and is gone after the pipe closes', async () => {
    const env = { PATH: '/usr/bin:/bin', HOME: tmpRoot, FLEET_MAC_FAST_MS: '500', FLEET_MAC_PROCS_MS: '100000' };
    const child = spawn('/bin/sh', ['-s'], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    child.stdin.write(SCRIPT);
    let got = '';
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no output')), 15000);
      child.stdout.on('data', (d) => { got += d; if ((got.match(/"t":"s"/g) ?? []).length >= 3) { clearTimeout(t); res(); } });
    });
    const group = () => spawnSync('/bin/ps', ['-A', '-o', 'pid=,pgid=,comm='], { encoding: 'utf8' }).stdout
      .split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => Number(f[1]) === child.pid).map((f) => f[2]);
    assert.ok(group().some((c) => c.endsWith('osascript')), `the group should hold osascript: ${group()}`);
    child.stdout.destroy();
    for (let i = 0; i < 60 && group().length > 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(group(), []);
  });
});
