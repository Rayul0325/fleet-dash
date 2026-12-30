import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeMoment, columnFor, cpuText, effectiveSort, gpuText, hasGpu, normalizeSnapshot, orderedRows, ramText, reduceMoment,
  releasePin, snapshotPresentation, sortChoices, SNAPSHOT_WINDOW_MS,
} from './procs-model.js';

const GB = 1024 ** 3;
const row = (name, cpu, ram, gpu = null) => ({ name, pid: 1, cpu, ram, gpu });
// every list is given in a deliberately wrong order, to prove the model sorts by the chosen key
const snap = (over = {}) => ({
  ts: 1_000_000,
  cpu: [row('b', 10, 3 * GB, 5), row('a', 80, 1 * GB, 1), row('c', 30, 2 * GB, 90)],
  ram: [row('a', 80, 1 * GB, 1), row('c', 30, 2 * GB, 90), row('b', 10, 3 * GB, 5)],
  gpu: [row('b', 10, 3 * GB, 5), row('c', 30, 2 * GB, 90), row('a', 80, 1 * GB, 1)],
  ...over,
});
const names = (rows) => rows.map((r) => r.name);

const dev = (over = {}) => ({
  id: 'm01', displayName: 'm01', color: '#2f6fed', kind: 'mac', status: 'online', statusReason: null,
  series: ['cpu/total/usage'], lastSeenAt: 1000, spec: null, ...over,
});

// ---------------------------------------------------------------- the three orders

test('CPU order, memory order and GPU order each sort by their own value, biggest first', () => {
  const s = normalizeSnapshot(snap());
  assert.deepEqual(names(orderedRows(s, 'cpu')), ['a', 'c', 'b']);
  assert.deepEqual(names(orderedRows(s, 'ram')), ['b', 'c', 'a']);
  assert.deepEqual(names(orderedRows(s, 'gpu')), ['c', 'b', 'a']);
});

test('a missing value sorts last and is never treated as zero; equal values keep their order', () => {
  const s = normalizeSnapshot(snap({ cpu: [row('x', null, 1), row('y', 0, 1), row('z', 5, 1), row('w', 5, 1)] }));
  assert.deepEqual(names(orderedRows(s, 'cpu')), ['z', 'w', 'y', 'x']);
  assert.equal(cpuText(null), '—');
  assert.equal(cpuText(0), '0.0%', 'a real zero is drawn as zero');
  assert.equal(gpuText(null), '—');
  assert.equal(ramText(null), '—');
  assert.equal(ramText(1.5 * GB), '1.50 GB');
});

test('at most the top five rows are drawn', () => {
  const many = Array.from({ length: 9 }, (_, i) => row(`p${i}`, i, 1));
  assert.equal(orderedRows(normalizeSnapshot(snap({ cpu: many })), 'cpu').length, 5);
  assert.equal(orderedRows(normalizeSnapshot(snap({ cpu: many })), 'cpu', 3).length, 3);
});

test('GPU order exists only where the device provides it', () => {
  const none = normalizeSnapshot(snap({ gpu: null }));
  assert.equal(hasGpu(none), false);
  assert.equal(orderedRows(none, 'gpu'), null, 'no list pretending to be data');
  assert.deepEqual(sortChoices([none]), ['cpu', 'ram']);
  assert.deepEqual(sortChoices([]), ['cpu', 'ram']);
  assert.deepEqual(sortChoices([none, normalizeSnapshot(snap())]), ['cpu', 'ram', 'gpu']);
  assert.equal(hasGpu(normalizeSnapshot(snap({ gpu: [] }))), true, 'provided but nothing uses the GPU: an honest empty list');
  assert.deepEqual(orderedRows(normalizeSnapshot(snap({ gpu: [] })), 'gpu'), []);
  assert.equal(effectiveSort('gpu', ['cpu', 'ram']), 'cpu', 'falls back to CPU order when GPU order is not offered');
  assert.equal(effectiveSort('ram', ['cpu', 'ram']), 'ram');
  assert.equal(effectiveSort('gpu', ['cpu', 'ram', 'gpu']), 'gpu');
});

