import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyValue, combineStates, deviceNotice, availableNames, awayNotice } from './classify.js';
import { mergeSample, startsNewSession } from './latest.js';

const mac = (over = {}) => ({
  id: 'm01', displayName: 'm01', color: '#2f6fed', kind: 'mac', status: 'online', statusReason: null,
  series: ['cpu/total/usage', 'ram/main/used', 'ram/main/total', 'disk/C/used', 'disk/C/total', 'gpu/0/usage'],
  lastSeenAt: 1000, spec: null, ...over,
});
const entry = (v, f = [], at = {}) => ({ ts: 5000, v, f, at });

// table: [description, device, entry, name, expected state, expected value]
const table = [
  ['plain number', mac(), entry({ 'cpu/total/usage': 12.5 }, [], { 'cpu/total/usage': 4000 }), 'cpu/total/usage', 'ok', 12.5],
  ['zero is a real value', mac(), entry({ 'cpu/total/usage': 0 }), 'cpu/total/usage', 'ok', 0],
  ['name not in series is unsupported', mac(), entry({ 'cpu/total/usage': 3 }), 'fan/0/rpm', 'unsupported', null],
  ['unsupported even when a stray number exists', mac(), entry({ 'fan/0/rpm': 900 }), 'fan/0/rpm', 'unsupported', null],
  ['in f -> failed, keeps the last number', mac(), entry({ 'gpu/0/usage': 55 }, ['gpu/0/usage']), 'gpu/0/usage', 'failed', 55],
  ['in f, never had a number', mac(), entry({}, ['gpu/0/usage']), 'gpu/0/usage', 'failed', null],
  ['in series, not in v and not in f -> failed', mac(), entry({ 'cpu/total/usage': 1 }), 'gpu/0/usage', 'failed', null],
  ['derived ram usedPct is available', mac(), entry({ 'ram/main/usedPct': 41 }), 'ram/main/usedPct', 'ok', 41],
  ['derived value missing its ingredients is unsupported', mac({ series: ['ram/main/used'] }), entry({}), 'ram/main/usedPct', 'unsupported', null],
  ['derived disk usedPct', mac(), entry({ 'disk/C/usedPct': 0 }), 'disk/C/usedPct', 'ok', 0],
  ['series null -> never connected', mac({ series: null, status: 'unreachable' }), undefined, 'cpu/total/usage', 'never', null],
  ['no entry yet -> pending', mac(), undefined, 'cpu/total/usage', 'pending', null],
  ['offline device keeps its last value (card is dimmed elsewhere)', mac({ status: 'unreachable' }), entry({ 'cpu/total/usage': 7 }), 'cpu/total/usage', 'ok', 7],
];
for (const [desc, dev, ent, name, state, value] of table) {
  test(`classifyValue: ${desc}`, () => {
    const r = classifyValue(dev, ent, name);
    assert.equal(r.state, state);
    assert.equal(r.value, value);
  });
}

test('classifyValue: lastGoodAt comes from `at`', () => {
  const r = classifyValue(mac(), entry({ 'gpu/0/usage': 55 }, ['gpu/0/usage'], { 'gpu/0/usage': 3210 }), 'gpu/0/usage');
  assert.equal(r.lastGoodAt, 3210);
});

test('classifyValue: a missing device is treated as never connected', () => {
  assert.equal(classifyValue(undefined, undefined, 'cpu/total/usage').state, 'never');
});

test('the three states are all different from each other', () => {
  const d = mac();
  const e = entry({ 'cpu/total/usage': 0 }, ['gpu/0/usage']);
  const states = ['cpu/total/usage', 'fan/0/rpm', 'gpu/0/usage'].map((n) => classifyValue(d, e, n).state);
  assert.deepEqual(states, ['ok', 'unsupported', 'failed']);
});

test('availableNames includes computed names and is cached per series array', () => {
  const s = mac().series;
  assert.ok(availableNames(s).has('ram/main/usedPct'));
  assert.equal(availableNames(s), availableNames(s));
});

test('combineStates: a line is only as good as its worst part', () => {
  const i = (state) => ({ state, value: null, lastGoodAt: null });
  assert.equal(combineStates([i('ok'), i('ok')]), 'ok');
  assert.equal(combineStates([i('failed'), i('ok')]), 'failed', 'one failed part makes the whole line failed');
  assert.equal(combineStates([i('ok'), i('pending')]), 'pending');
  assert.equal(combineStates([i('pending'), i('failed')]), 'failed');
  assert.equal(combineStates([i('unsupported'), i('failed')]), 'failed');
  assert.equal(combineStates([i('unsupported'), i('ok')]), 'ok', 'a part the device cannot measure is not a part');
  assert.equal(combineStates([i('never'), i('never')]), 'never');
  assert.equal(combineStates([i('unsupported'), i('unsupported')]), 'unsupported');
  assert.equal(combineStates([]), 'unsupported');
});

