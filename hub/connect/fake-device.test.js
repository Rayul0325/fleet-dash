// The fake device (test/fixtures/fake-device/) is itself test equipment: check that what it prints
// is exactly the spec 4.5 format, that its misbehaviours do what they say, and that it can run for
// ever with plausible values (a later development mode relies on that).

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import {
  DEFAULT_RULES, FIELDS, computeDerived, isDeviceSeriesName, parseDeviceLine, parseSeriesName, ruleMatches, unitOf,
} from '../contract.js';
import { FakeDeviceCore, createFakeSpawn, defaultSeries, parseSshArgs, spawnFakeDevice } from '../../test/fixtures/fake-device/index.js';
import { waitFor } from './testkit.js';

/** Run a core for a while and return what it wrote. */
async function play(options, { until = (out) => out.lines.length >= 4, timeoutMs = 3000 } = {}) {
  const out = { lines: [], stderr: '', exit: null };
  const core = new FakeDeviceCore({ intervalMs: 5, procsIntervalMs: 15, slowEvery: 3, ...options }, {
    write: (l) => out.lines.push(l),
    writeErr: (t) => { out.stderr += t; },
    exit: (c) => { out.exit = c; },
  });
  core.start();
  try { await waitFor(() => until(out) || out.exit !== null, { timeoutMs }); } finally { core.stop(); }
  return out;
}

describe('fake device output', () => {
  for (const kind of ['mac', 'windows']) {
    it(`${kind}: every line is valid spec 4.5, hello comes first, names follow spec 5.1, values are plausible`, async () => {
      const out = await play({ kind }, { until: (o) => o.lines.length >= 12 });
      const msgs = out.lines.map((l) => {
        const p = parseDeviceLine(l);
        assert.ok(p.ok, `${l.slice(0, 80)} -> ${p.error}`);
        return p.msg;
      });
      assert.equal(msgs[0].t, 'hello');
      assert.equal(msgs[0].kind, kind);
      assert.deepEqual(msgs[0].series, defaultSeries(kind));
      assert.ok(msgs.some((m) => m.t === 'p'));
      for (const m of msgs.filter((x) => x.t === 's')) {
        for (const [name, value] of Object.entries(m.v)) {
          assert.ok(isDeviceSeriesName(name));
          assert.ok(msgs[0].series.includes(name), `${name} is announced`);
          if (unitOf(name) === '%') assert.ok(value >= 0 && value <= 100, `${name}=${value}`);
          assert.ok(value >= 0, `${name} is not negative`);
        }
      }
    });
  }

  it('values vary slowly and deterministically per seed', async () => {
    const a = await play({ seed: 1 }, { until: (o) => o.lines.length >= 8 });
    const b = await play({ seed: 2 }, { until: (o) => o.lines.length >= 8 });
    const cpu = (o) => o.lines.map((l) => JSON.parse(l)).filter((m) => m.t === 's').map((m) => m.v['cpu/total/usage']);
    const ca = cpu(a);
    assert.ok(ca.length >= 3);
    for (let i = 1; i < ca.length; i += 1) assert.ok(Math.abs(ca[i] - ca[i - 1]) < 5, 'no jumps between neighbouring samples');
    assert.notDeepEqual(ca, cpu(b), 'another seed looks different');
  });

  it('slow-group names only appear every slowEvery-th line, starting with the first', async () => {
    const out = await play({ slowEvery: 3 }, { until: (o) => o.lines.filter((l) => l.startsWith('{"t":"s"')).length >= 7 });
    const s = out.lines.map((l) => JSON.parse(l)).filter((m) => m.t === 's');
    const has = s.map((m) => Object.hasOwn(m.v, 'disk/Macintosh HD/used'));
    assert.deepEqual(has.slice(0, 7), [true, false, false, true, false, false, true]);
  });

  it('failed names go to f only, missing names nowhere, failedRounds hit one round', async () => {
    const out = await play({ failed: ['gpu/0/usage'], missing: ['net/en0/rxRate'], failedRounds: [{ round: 2, names: ['cpu/total/usage'] }] }, { until: (o) => o.lines.length >= 6 });
    const s = out.lines.map((l) => JSON.parse(l)).filter((m) => m.t === 's');
    for (const m of s) {
      assert.ok(m.f.includes('gpu/0/usage') && !('gpu/0/usage' in m.v));
      assert.ok(!m.f.includes('net/en0/rxRate') && !('net/en0/rxRate' in m.v));
    }
    assert.ok(s[1].f.includes('cpu/total/usage') && !('cpu/total/usage' in s[1].v));
    assert.ok('cpu/total/usage' in s[0].v && 'cpu/total/usage' in s[2].v);
  });

  it('values can be forced: a constant, or a sine around a base', async () => {
    const out = await play({ values: { 'cpu/total/usage': 42, 'gpu/0/usage': { base: 50, amp: 10, periodMs: 1000 } } }, { until: (o) => o.lines.length >= 5 });
    const s = out.lines.map((l) => JSON.parse(l)).filter((m) => m.t === 's');
    assert.ok(s.every((m) => m.v['cpu/total/usage'] === 42));
    assert.ok(s.every((m) => m.v['gpu/0/usage'] >= 40 && m.v['gpu/0/usage'] <= 60));
  });

  it('hot: every default warning rule would fire on what it sends (spec 8)', async () => {
    for (const kind of ['mac', 'windows']) {
      const hotSeries = [...defaultSeries(kind), 'temp/cpu/celsius', 'ssd/disk0/health'];
      const out = await play({ kind, hot: true, series: hotSeries }, { until: (o) => o.lines.length >= 3 });
      const hello = JSON.parse(out.lines[0]);
      const s = JSON.parse(out.lines[1]);
      const derived = computeDerived(s.v, hello.series, s.v).values;
      const values = { ...s.v, ...derived };
      for (const rule of DEFAULT_RULES) {
        if (kind === 'mac' && rule.id === 'gpu-temp') continue; // a Mac announces no gpu temperature
        const hits = Object.entries(values).filter(([n]) => ruleMatches(rule.target, n));
        assert.ok(hits.length > 0, `${kind}: a value for ${rule.id}`);
        const fires = hits.some(([, v]) => (rule.op === '>=' ? v >= rule.threshold : v !== rule.threshold));
        assert.ok(fires, `${kind}: ${rule.id} fires (${JSON.stringify(hits)})`);
      }
    }
  });

  it('korean: announces Korean volume names and Korean process names', async () => {
    const out = await play({ korean: true }, { until: (o) => o.lines.some((l) => l.startsWith('{"t":"p"')) });
    const hello = JSON.parse(out.lines[0]);
    assert.ok(hello.series.includes('disk/데이터 볼륨/used'));
    assert.ok(parseSeriesName('disk/데이터 볼륨/used'));
    const p = out.lines.map((l) => JSON.parse(l)).find((m) => m.t === 'p');
    assert.equal(p.cpu[0].name, '크롬');
    assert.equal(hello.spec.hostname, '라율의-가짜기기');
  });

  it('process rows carry names only: no command line, no path', async () => {
    const out = await play({}, { until: (o) => o.lines.some((l) => l.startsWith('{"t":"p"')) });
    const p = JSON.parse(out.lines.find((l) => l.startsWith('{"t":"p"')));
    for (const row of [...p.cpu, ...p.ram]) {
      assert.deepEqual(Object.keys(row).sort(), ['cpu', 'gpu', 'name', 'pid', 'ram']);
      assert.ok(!/[\\/]/.test(row.name));
    }
  });
});