test('a snapshot is checked: wrong shapes are dropped, names are kept as they are, missing names are marked', () => {
  assert.equal(normalizeSnapshot(null), null);
  assert.equal(normalizeSnapshot({ cpu: [] }), null, 'no time at all');
  assert.equal(normalizeSnapshot({ cpu: [] }, 5).ts, 5, 'a fallback time can stand in');
  const markup = '<img src=x onerror=window.__pwned=9>';
  const s = normalizeSnapshot({ ts: 1, cpu: [{ name: markup, cpu: 1, ram: 2, gpu: null }, null, { cpu: 2 }, { name: '', cpu: 3 }], ram: 'x', gpu: null });
  assert.equal(s.cpu[0].name, markup);
  assert.equal(s.cpu.length, 3);
  assert.equal(s.cpu[1].name, '(이름 없음)');
  assert.deepEqual(s.ram, []);
  assert.equal(s.gpu, null);
  assert.equal(normalizeSnapshot({ ts: 1, cpu: [{ name: 'x', cpu: 'NaN', ram: NaN }] }).cpu[0].cpu, null);
});

// ---------------------------------------------------------------- the nearest snapshot

test('nearest snapshot: found when within the window, none when too far (an old list is never shown for that moment)', () => {
  const s = snap({ ts: 10_000_000 });
  const found = snapshotPresentation({ at: 10_030_000, snapshot: s });
  assert.equal(found.kind, 'found');
  assert.equal(found.offsetMs, -30_000);
  assert.equal(snapshotPresentation({ at: 10_000_000 + SNAPSHOT_WINDOW_MS, snapshot: s }).kind, 'found', 'exactly on the edge');
  assert.equal(snapshotPresentation({ at: 10_000_000 + SNAPSHOT_WINDOW_MS + 1, snapshot: s }).kind, 'none');
  assert.equal(snapshotPresentation({ at: 10_000_000 - SNAPSHOT_WINDOW_MS - 1, snapshot: s }).kind, 'none');
  assert.equal(snapshotPresentation({ at: 1, snapshot: null }).kind, 'none', 'the hub answered null');
  assert.equal(snapshotPresentation({ at: 1, snapshot: undefined }).kind, 'none');
  assert.equal(snapshotPresentation({ at: NaN, snapshot: s }).kind, 'none');
});

// ---------------------------------------------------------------- the chosen moment

test('a hover follows the pointer, a tap pins the moment, hovering elsewhere does not move a pinned one', () => {
  let m = null;
  m = reduceMoment(m, { ts: 100, range: '1h', kind: 'hover' });
  assert.deepEqual(m, { ts: 100, range: '1h', pinned: false });
  m = reduceMoment(m, { ts: 200, range: '1h', kind: 'hover' });
  assert.equal(m.ts, 200);
  m = reduceMoment(m, { ts: 300, range: '1h', kind: 'tap' });
  assert.deepEqual(m, { ts: 300, range: '1h', pinned: true });
  assert.equal(reduceMoment(m, { ts: 400, range: '1h', kind: 'hover' }), m, 'pinned: the hover is ignored');
  assert.equal(reduceMoment(m, { ts: 500, range: '1h', kind: 'tap' }).ts, 500, 'another tap moves the pin');
  assert.equal(reduceMoment(m, { ts: 400, range: '24h', kind: 'hover' }).ts, 400, 'another range: the pin does not apply');
  const free = releasePin(m);
  assert.equal(free.pinned, false);
  assert.equal(releasePin(null), null);
  assert.equal(reduceMoment(free, { ts: 600, range: '1h', kind: 'hover' }).ts, 600);
});

test('a repeated identical event gives the same state back; live events and bad times are ignored', () => {
  const m = { ts: 100, range: '1h', pinned: false };
  assert.equal(reduceMoment(m, { ts: 100, range: '1h', kind: 'hover' }), m);
  assert.equal(reduceMoment(m, { ts: 100, range: 'live', kind: 'tap' }), m);
  assert.equal(reduceMoment(m, { ts: NaN, range: '1h', kind: 'tap' }), m);
  assert.equal(reduceMoment(null, { ts: 5, range: 'live', kind: 'hover' }), null);
});

test('a moment belongs to the range it was chosen in', () => {
  const m = { ts: 1, range: '1h', pinned: true };
  assert.equal(activeMoment(m, '1h'), m);
  assert.equal(activeMoment(m, '24h'), null);
  assert.equal(activeMoment(m, 'live'), null);
  assert.equal(activeMoment(null, '1h'), null);
});

// ---------------------------------------------------------------- the column of a device

const NOW = 5_000_000;
const liveSnap = normalizeSnapshot(snap({ ts: NOW - 4_000 }));

test('live: the current list with its time', () => {
  const c = columnFor({ device: dev(), range: 'live', now: NOW, live: liveSnap, moment: null, fetch: undefined });
  assert.equal(c.kind, 'rows');
  assert.match(c.caption, /기준 시각 .*방금/);
  const old = columnFor({ device: dev(), range: 'live', now: NOW, live: { ...liveSnap, ts: NOW - 90_000 }, moment: null, fetch: undefined });
  assert.match(old.caption, /1분 30초 전|1분 전/);
});

