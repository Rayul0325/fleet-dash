// Spec 4.5, 5.2, 5.3, 6.2: what the manager does with the lines a device sends.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openStore } from '../store/index.js';
import { fakeStore, makeEnv, waitFor } from './testkit.js';

const base = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
const withCollector = (collector, extra = {}) => ({ fake: { m01: { kind: 'mac', collector: { ...base, ...collector } } }, ...extra });
const raw = (beforeRound, obj) => ({ beforeRound, line: typeof obj === 'string' ? obj : JSON.stringify(obj) });

describe('bad lines (spec 4.5)', () => {
  it('are counted and dropped, and the session stays up', async (t) => {
    const env = await makeEnv(t, withCollector({
      garbage: [
        raw(2, 'this is not json'),
        raw(2, { t: 'zzz' }),
        raw(3, { t: 's', v: { 'cpu/total/usage': 'high' }, f: [] }),
        raw(3, '{"t":"s","v":'),
        raw(4, ''),
        raw(4, { t: 's', v: { 'cpu/total/usage': 1e999 }, f: [] }),
      ],
    }));
    await env.waitSamples('m01', 8);
    assert.equal(env.calls('m01', 'collect').length, 1, 'no reconnect because of garbage');
    assert.equal(env.manager.getStatus('m01').status, 'online');
    assert.ok(env.manager.getStatus('m01').badLines >= 5, `badLines ${env.manager.getStatus('m01').badLines}`);
    for (const i of env.store.ingests) for (const v of Object.values(i.values)) assert.ok(Number.isFinite(v));
  });

  it('a sample before any hello is a bad line, not data', async (t) => {
    const early = { t: 's', v: { 'cpu/total/usage': 5 }, f: [] };
    const env = await makeEnv(t, withCollector({ noHello: true, raw: [JSON.stringify(early)] }, { manager: { helloTimeoutMs: 100 } }));
    await waitFor(() => env.manager.getStatus('m01').badLines >= 1, { label: 'counted as a bad line' });
    assert.equal(env.samples('m01').length, 0);
    assert.equal(env.store.ingests.length, 0);
  });
});

