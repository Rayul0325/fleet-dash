// The "latest sample" of `/api/state`: failure is sticky per name, a new session starts clean, `at` says
// how old each value is (handoff hard constraint 2: a stale number never looks current).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySample, applyStatus, pruneEntry } from './latest.js';
import { call, makeHub, waitFor } from './testkit.js';

const FAST = { 'cpu/total/usage': 10, 'ram/main/used': 5e9 };
const SLOW_OK = { 'disk/Data/used': 100e9, 'disk/Data/usedPct': 40 };
const SLOW_FAILED = ['disk/Data/used', 'disk/Data/usedPct'];

function rounds(latest, list) {
  for (const [ts, v, f] of list) applySample(latest, 'm01', ts, v, f);
  return latest.get('m01');
}

test('latest: slow value fails in its own round, then several fast rounds: still failed, the old number never appears without the flag', () => {
  const latest = new Map();
  rounds(latest, [[1000, { ...FAST, ...SLOW_OK }, []]]);
  assert.deepEqual(latest.get('m01').f, []);
  applySample(latest, 'm01', 62_000, { ...FAST }, SLOW_FAILED); // the slow round failed
  assert.deepEqual(latest.get('m01').f, SLOW_FAILED);
  for (let i = 1; i <= 5; i += 1) {
    const e = applySample(latest, 'm01', 62_000 + i * 2000, { ...FAST }, []); // fast rounds do not mention the slow names
    assert.deepEqual(e.f, SLOW_FAILED, `fast round ${i}: the failure is not forgotten`);
    assert.equal(e.v['disk/Data/used'], 100e9, 'the old number is still there ...');
    assert.ok(e.f.includes('disk/Data/used'), '... and carries its flag');
    assert.equal(e.at['disk/Data/used'], 1000, 'at keeps the time of the last successful read');
    assert.equal(e.at['cpu/total/usage'], e.ts, 'a fast name is read in every round');
  }
});

test('latest: a failed name recovers only when a number for that same name arrives', () => {
  const latest = new Map();
  rounds(latest, [[1000, { ...FAST, ...SLOW_OK }, []], [62_000, { ...FAST }, SLOW_FAILED], [64_000, { ...FAST }, []]]);
  assert.deepEqual(latest.get('m01').f, SLOW_FAILED);
  // only one of the two reads again: only that one recovers
  let e = applySample(latest, 'm01', 122_000, { ...FAST, 'disk/Data/used': 101e9 }, []);
  assert.deepEqual(e.f, ['disk/Data/usedPct']);
  assert.equal(e.v['disk/Data/used'], 101e9);
  assert.equal(e.at['disk/Data/used'], 122_000);
  assert.equal(e.at['disk/Data/usedPct'], 1000);
  e = applySample(latest, 'm01', 124_000, { ...FAST, 'disk/Data/usedPct': 41 }, []);
  assert.deepEqual(e.f, []);
  assert.equal(e.v['disk/Data/usedPct'], 41);
  assert.equal(e.at['disk/Data/usedPct'], 124_000);
});

test('latest: a fast name that fails is flagged by the round itself and recovers with the next number; a name that never had a number can fail', () => {
  const latest = new Map();
  rounds(latest, [[1000, { ...FAST }, []]]);
  let e = applySample(latest, 'm01', 3000, { 'ram/main/used': 5e9 }, ['cpu/total/usage']);
  assert.deepEqual(e.f, ['cpu/total/usage']);
  assert.equal(e.v['cpu/total/usage'], 10, 'the previous number is kept, flagged');
  e = applySample(latest, 'm01', 5000, { ...FAST, 'cpu/total/usage': 12 }, []);
  assert.deepEqual(e.f, []);
  assert.equal(e.at['cpu/total/usage'], 5000);
  e = applySample(latest, 'm01', 7000, { ...FAST }, ['battery/main/percent']);
  assert.deepEqual(e.f, ['battery/main/percent']);
  assert.equal(e.v['battery/main/percent'], undefined, 'no number ever, none invented');
  assert.equal(e.at['battery/main/percent'], undefined);
});

test('latest: at is correct for a fast and a slow name, and a round that omits a slow name changes nothing for it', () => {
  const latest = new Map();
  rounds(latest, [[1000, { ...FAST, ...SLOW_OK }, []], [3000, { ...FAST }, []], [5000, { ...FAST }, []]]);
  const e = latest.get('m01');
  assert.equal(e.ts, 5000);
  assert.equal(e.at['cpu/total/usage'], 5000);
  assert.equal(e.at['disk/Data/used'], 1000);
  assert.deepEqual(e.f, []);
  assert.equal(e.v['disk/Data/used'], 100e9);
});