test('deviceNotice: unreachable says how long ago', () => {
  const n = deviceNotice(mac({ status: 'unreachable', lastSeenAt: 1_000_000 }), 1_000_000 + 5 * 60_000);
  assert.equal(n.text, '응답 없음 · 마지막 응답 5분 전');
  assert.equal(n.dim, true);
});

test('deviceNotice: never connected, auth failure with reason, unsupported, online', () => {
  assert.equal(deviceNotice(mac({ series: null, status: 'connecting' }), 0).text, '아직 연결된 적 없음');
  assert.match(deviceNotice(mac({ series: null, status: 'unreachable' }), 0).text, /아직 연결된 적 없음/);
  const a = deviceNotice(mac({ status: 'auth_failed', statusReason: 'host_key_unknown' }), 0);
  assert.equal(a.text, '접속 거부');
  assert.match(a.detail, /한 번 직접 접속/);
  assert.equal(deviceNotice(mac({ status: 'unsupported' }), 0).text, '지원하지 않는 종류');
  const on = deviceNotice(mac(), 0);
  assert.equal(on.dim, false);
  assert.equal(on.kind, 'online');
  assert.equal(deviceNotice(mac({ status: 'unreachable', lastSeenAt: null }), 0).text, '응답 없음 · 마지막 응답 기록 없음');
});

test('mergeSample: failures are sticky per name until that name delivers a number', () => {
  let e = mergeSample(undefined, { ts: 1, v: { a: 1, b: 2 }, f: [] });
  e = mergeSample(e, { ts: 2, v: { a: 3 }, f: ['b'] });
  assert.deepEqual(e.f, ['b']);
  assert.equal(e.v.b, 2, 'keeps the old number');
  assert.equal(e.at.b, 1);
  e = mergeSample(e, { ts: 3, v: { a: 4 }, f: [] });
  assert.deepEqual(e.f, ['b'], 'a round that does not mention b changes nothing');
  e = mergeSample(e, { ts: 4, v: { b: 9 }, f: [] });
  assert.deepEqual(e.f, []);
  assert.deepEqual(e.at, { a: 3, b: 4 });
  assert.equal(e.ts, 4);
});

test('mergeSample ignores non-finite numbers and does not mutate the input', () => {
  const prev = { ts: 1, v: { a: 1 }, f: [], at: { a: 1 } };
  const e = mergeSample(prev, { ts: 2, v: { a: NaN, b: 5 }, f: [] });
  assert.equal(e.v.a, 1);
  assert.equal(e.v.b, 5);
  assert.deepEqual(prev, { ts: 1, v: { a: 1 }, f: [], at: { a: 1 } });
});

test('startsNewSession only for a return to online from another state', () => {
  assert.equal(startsNewSession('unreachable', 'online'), true);
  assert.equal(startsNewSession('connecting', 'online'), true);
  assert.equal(startsNewSession('online', 'online'), false);
  assert.equal(startsNewSession(undefined, 'online'), false);
  assert.equal(startsNewSession('online', 'unreachable'), false);
});

test('deviceNotice: an unsupported computer with no series says so, not "never connected" (T16, spec 3.2)', () => {
  const n = deviceNotice(mac({ series: null, status: 'unsupported', kind: 'unsupported' }), 0);
  assert.equal(n.text, '지원하지 않는 종류');
  assert.equal(n.kind, 'unsupported');
  assert.equal(n.dim, true);
  assert.equal(deviceNotice(mac({ series: null, status: 'connecting' }), 0).text, '아직 연결된 적 없음', 'a plain never-connected device keeps its wording');
});

test('awayNotice: none while online; otherwise the same words as the by-device tile notice', () => {
  const now = 1_000_000 + 5 * 60_000;
  assert.equal(awayNotice(mac({ status: 'online' }), now), null);
  assert.deepEqual(awayNotice(mac({ status: 'unreachable', lastSeenAt: 1_000_000 }), now), { text: '응답 없음 · 마지막 응답 5분 전', kind: 'unreachable' });
  assert.equal(awayNotice(mac({ status: 'unreachable', lastSeenAt: 1_000_000 }), now).text, deviceNotice(mac({ status: 'unreachable', lastSeenAt: 1_000_000 }), now).text);
  const denied = awayNotice(mac({ status: 'auth_failed', statusReason: 'key_rejected' }), now);
  assert.match(denied.text, /^접속 거부 · /);
  assert.equal(awayNotice(mac({ status: 'connecting' }), now).text, '연결 중');
  assert.equal(awayNotice(mac({ status: 'connecting' }), now).kind, 'connecting');
  assert.equal(denied.kind, 'auth_failed');
});