describe('fake device misbehaviours', () => {
  it('helloDelayMs delays the hello', async () => {
    const t0 = Date.now();
    const out = await play({ helloDelayMs: 120 }, { until: (o) => o.lines.length >= 1 });
    assert.ok(Date.now() - t0 >= 100);
    assert.equal(JSON.parse(out.lines[0]).t, 'hello');
  });

  it('noHello says nothing (or only the raw lines it was told to)', async () => {
    const out = { lines: [] };
    const core = new FakeDeviceCore({ noHello: true, raw: ['xyz'] }, { write: (l) => out.lines.push(l), writeErr() {}, exit() {} });
    core.start();
    await new Promise((r) => setTimeout(r, 40));
    core.stop();
    assert.deepEqual(out.lines, ['xyz']);
  });

  it('garbage lines are injected before the chosen round', async () => {
    const out = await play({ garbage: [{ beforeRound: 2, line: 'not json at all' }] }, { until: (o) => o.lines.length >= 5 });
    const at = out.lines.indexOf('not json at all');
    assert.ok(at > 1, 'after hello and the first sample');
    assert.equal(JSON.parse(out.lines[at + 1]).t, 's');
  });

  it('silentAfterSamples: stops writing but never ends', async () => {
    const out = { lines: [], exit: null };
    const core = new FakeDeviceCore({ intervalMs: 5, procsIntervalMs: 0, silentAfterSamples: 2 }, { write: (l) => out.lines.push(l), writeErr() {}, exit: (c) => { out.exit = c; } });
    core.start();
    await new Promise((r) => setTimeout(r, 120));
    core.stop();
    assert.equal(out.lines.filter((l) => l.startsWith('{"t":"s"')).length, 2);
    assert.equal(out.exit, null);
  });

  it('exit: prints an ssh-like message and ends with status 255 without any hello', async () => {
    const out = await play({ exit: { afterMs: 10, code: 255, stderr: 'ssh: connect to host x port 22: Operation timed out' } }, { until: (o) => o.exit !== null });
    assert.equal(out.exit, 255);
    assert.match(out.stderr, /Operation timed out\n$/);
    assert.deepEqual(out.lines, []);
  });

  it('die: ends after some samples with the given status', async () => {
    const out = await play({ die: { afterSamples: 2, stderr: 'Timeout, server not responding.' } }, { until: (o) => o.exit !== null });
    assert.equal(out.exit, 255);
    assert.equal(out.lines.filter((l) => l.startsWith('{"t":"s"')).length, 2);
  });

  it('runs for as long as it is left alone with bounded, finite values (development mode)', () => {
    let now = 0;
    const core = new FakeDeviceCore({}, { write() {}, writeErr() {}, exit() {}, now: () => now });
    let previous = null;
    for (let round = 1; round <= 4000; round += 1) { // 2 hours and 13 minutes of device time at the real 2 s cadence
      now = round * 2000;
      core.round = round;
      const s = core._sample();
      for (const v of Object.values(s.v)) assert.ok(Number.isFinite(v) && v >= 0);
      if (previous !== null && 'cpu/total/usage' in s.v) assert.ok(Math.abs(s.v['cpu/total/usage'] - previous) < 8, 'slowly varying');
      if ('cpu/total/usage' in s.v) previous = s.v['cpu/total/usage'];
    }
  });
});