test('latest: a new session starts clean; while the device is not online the last values stay', () => {
  const latest = new Map();
  const seen = new Map();
  assert.equal(applyStatus(latest, seen, 'm01', 'online'), false, 'nothing to drop at the first connection');
  rounds(latest, [[1000, { ...FAST, ...SLOW_OK }, []], [62_000, { ...FAST }, SLOW_FAILED]]);
  for (const status of ['connecting', 'unreachable', 'unreachable', 'auth_failed']) {
    assert.equal(applyStatus(latest, seen, 'm01', status), false);
    assert.ok(latest.get('m01'), `${status}: the last values are kept (the screen dims the card)`);
    assert.equal(latest.get('m01').v['cpu/total/usage'], 10);
    assert.deepEqual(latest.get('m01').f, SLOW_FAILED);
  }
  assert.equal(applyStatus(latest, seen, 'm01', 'online'), true, 'back online: the old session is dropped');
  assert.equal(latest.has('m01'), false, 'numbers measured before the outage are not shown as current');
  // the new session builds up from nothing: no failure flag and no number carried over
  const e = applySample(latest, 'm01', 100_000, { ...FAST }, []);
  assert.deepEqual(e.f, []);
  assert.equal(e.v['disk/Data/used'], undefined);
  assert.equal(e.at['disk/Data/used'], undefined);
  assert.equal(applyStatus(latest, seen, 'm01', 'online'), false, 'a repeated online does not drop anything');
  assert.ok(latest.get('m01'));
  // other devices are untouched
  applySample(latest, 'm03', 100_000, { ...FAST }, []);
  applyStatus(latest, seen, 'm01', 'unreachable');
  applyStatus(latest, seen, 'm01', 'online');
  assert.ok(latest.get('m03'));
});

test('latest: names a device no longer lists are forgotten everywhere (v, f, at)', () => {
  const latest = new Map();
  const e = rounds(latest, [[1000, { ...FAST, ...SLOW_OK }, []], [2000, { ...FAST }, ['battery/main/percent', ...SLOW_FAILED]]]);
  pruneEntry(e, new Set(['cpu/total/usage', 'disk/Data/used']));
  assert.deepEqual(Object.keys(e.v), ['cpu/total/usage', 'disk/Data/used']);
  assert.deepEqual(Object.keys(e.at), ['cpu/total/usage', 'disk/Data/used']);
  assert.deepEqual(e.f, ['disk/Data/used']);
});

// ---- through the hub: manager events in, /api/state out

async function silentHub(t) {
  // m03 never answers by itself, so the test is the only source of its samples and status changes
  const env = await makeHub(t, { devices: ['m03'], fake: { m03: { kind: 'mac', connectError: 'timeout' } } });
  await waitFor(() => env.manager.getStatus('m03')?.status === 'unreachable', { label: 'm03 unreachable (settled)' });
  env.config.updateRuntime('m03', { kind: 'mac', series: ['cpu/total/usage', 'ram/main/used', 'disk/Data/used', 'disk/Data/total'] });
  return env;
}
const state = async (env) => (await call(env, { path: '/api/state' })).json.latest.m03;
const sample = (env, ts, v, f = []) => env.manager.emit('sample', { deviceId: 'm03', ts, v, f });
const status = (env, s) => env.manager.emit('status', { deviceId: 'm03', status: s, statusReason: null, helper: { state: 'not_needed', reason: null, leftover: false }, lastSeenAt: null });

test('/api/state latest: sticky failure, at, reset on a new session, values kept while unreachable', async (t) => {
  const env = await silentHub(t);
  status(env, 'online');
  sample(env, 1000, { 'cpu/total/usage': 10, 'ram/main/used': 5e9, 'disk/Data/used': 100e9, 'disk/Data/usedPct': 40 });
  let l = await state(env);
  assert.deepEqual(Object.keys(l).sort(), ['at', 'f', 'ts', 'v']);
  assert.deepEqual(l.f, []);
  assert.equal(l.at['disk/Data/used'], 1000);
  // the slow round fails, then three fast rounds
  sample(env, 31_000, { 'cpu/total/usage': 11, 'ram/main/used': 5e9 }, ['disk/Data/used', 'disk/Data/usedPct']);
  for (const ts of [33_000, 35_000, 37_000]) sample(env, ts, { 'cpu/total/usage': 12, 'ram/main/used': 5e9 });
  l = await state(env);
  assert.deepEqual(l.f, ['disk/Data/used', 'disk/Data/usedPct']);
  assert.equal(l.v['disk/Data/used'], 100e9);
  assert.equal(l.at['disk/Data/used'], 1000);
  assert.equal(l.at['cpu/total/usage'], 37_000);
  assert.equal(l.ts, 37_000);
  // unreachable: the values stay
  status(env, 'unreachable');
  l = await state(env);
  assert.equal(l.v['cpu/total/usage'], 12);
  assert.deepEqual(l.f, ['disk/Data/used', 'disk/Data/usedPct']);
  // a new session: clean slate; the first rounds carry no old number
  status(env, 'connecting');
  status(env, 'online');
  assert.equal(await state(env), undefined, 'nothing from before the outage');
  sample(env, 90_000, { 'cpu/total/usage': 3, 'ram/main/used': 4e9 });
  l = await state(env);
  assert.deepEqual(l.f, []);
  assert.equal(l.v['disk/Data/used'], undefined);
  assert.deepEqual(Object.keys(l.at).sort(), ['cpu/total/usage', 'ram/main/used']);
  // recovery in the new session
  sample(env, 120_000, { 'cpu/total/usage': 3, 'disk/Data/used': 101e9 });
  l = await state(env);
  assert.equal(l.at['disk/Data/used'], 120_000);
});
