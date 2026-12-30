// Validates the recorded output of collect.ps1 (real sessions on the Windows PC `win3`, recorded
// with collectors/windows/record.js). Every line goes through the contract's parseDeviceLine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULTS,
  PROTO,
  SPEC_KEYS,
  computeDerived,
  isDeviceSeriesName,
  parseDeviceLine,
  parseSeriesName,
  sanitizeTarget,
} from '../../hub/contract.js';

const dir = new URL('../../test/fixtures/windows/', import.meta.url);
const strict = new TextDecoder('utf-8', { fatal: true });

/** @param {string} name fixture base name */
function load(name) {
  const bytes = readFileSync(fileURLToPath(new URL(`${name}.ndjson`, dir)));
  const text = strict.decode(bytes); // throws on any invalid UTF-8
  const lines = text.split('\n');
  assert.equal(lines.pop(), '', 'recording must end with a newline');
  const times = JSON.parse(readFileSync(fileURLToPath(new URL(`${name}.times.json`, dir)), 'utf8'));
  const meta = JSON.parse(readFileSync(fileURLToPath(new URL(`${name}.meta.json`, dir)), 'utf8'));
  const msgs = lines.map((l) => {
    const r = parseDeviceLine(l);
    assert.ok(r.ok, `line rejected by parseDeviceLine (${r.ok ? '' : r.error}): ${l.slice(0, 120)}`);
    return r.msg;
  });
  return { bytes, text, lines, times, meta, msgs, hello: msgs[0], samples: msgs.filter((m) => m.t === 's'), procs: msgs.filter((m) => m.t === 'p') };
}

const normal = load('win3-normal');
const forced = load('win3-forced-failure');
const korean = load('win3-korean-adapters');