test('live: nothing yet is said in words, not drawn as an empty list', () => {
  const c = columnFor({ device: dev(), range: 'live', now: NOW, live: undefined, moment: null, fetch: undefined });
  assert.equal(c.kind, 'message');
  assert.match(c.text, /기다리는 중/);
  const connecting = columnFor({ device: dev({ status: 'connecting' }), range: 'live', now: NOW, live: undefined, moment: null, fetch: undefined });
  assert.match(connecting.text, /연결 중/);
});

test('live: a device that does not answer, was never connected, was refused or is unsupported shows that state, not a list', () => {
  const unreachable = columnFor({ device: dev({ status: 'unreachable', lastSeenAt: NOW - 180_000 }), range: 'live', now: NOW, live: liveSnap, moment: null, fetch: undefined });
  assert.equal(unreachable.kind, 'message', 'even with an old list at hand');
  assert.match(unreachable.text, /응답 없음 · 마지막 응답 3분 전/);
  const never = columnFor({ device: dev({ series: null, status: 'unreachable' }), range: 'live', now: NOW, live: undefined, moment: null, fetch: undefined });
  assert.match(never.text, /아직 연결된 적 없음/);
  const connectingNever = columnFor({ device: dev({ series: null, status: 'connecting' }), range: 'live', now: NOW, live: undefined, moment: null, fetch: undefined });
  assert.equal(connectingNever.text, '아직 연결된 적 없음');
  const refused = columnFor({ device: dev({ status: 'auth_failed', statusReason: 'key_rejected' }), range: 'live', now: NOW, live: undefined, moment: null, fetch: undefined });
  assert.match(refused.text, /접속 거부/);
  assert.equal(refused.tone, 'bad');
  const unsupported = columnFor({ device: dev({ status: 'unsupported', series: null }), range: 'live', now: NOW, live: undefined, moment: null, fetch: undefined });
  assert.equal(unsupported.text, '지원하지 않는 종류');
});

test('a past range before any moment is chosen explains how to choose one', () => {
  const c = columnFor({ device: dev(), range: '1h', now: NOW, live: liveSnap, moment: null, fetch: undefined });
  assert.equal(c.kind, 'hint');
});

test('a past range: loading, then the snapshot with its exact time, then "none near" in words', () => {
  const moment = { ts: NOW - 600_000, range: '1h', pinned: true };
  const loading = columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: undefined });
  assert.equal(loading.kind, 'loading');
  assert.equal(columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'loading', at: moment.ts } }).kind, 'loading');
  assert.equal(columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'done', at: moment.ts - 1, snapshot: snap() } }).kind, 'loading', 'an answer for another moment is not used');

  const found = columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'done', at: moment.ts, snapshot: normalizeSnapshot(snap({ ts: moment.ts - 20_000 })) } });
  assert.equal(found.kind, 'rows');
  assert.match(found.caption, /기록 시각/);
  assert.match(found.note, /20초 차이/);
  const exact = columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'done', at: moment.ts, snapshot: normalizeSnapshot(snap({ ts: moment.ts })) } });
  assert.equal(exact.note, null);

  const none = columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'done', at: moment.ts, snapshot: null } });
  assert.equal(none.kind, 'message');
  assert.match(none.text, /2분 안에 남은 기록이 없습니다/);
  const tooOld = columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'done', at: moment.ts, snapshot: normalizeSnapshot(snap({ ts: moment.ts - 10 * 60_000 })) } });
  assert.equal(tooOld.kind, 'message', 'even if the hub handed one over: too far is none');
  const failed = columnFor({ device: dev(), range: '1h', now: NOW, live: undefined, moment, fetch: { status: 'error', at: moment.ts, code: 'network' } });
  assert.equal(failed.kind, 'message');
  assert.equal(failed.tone, 'bad');
});

test('a past range: a device that is away still has its old records; one never connected does not', () => {
  const moment = { ts: NOW - 600_000, range: '24h', pinned: false };
  const fetch = { status: 'done', at: moment.ts, snapshot: normalizeSnapshot(snap({ ts: moment.ts })) };
  assert.equal(columnFor({ device: dev({ status: 'unreachable' }), range: '24h', now: NOW, live: undefined, moment, fetch }).kind, 'rows');
  const never = columnFor({ device: dev({ series: null, status: 'unreachable' }), range: '24h', now: NOW, live: undefined, moment, fetch });
  assert.equal(never.kind, 'message');
  assert.match(never.text, /아직 연결된 적 없음/);
});