describe('samples (spec 4.1, 5.3)', () => {
  it('are stamped with the hub clock on receipt, in milliseconds', async (t) => {
    let n = 0;
    const clock = () => 1_700_000_000_000 + (n += 7);
    const env = await makeEnv(t, withCollector({}, { manager: { clock } }));
    await env.waitSamples('m01', 3);
    const ts = env.samples('m01').map((e) => e.ts);
    assert.ok(ts.every((x) => x > 1_700_000_000_000 && x < 1_700_000_000_000 + 1e6));
    assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
    const first = env.store.ingests[0];
    assert.equal(first.ts, ts[0], 'the stored timestamp is the same one the event carries');
  });

  it('event and store get the same values: device values + derived values, failed list combined', async (t) => {
    const env = await makeEnv(t, withCollector({ failed: ['gpu/0/usage'] }));
    await env.waitSamples('m01', 3);
    const e = env.samples('m01')[0];
    const i = env.store.ingests[0];
    assert.deepEqual(Object.keys(e).sort(), ['deviceId', 'f', 'ts', 'v']);
    assert.deepEqual(e.v, i.values);
    assert.deepEqual(e.f, i.failed);
    assert.ok(e.f.includes('gpu/0/usage'));
    assert.ok(!Object.hasOwn(e.v, 'gpu/0/usage'), 'a failed read is never a value, and never a zero');
  });

  it('never invents a zero: failed and missing values are absent everywhere', async (t) => {
    const env = await makeEnv(t, withCollector({ failed: ['gpu/0/usage'], missing: ['net/en0/rxRate'] }));
    await env.waitSamples('m01', 5);
    for (const i of env.store.ingests) {
      assert.ok(!Object.hasOwn(i.values, 'gpu/0/usage'));
      assert.ok(!Object.hasOwn(i.values, 'net/en0/rxRate'));
      assert.ok(i.failed.includes('gpu/0/usage'), 'listed in f by the device');
      assert.ok(i.failed.includes('net/en0/rxRate'), 'a fast value simply missing from the line counts as read failed');
    }
  });

  it('a slow-group value that is not due this round is NOT a read failure', async (t) => {
    const env = await makeEnv(t, withCollector({}));
    await env.waitSamples('m01', 7);
    const slow = ['disk/Macintosh HD/used', 'battery/main/percent', 'uptime/main/seconds'];
    const rounds = env.samples('m01');
    const withSlow = rounds.filter((e) => Object.hasOwn(e.v, slow[0]));
    const without = rounds.filter((e) => !Object.hasOwn(e.v, slow[0]));
    assert.ok(withSlow.length >= 2 && without.length >= 3);
    for (const e of without) for (const n of slow) assert.ok(!e.f.includes(n), `${n} flagged in ${JSON.stringify(e.f)}`);
  });

  it('values of a name the device never announced (not in series) are dropped; its failures are ignored', async (t) => {
    const env = await makeEnv(t, withCollector({
      garbage: [raw(2, { t: 's', v: { 'temp/cpu/celsius': 50, 'cpu/total/usage': 10 }, f: ['fan/0/rpm'] })],
    }));
    await waitFor(() => env.samples('m01').some((e) => e.v['cpu/total/usage'] === 10), { label: 'injected sample' });
    const e = env.samples('m01').find((x) => x.v['cpu/total/usage'] === 10);
    assert.ok(!Object.hasOwn(e.v, 'temp/cpu/celsius'), 'cannot measure: it is not in series, so it is never stored');
    assert.ok(!e.f.includes('fan/0/rpm'), 'a name outside series is not "read failed" either');
    assert.ok(env.manager.getStatus('m01').unlisted >= 1);
  });

  it('keeps Korean names exactly', async (t) => {
    const env = await makeEnv(t, withCollector({ korean: true }));
    await env.waitSamples('m01', 2);
    assert.ok(env.samples('m01')[0].v['disk/데이터 볼륨/used'] > 0);
    assert.ok(env.config.getDevice('m01').series.includes('disk/데이터 볼륨/total'));
    await waitFor(() => env.events.procs.length >= 1);
    assert.equal(env.events.procs[0].cpu[0].name, '크롬');
  });

  it('updates lastSeenAt on every sample', async (t) => {
    const env = await makeEnv(t, withCollector({}));
    await env.waitSamples('m01', 3);
    const last = env.samples('m01').at(-1).ts;
    assert.equal(env.manager.getStatus('m01').lastSeenAt, last);
    assert.equal(env.config.getDevice('m01').lastSeenAt, last);
  });
});