// What the owner decided is not provided on Windows (spec 5.2, 4.4 and handoff).
const NOT_ON_WINDOWS = [/^fan\//, /^temp\//, /^power\/(system|cpu)\//, /^cpu\/total\/load1$/, /^ram\/main\/pressure$/];

test('every recorded line is valid under parseDeviceLine, no CR, no BOM, strict UTF-8', () => {
  for (const rec of [normal, forced, korean]) {
    assert.ok(rec.lines.length >= 8);
    assert.equal(rec.bytes[0], 0x7b, 'first byte must be { (no BOM)');
    assert.ok(!rec.text.includes('\r'));
    assert.ok(!rec.text.includes('�'), 'replacement character means a decoding problem');
    for (const l of rec.lines) assert.ok(l.length < 30_000);
  }
});

test('the session starts with hello: proto, kind windows, spec card, series', () => {
  for (const rec of [normal, forced, korean]) {
    assert.equal(rec.hello.t, 'hello');
    assert.equal(rec.hello.proto, PROTO);
    assert.equal(rec.hello.kind, 'windows');
    assert.deepEqual(Object.keys(rec.hello.spec), [...SPEC_KEYS]);
  }
});

test('spec card (6.3) is filled with real values for the known machine', () => {
  const s = normal.hello.spec;
  assert.equal(typeof s.model, 'string');
  assert.match(s.chip, /Core/);
  assert.equal(s.cores, 24);
  assert.ok(s.ramTotal > 60e9 && s.ramTotal < 70e9);
  assert.match(s.osName, /Windows 11/);
  assert.match(s.osVersion, /^10\.0\.\d+/);
  assert.equal(typeof s.hostname, 'string');
  assert.ok(Array.isArray(s.gpus) && s.gpus.length >= 1);
  const nv = s.gpus.find((g) => /RTX 5080/.test(g.name ?? ''));
  assert.ok(nv, 'the RTX 5080 is listed');
  assert.ok(nv.memory > 16e9 && nv.memory < 18e9);
});

test('series matches the Windows expectations of spec 5.2 and excludes what the owner left out', () => {
  const series = new Set(normal.hello.series);
  assert.equal(series.size, normal.hello.series.length, 'no duplicates');
  for (const n of ['cpu/total/usage', 'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'disk/all/readRate', 'disk/all/writeRate', 'uptime/main/seconds']) {
    assert.ok(series.has(n), `missing ${n}`);
  }
  // one cpu usage per logical core, numbered from 0 without gaps
  for (let i = 0; i < normal.hello.spec.cores; i += 1) assert.ok(series.has(`cpu/core${i}/usage`), `missing core ${i}`);
  // nvidia-smi is present on this machine
  for (const f of ['usage', 'temp', 'power', 'fan']) assert.ok(series.has(`gpu/0/${f}`), `missing gpu/0/${f}`);
  for (const f of ['used', 'total']) assert.ok(series.has(`vram/0/${f}`), `missing vram/0/${f}`);
  // fixed drives: drive letter targets
  const disks = [...series].filter((n) => /^disk\/[^/]+\/(used|total)$/.test(n) && !n.startsWith('disk/all/'));
  assert.ok(disks.length >= 2);
  for (const n of disks) assert.match(parseSeriesName(n).target, /^[A-Z]$/);
  // adapters that are up (Tailscale included)
  const nets = [...series].filter((n) => n.startsWith('net/'));
  assert.ok(nets.some((n) => n.startsWith('net/Tailscale/')));
  for (const n of nets) assert.match(n, /^net\/[^/]+\/(rxRate|txRate)$/);
  // never provided on Windows
  for (const n of series) for (const re of NOT_ON_WINDOWS) assert.doesNotMatch(n, re, `${n} must not be announced`);
  // a desktop has no battery: not in series (5.3 "측정 불가" rather than a made-up value)
  assert.ok(![...series].some((n) => n.startsWith('battery/')));
  // ssd health is readable in this session; wear is not announced unless it was readable
  assert.ok([...series].some((n) => /^ssd\/[^/]+\/health$/.test(n)));
});

test('adapters that are down are not announced in the normal recording', () => {
  const nets = normal.hello.series.filter((n) => n.startsWith('net/'));
  assert.ok(nets.length > 0);
  assert.ok(!nets.some((n) => /Ethernet|이더넷|Bluetooth/.test(n)), 'down adapters must be skipped');
  assert.ok(!nets.some((n) => /Loopback/.test(n)));
});

test('every s line: values are finite numbers of series names, f is a subset of series, no overlap', () => {
  const series = new Set(normal.hello.series);
  for (const s of normal.samples) {
    for (const [k, v] of Object.entries(s.v)) {
      assert.ok(series.has(k), `${k} not in series`);
      assert.ok(Number.isFinite(v));
    }
    for (const f of s.f) assert.ok(series.has(f), `${f} (in f) not in series`);
    for (const f of s.f) assert.ok(!(f in s.v), `${f} both read and failed`);
  }
});

test('value ranges are plausible (percent 0-100, rates and bytes >= 0)', () => {
  for (const s of normal.samples) {
    for (const [k, v] of Object.entries(s.v)) {
      const p = parseSeriesName(k);
      if (p.field === 'usage') assert.ok(v >= 0 && v <= 100, `${k}=${v}`);
      if (['rxRate', 'txRate', 'readRate', 'writeRate', 'used', 'total', 'swapUsed', 'seconds'].includes(p.field)) assert.ok(v >= 0, `${k}=${v}`);
      if (p.family === 'gpu' && p.field === 'temp') assert.ok(v > 0 && v < 120, `${k}=${v}`);
      if (p.family === 'ssd' && p.field === 'health') assert.ok([0, 1, 2].includes(v));
    }
  }
  const first = normal.samples[0].v;
  assert.ok(first['uptime/main/seconds'] > 0);
  assert.equal(first['vram/0/total'], normal.hello.spec.gpus.find((g) => /RTX/.test(g.name)).memory, 'vram total equals the spec card memory');
  assert.ok(first['ram/main/used'] < first['ram/main/total']);
});

test('the first s line carries every announced name (fast, slow and rare values together)', () => {
  const first = normal.samples[0];
  const got = new Set([...Object.keys(first.v), ...first.f]);
  assert.deepEqual([...got].sort(), [...normal.hello.series].sort());
  assert.deepEqual(first.f, []);
});

test('later rounds always account for every fast name (read or failed, never silently missing)', () => {
  const fastOnly = (n) => !/^(disk\/[^/]+\/(used|total)|ram\/main\/total|uptime\/|ssd\/|battery\/)/.test(n) || n.startsWith('disk/all/');
  const fast = normal.hello.series.filter(fastOnly);
  for (const s of normal.samples) {
    const got = new Set([...Object.keys(s.v), ...s.f]);
    for (const n of fast) assert.ok(got.has(n), `${n} missing from a round`);
  }
});

test('slow values (disk usage, uptime, ram total) come once a minute, rare values only at the start', () => {
  const lines = normal.msgs.map((m, i) => ({ m, t: normal.times[i] })).filter((x) => x.m.t === 's');
  const slowAt = lines.filter((x) => 'uptime/main/seconds' in x.m.v).map((x) => x.t);
  assert.ok(slowAt.length >= 2, 'recording must contain two slow rounds');
  assert.ok(slowAt[1] - slowAt[0] > DEFAULTS.slowIntervalMs - 3000 && slowAt[1] - slowAt[0] < DEFAULTS.slowIntervalMs + 3000, `slow gap ${slowAt[1] - slowAt[0]} ms`);
  const withDiskUsage = lines.filter((x) => 'disk/C/used' in x.m.v);
  assert.equal(withDiskUsage.length, slowAt.length);
  const ssdRounds = lines.filter((x) => Object.keys(x.m.v).some((k) => k.startsWith('ssd/')));
  assert.equal(ssdRounds.length, 1, 'ssd is read at connect, then only hourly');
});

test('cadence: s every 2 s, p every 10 s (receive times)', () => {
  const sTimes = normal.msgs.map((m, i) => ({ m, t: normal.times[i] })).filter((x) => x.m.t === 's').map((x) => x.t);
  const gaps = sTimes.slice(1).map((t, i) => t - sTimes[i]);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  assert.ok(Math.abs(mean - DEFAULTS.fastIntervalMs) < 60, `mean s interval ${mean} ms`);
  for (const g of gaps) assert.ok(g > 1400 && g < 2700, `s gap ${g} ms`);
  const pTimes = normal.msgs.map((m, i) => ({ m, t: normal.times[i] })).filter((x) => x.m.t === 'p').map((x) => x.t);
  assert.ok(pTimes.length >= 6);
  const pg = pTimes.slice(1).map((t, i) => t - pTimes[i]);
  for (const g of pg) assert.ok(g > 9000 && g < 11000, `p gap ${g} ms`);
  assert.ok(normal.times.length === normal.lines.length);
  assert.ok(normal.times.every((t, i) => i === 0 || t >= normal.times[i - 1]));
});

test('the hello line arrives within the hub silence window even on a cold start', () => {
  assert.ok(normal.meta.startToFirstByteMs < DEFAULTS.silenceMs, `first byte after ${normal.meta.startToFirstByteMs} ms`);
});

test('p lines: top 5 by cpu and by memory, process names only, gpu list is null or an array', () => {
  assert.ok(normal.procs.length >= 6);
  for (const raw of normal.lines.filter((l) => l.startsWith('{"t":"p"'))) {
    const o = JSON.parse(raw);
    assert.deepEqual(Object.keys(o), ['t', 'cpu', 'ram', 'gpu']);
    for (const list of [o.cpu, o.ram, ...(o.gpu ? [o.gpu] : [])]) {
      assert.ok(list.length <= DEFAULTS.procsTop);
      for (const r of list) {
        assert.deepEqual(Object.keys(r), ['name', 'pid', 'cpu', 'ram', 'gpu'], 'only name, pid, cpu, ram, gpu: never a command line or path');
        assert.doesNotMatch(r.name, /[\\/"]/, 'a process name, not a path or command line');
        assert.ok(!/\.exe\s|\s-{1,2}\w/i.test(r.name), 'no arguments in the name');
      }
    }
  }
  for (const p of normal.procs) {
    assert.equal(p.cpu.length, DEFAULTS.procsTop);
    assert.equal(p.ram.length, DEFAULTS.procsTop);
    for (let i = 1; i < p.cpu.length; i += 1) assert.ok(p.cpu[i - 1].cpu >= p.cpu[i].cpu);
    for (let i = 1; i < p.ram.length; i += 1) assert.ok(p.ram[i - 1].ram >= p.ram[i].ram);
    assert.ok(p.gpu === null || Array.isArray(p.gpu));
    for (const r of p.cpu) assert.ok(r.cpu === null || (r.cpu >= 0 && r.cpu <= 100));
  }
});

test('hub-computed values can be derived from the recorded names (ram, disk, vram usedPct)', () => {
  const first = normal.samples[0];
  const { values, failed } = computeDerived(first.v, normal.hello.series);
  assert.deepEqual(failed, []);
  for (const n of ['ram/main/usedPct', 'disk/C/usedPct', 'vram/0/usedPct']) {
    assert.ok(n in values, `${n} not derivable`);
    assert.ok(values[n] >= 0 && values[n] <= 100);
  }
});

test('Korean adapter names survive intact as UTF-8 through the real output path', () => {
  const series = korean.hello.series;
  const kor = series.filter((n) => /[가-힣]/.test(n));
  assert.ok(kor.length >= 2, 'recording must contain Korean names');
  assert.ok(series.includes('net/이더넷/rxRate'));
  assert.ok(series.includes('net/이더넷/txRate'));
  assert.ok(series.includes('net/Bluetooth 네트워크 연결/rxRate'));
  // raw bytes: U+C774 U+B354 U+B137 as three-byte UTF-8 sequences, not a code-page rendering
  assert.ok(korean.bytes.includes(Buffer.from('이더넷', 'utf8')));
  assert.ok(korean.bytes.includes(Buffer.from([0xec, 0x9d, 0xb4, 0xeb, 0x8d, 0x94, 0xeb, 0x84, 0xb7])));
  // no mojibake from a Korean code page read as Latin-1 or a lossy '?' replacement
  assert.doesNotMatch(korean.text, /[À-ÿ]{2}/);
  assert.doesNotMatch(korean.text, /net\/\?+\//);
  for (const s of korean.samples) {
    assert.ok('net/이더넷/rxRate' in s.v || s.f.includes('net/이더넷/rxRate'));
  }
});

test('names sent for targets follow the contract sanitising rule', () => {
  for (const rec of [normal, korean]) {
    for (const n of rec.hello.series) {
      const p = parseSeriesName(n);
      assert.equal(p.target, sanitizeTarget(p.target), `${n} is not in sanitised form`);
      assert.ok(isDeviceSeriesName(n));
    }
  }
});

test('forced failure: only the failing groups go to f, nothing is sent as 0, the rest is normal', () => {
  assert.deepEqual(forced.meta.fail, ['net', 'gpu']);
  const series = forced.hello.series;
  assert.ok(series.some((n) => n.startsWith('net/')) && series.some((n) => n.startsWith('gpu/')), 'failing names stay in series');
  const failing = series.filter((n) => n.startsWith('net/') || n.startsWith('gpu/') || n.startsWith('vram/')).sort();
  assert.ok(failing.length >= 8);
  const healthy = series.filter((n) => !failing.includes(n));
  assert.ok(healthy.includes('cpu/total/usage') && healthy.includes('ram/main/used') && healthy.includes('disk/all/readRate'));
  assert.ok(forced.samples.length >= 5);
  for (const s of forced.samples) {
    assert.deepEqual([...s.f].sort(), failing, 'f is exactly the failing groups names');
    for (const n of failing) assert.ok(!(n in s.v), `${n} must not be sent as a value`);
    assert.ok('cpu/total/usage' in s.v && 'ram/main/used' in s.v && 'disk/all/readRate' in s.v, 'other groups keep working');
    for (const n of healthy.filter((x) => x.startsWith('cpu/') || x.startsWith('disk/all/'))) assert.ok(n in s.v);
  }
  // the loop continued: the p line still arrived
  assert.ok(forced.procs.length >= 1);
});