describe('fake device as a real program', () => {
  it('prints lines on stdout and ends when told to (SIGTERM)', async () => {
    const child = spawnFakeDevice({ intervalMs: 10, procsIntervalMs: 0 });
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { text += c; });
    await waitFor(() => text.split('\n').length > 3, { label: 'some lines' });
    assert.equal(parseDeviceLine(text.split('\n')[0]).msg.t, 'hello');
    child.kill('SIGTERM');
    const [code, signal] = await once(child, 'exit');
    assert.ok(code === 0 || signal === 'SIGTERM');
  });

  it('watchStdin: ends by itself when standard input ends, like the Windows collector', async () => {
    const child = spawnFakeDevice({ kind: 'windows', intervalMs: 10, procsIntervalMs: 0, watchStdin: true });
    child.stdout.resume();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(child.exitCode, null, 'alive while stdin is open');
    child.stdin.end();
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  });

  it('exit option: stderr text and status 255 like a failed ssh', async () => {
    const child = spawnFakeDevice({ exit: { code: 255, stderr: 'm01: Permission denied (publickey).' } });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { err += c; });
    child.stdout.resume();
    const [code] = await once(child, 'exit');
    assert.equal(code, 255);
    await waitFor(() => err.includes('Permission denied'));
  });
});

describe('createFakeSpawn', () => {
  it('parses an ssh argument array into host and remote command', () => {
    assert.deepEqual(parseSshArgs(['-T', '-o', 'BatchMode=yes', '--', 'm01', '/bin/sh', '-s']), { host: 'm01', rest: ['/bin/sh', '-s'] });
    assert.deepEqual(parseSshArgs(['-o', 'A=b', 'host']), { host: 'host', rest: [] });
  });

  it('answers an unknown host like ssh does when the name cannot be resolved', async () => {
    const spawn = createFakeSpawn({ devices: {} });
    const child = spawn('/usr/bin/ssh', ['--', 'ghost', 'cmd /c ver; uname -s']);
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 255);
    await waitFor(() => /Could not resolve hostname ghost/.test(err));
  });

  it('answers the probe like each kind of machine', async () => {
    const spawn = createFakeSpawn({ devices: { a: { kind: 'mac' }, b: { kind: 'windows' }, c: { kind: 'linux' } } });
    const answers = {};
    for (const id of ['a', 'b', 'c']) {
      const child = spawn('/usr/bin/ssh', ['--', id, 'cmd /c ver; uname -s']);
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      await once(child, 'exit');
      answers[id] = out;
    }
    assert.match(answers.a, /^Darwin/);
    assert.match(answers.b, /Windows/);
    assert.match(answers.c, /^Linux/);
  });

  it('every state of the FIELDS table is reachable for the generator', () => {
    // sanity: the generator knows a shape for each family/field it can be asked to produce
    for (const [family, fields] of Object.entries(FIELDS)) {
      for (const field of Object.keys(fields)) {
        if (['usedPct'].includes(field)) continue;
        const name = `${family}/${family === 'cpu' || family === 'disk' ? 'total' : '0'}/${field}`;
        if (!parseSeriesName(name)) continue;
        const core = new FakeDeviceCore({ series: [name] }, { write() {}, writeErr() {}, exit() {} });
        const v = core.valueOf(name);
        assert.ok(Number.isFinite(v) && v >= 0, name);
      }
    }
  });
});