describe('derived values (spec 5.2): they appear with their ingredients and fail with them', () => {
  const GB = 1e9;
  const values = { 'ram/main/used': 8 * GB, 'ram/main/total': 16 * GB, 'disk/Macintosh HD/used': 250 * GB, 'disk/Macintosh HD/total': 1000 * GB, 'vram/0/used': 2 * GB };

  it('are computed from the values of the round plus the last known totals', async (t) => {
    const env = await makeEnv(t, withCollector({ values }));
    await env.waitSamples('m01', 5);
    const [r1, r2, r3, r4] = env.samples('m01');
    // round 1 is a slow round: disk values and ram total are present
    assert.equal(r1.v['ram/main/usedPct'], 50);
    assert.equal(r1.v['disk/Macintosh HD/usedPct'], 25);
    assert.equal(r1.v['vram/0/usedPct'], 12.5, 'a Mac has no vram total: used / ram total');
    // rounds 2 and 3: only fast ingredients -> ram and vram usedPct still computed from the known total, disk is not due
    for (const r of [r2, r3]) {
      assert.equal(r.v['ram/main/usedPct'], 50);
      assert.equal(r.v['vram/0/usedPct'], 12.5);
      assert.ok(!Object.hasOwn(r.v, 'disk/Macintosh HD/usedPct'));
      assert.ok(!r.f.includes('disk/Macintosh HD/usedPct'), 'a slow derived value that is not due is not a failure');
    }
    assert.equal(r4.v['disk/Macintosh HD/usedPct'], 25, 'next slow round');
  });

  it('fail together with a fast ingredient that the device could not read', async (t) => {
    const env = await makeEnv(t, withCollector({ values, failedRounds: [{ round: 2, names: ['ram/main/used'] }] }));
    await env.waitSamples('m01', 4);
    const r2 = env.samples('m01')[1];
    assert.ok(r2.f.includes('ram/main/used'));
    assert.ok(r2.f.includes('ram/main/usedPct'), `derived failure follows its ingredient: ${JSON.stringify(r2.f)}`);
    assert.ok(!Object.hasOwn(r2.v, 'ram/main/usedPct'), 'no stale or zero percentage');
    assert.ok(env.store.ingests[1].failed.includes('ram/main/usedPct'), 'the store hears about it too');
    assert.equal(env.samples('m01')[2].v['ram/main/usedPct'], 50, 'and it comes back with the ingredient');
  });

  it('fail together with a total that failed in its slow round', async (t) => {
    const env = await makeEnv(t, withCollector({ values, failedRounds: [{ round: 4, names: ['ram/main/total'] }] }));
    await env.waitSamples('m01', 5);
    const r4 = env.samples('m01')[3];
    assert.ok(r4.f.includes('ram/main/total'));
    assert.ok(r4.f.includes('ram/main/usedPct'));
    assert.ok(!Object.hasOwn(r4.v, 'ram/main/usedPct'));
  });

  it('a fast ingredient simply missing from the line fails the derived value too', async (t) => {
    const env = await makeEnv(t, withCollector({ values, missing: ['vram/0/used'] }));
    await env.waitSamples('m01', 3);
    for (const e of env.samples('m01')) {
      assert.ok(e.f.includes('vram/0/used'));
      assert.ok(e.f.includes('vram/0/usedPct'));
    }
  });

  it('no derived value exists for a device whose series lacks the ingredients (cannot measure)', async (t) => {
    const env = await makeEnv(t, withCollector({ series: ['cpu/total/usage', 'ram/main/used'], values: { 'ram/main/used': 5 } }));
    await env.waitSamples('m01', 3);
    for (const e of env.samples('m01')) {
      assert.ok(!Object.keys(e.v).some((k) => k.endsWith('/usedPct')));
      assert.ok(!e.f.some((k) => k.endsWith('/usedPct')));
    }
  });

  it('end to end with the real history store: derived values are stored, failed reads leave a gap, never a zero', async (t) => {
    let store;
    const env = await makeEnv(t, {
      ...withCollector({ values, failed: ['gpu/0/usage'], intervalMs: 15 }),
      store: (dir) => { store = openStore(join(dir, 'history.db'), { autoMaintain: false }); return store; },
    });
    await env.waitSamples('m01', 8);
    store.flush();
    const now = Date.now();
    const h = store.history({ deviceId: 'm01', series: ['ram/main/usedPct', 'gpu/0/usage', 'cpu/total/usage'], from: now - 60_000, to: now + 1000 });
    assert.ok(h.series['ram/main/usedPct'].length >= 1);
    assert.ok(h.series['ram/main/usedPct'].every((p) => p[1] === 50));
    assert.deepEqual(h.series['gpu/0/usage'], [], 'a name that always failed has no points at all');
    assert.ok(h.series['cpu/total/usage'].length >= 1);
    await env.manager.stop();
    store.close();
  });
});

describe('process lists (spec 4.5, 6.2, hard rule 5)', () => {
  it('are emitted as procs events and handed to the store', async (t) => {
    const env = await makeEnv(t, withCollector({}));
    await waitFor(() => env.events.procs.length >= 1, { label: 'procs event' });
    const e = env.events.procs[0];
    assert.deepEqual(Object.keys(e).sort(), ['cpu', 'deviceId', 'gpu', 'ram', 'ts']);
    assert.equal(e.deviceId, 'm01');
    assert.equal(e.gpu, null);
    assert.equal(e.cpu.length, 5);
    assert.deepEqual(Object.keys(e.cpu[0]).sort(), ['cpu', 'gpu', 'name', 'pid', 'ram']);
    assert.ok(env.store.procs.length >= 1);
    const saved = env.store.procs[0];
    assert.equal(saved.deviceId, 'm01');
    assert.equal(saved.ts, e.ts);
    assert.deepEqual(saved.snapshot, { cpu: e.cpu, ram: e.ram, gpu: null });
  });

  it('never keep a command line: anything beyond the five allowed keys is dropped', async (t) => {
    const row = { name: 'node', pid: 7, cpu: 1, ram: 2, gpu: null, cmdline: '/usr/bin/node --token=SECRET', args: ['--key', 'SECRET'] };
    const env = await makeEnv(t, withCollector({ procsIntervalMs: 0, garbage: [raw(2, { t: 'p', cpu: [row], ram: [row], gpu: null })] }));
    await waitFor(() => env.events.procs.length >= 1);
    const text = JSON.stringify([env.events.procs, env.store.procs]);
    assert.ok(!text.includes('SECRET'));
    assert.ok(!text.includes('cmdline'));
  });
});

describe('hello and spec lines (spec 3.1, 10.1)', () => {
  it('hello stores kind, spec and series in the config and announces a devices event once', async (t) => {
    const silent = { intervalMs: 20, procsIntervalMs: 0, die: { afterSamples: 2 } };
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', collector: (n) => (n === 1 ? silent : { ...base }) } } });
    await waitFor(() => env.calls('m01', 'collect').length >= 2 && env.samples('m01').length >= 4);
    const dev = env.config.getDevice('m01');
    assert.equal(dev.kind, 'mac');
    assert.equal(dev.spec.chip, 'Fake Silicon');
    assert.ok(dev.series.includes('cpu/total/usage'));
    assert.equal(env.events.devices.length, 1, 'the second hello was identical, so nothing changed');
    assert.deepEqual(env.events.devices[0], {});
  });

  it('a changed series list on reconnect is stored and announced again', async (t) => {
    const first = { intervalMs: 20, procsIntervalMs: 0, die: { afterSamples: 1 }, series: ['cpu/total/usage'] };
    const second = { intervalMs: 20, procsIntervalMs: 0, series: ['cpu/total/usage', 'gpu/0/usage'] };
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', collector: (n) => (n === 1 ? first : second) } } });
    await waitFor(() => env.config.getDevice('m01').series?.length === 2, { label: 'new series stored' });
    assert.equal(env.events.devices.length, 2);
  });

  it('a spec line updates the stored spec', async (t) => {
    const spec = { model: 'Changed', chip: 'X', cores: 1, ramTotal: 1, gpus: [], osName: 'macOS', osVersion: '1', hostname: 'h' };
    const env = await makeEnv(t, withCollector({ garbage: [raw(2, { t: 'spec', spec })] }));
    await waitFor(() => env.config.getDevice('m01').spec?.model === 'Changed', { label: 'spec updated' });
    assert.ok(env.events.devices.length >= 2);
  });
});

describe('the store and the config may fail without taking the session down', () => {
  it('a throwing store is reported and the session continues', async (t) => {
    const store = fakeStore();
    let calls = 0;
    store.ingest = () => { calls += 1; throw new Error('disk full'); };
    const env = await makeEnv(t, { ...withCollector({}), store });
    await waitFor(() => calls >= 3, { label: 'ingest attempts continue' });
    assert.equal(env.manager.getStatus('m01').status, 'online');
    assert.ok(env.managerErrors.length >= 1);
    assert.equal(env.calls('m01', 'collect').length, 1);
  });

  it('a throwing event listener does not break the manager', async (t) => {
    const env = await makeEnv(t, withCollector({}));
    env.manager.on('sample', () => { throw new Error('listener bug'); });
    await env.waitSamples('m01', 5);
    assert.equal(env.manager.getStatus('m01').status, 'online');
    assert.ok(env.managerErrors.some((e) => /listener bug/.test(String(e?.message ?? e))));
  });
});
