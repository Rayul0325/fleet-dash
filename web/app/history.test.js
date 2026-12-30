import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HubClock, LiveBuffers, HistoryCache, REFRESH_MS, hiddenLongEnoughToMissSamples } from './history.js';

const flush = () => new Promise((r) => setImmediate(r));

test('HubClock follows the hub time, not the browser time', () => {
  let local = 1000;
  const c = new HubClock(() => local);
  c.sync(5000);
  assert.equal(c.now(), 5000);
  local = 1500;
  assert.equal(c.now(), 5500);
  c.sync(null);
  assert.equal(c.now(), 5500);
});

test('LiveBuffers: seeded once from history, then follows samples; failed reads leave gaps', async () => {
  const calls = [];
  const api = { history: async (q) => { calls.push(q); return { step: 2000, series: { 'cpu/total/usage': [[0, 1, 1, 1], [2000, 2, 2, 2]] } }; } };
  const lb = new LiveBuffers({ api, windowMs: 10_000 });
  const changes = [];
  lb.subscribe((d) => changes.push(d));
  const w = lb.watch('a', ['cpu/total/usage']);
  await w.ready;
  assert.deepEqual(calls, [{ device: 'a', names: ['cpu/total/usage'], range: 'live' }]);
  assert.deepEqual(lb.points('a', 'cpu/total/usage').map((p) => p[1]), [1, 2]);
  lb.apply({ deviceId: 'a', ts: 4000, v: { 'cpu/total/usage': 3, 'gpu/0/usage': 9 } });
  assert.deepEqual(lb.points('a', 'cpu/total/usage').map((p) => p[0]), [0, 2000, 4000]);
  assert.deepEqual(lb.points('a', 'gpu/0/usage'), [], 'unwatched names are not kept');
  // a round that failed this name: no point, so a gap follows
  lb.apply({ deviceId: 'a', ts: 6000, v: {} });
  lb.apply({ deviceId: 'a', ts: 20_000, v: { 'cpu/total/usage': 0 } });
  const pts = lb.points('a', 'cpu/total/usage');
  assert.equal(pts.at(-1)[1], 0, 'a real zero is kept');
  assert.ok(pts.every((p) => p[0] >= 10_000), 'older than the window is dropped');
  assert.ok(changes.includes('a'));
  // watching the same series again does not seed again
  const w2 = lb.watch('a', ['cpu/total/usage']);
  await w2.ready;
  assert.equal(calls.length, 1);
});

test('LiveBuffers: samples that arrive while seeding are not lost or duplicated', async () => {
  let release;
  const api = { history: () => new Promise((r) => { release = () => r({ step: 2000, series: { x: [[0, 1, 1, 1], [2000, 2, 2, 2], [4000, 3, 3, 3]] } }); }) };
  const lb = new LiveBuffers({ api, windowMs: 600_000 });
  const w = lb.watch('a', ['cpu/total/usage'].map(() => 'x'));
  lb.apply({ deviceId: 'a', ts: 4000, v: { x: 30 } });
  lb.apply({ deviceId: 'a', ts: 6000, v: { x: 4 } });
  release();
  await w.ready;
  assert.deepEqual(lb.points('a', 'x').map((p) => [p[0], p[1]]), [[0, 1], [2000, 2], [4000, 3], [6000, 4]]);
});

test('LiveBuffers: a failed seed leaves the stream-fed window usable and retries later', async () => {
  let n = 0;
  const api = { history: async () => { n++; throw new Error('down'); } };
  const lb = new LiveBuffers({ api });
  const w = lb.watch('a', ['x']);
  await w.ready;
  lb.apply({ deviceId: 'a', ts: 1, v: { x: 1 } });
  assert.equal(lb.points('a', 'x').length, 1);
  await lb.watch('a', ['x']).ready;
  assert.equal(n, 2);
});

test('LiveBuffers: release drops a series when nothing watches it any more', async () => {
  const lb = new LiveBuffers({ api: { history: async () => ({ step: 2000, series: {} }) } });
  const w1 = lb.watch('a', ['x']);
  const w2 = lb.watch('a', ['x']);
  await w1.ready;
  w1.release();
  w1.release();
  lb.apply({ deviceId: 'a', ts: 1, v: { x: 1 } });
  assert.equal(lb.points('a', 'x').length, 1);
  w2.release();
  lb.apply({ deviceId: 'a', ts: 2, v: { x: 1 } });
  assert.equal(lb.points('a', 'x').length, 0);
});

test('HistoryCache: identical questions share one request, force refetches, a failure is not cached', async () => {
  let t = 0;
  let calls = 0;
  let fail = false;
  const api = { history: async () => { calls++; if (fail) throw new Error('x'); return { step: 60_000, series: {} }; } };
  const hc = new HistoryCache({ api, now: () => t });
  await Promise.all([hc.get('a', ['n1', 'n2'], '24h'), hc.get('a', ['n2', 'n1'], '24h')]);
  assert.equal(calls, 1);
  t = REFRESH_MS['24h'] * 0.5;
  await hc.get('a', ['n1', 'n2'], '24h');
  assert.equal(calls, 1, 'still fresh');
  await hc.get('a', ['n1', 'n2'], '24h', { force: true });
  assert.equal(calls, 2);
  t = REFRESH_MS['24h'] * 2;
  await hc.get('a', ['n1', 'n2'], '24h');
  assert.equal(calls, 3, 'expired');
  fail = true;
  await assert.rejects(() => hc.get('b', ['n1'], '1h'));
  await flush();
  fail = false;
  await hc.get('b', ['n1'], '1h');
  assert.equal(calls, 5);
});

// ---- live re-seed after a reconnect or a long time hidden

const pt = (ts, v) => [ts, v, v, v];

test('LiveBuffers.reseed: the hub still has the points the browser missed; they are merged, nothing doubled or invented', async () => {
  const calls = [];
  let hubSeries = [pt(0, 1), pt(2000, 2), pt(4000, 3)];
  const api = { history: async (q) => { calls.push(q); return { step: 2000, series: { x: hubSeries } }; } };
  const lb = new LiveBuffers({ api, windowMs: 600_000 });
  const w = lb.watch('a', ['x']);
  await w.ready;
  lb.apply({ deviceId: 'a', ts: 6000, v: { x: 4 } });
  // the browser was away: the stream delivered nothing for 8 s; the hub recorded 8000..14000 (and has 6000 as well)
  hubSeries = [pt(0, 1), pt(2000, 2), pt(4000, 3), pt(6000, 4), pt(8000, 5), pt(10_000, 6), pt(12_000, 7), pt(14_000, 8)];
  lb.apply({ deviceId: 'a', ts: 16_000, v: { x: 9 } });
  const before = lb.points('a', 'x').map((p) => p[0]);
  assert.deepEqual(before, [0, 2000, 4000, 6000, 16_000], 'a hole is there before the re-seed');
  const changes = [];
  lb.subscribe((d) => changes.push(d));
  await lb.reseed();
  assert.deepEqual(lb.points('a', 'x').map((p) => [p[0], p[1]]), [[0, 1], [2000, 2], [4000, 3], [6000, 4], [8000, 5], [10_000, 6], [12_000, 7], [14_000, 8], [16_000, 9]]);
  assert.deepEqual(changes, ['a'], 'the charts are told once');
  assert.equal(calls.length, 2, 'one seed and one re-seed');
  assert.deepEqual(calls[1], { device: 'a', names: ['x'], range: 'live' });
});

test('LiveBuffers.reseed: a real gap stays a gap (the hub has no points there either)', async () => {
  let hubSeries = [pt(0, 1), pt(2000, 2)];
  const api = { history: async () => ({ step: 2000, series: { x: hubSeries } }) };
  const lb = new LiveBuffers({ api, windowMs: 600_000 });
  await lb.watch('a', ['x']).ready;
  lb.apply({ deviceId: 'a', ts: 20_000, v: { x: 5 } });
  hubSeries = [pt(0, 1), pt(2000, 2), pt(20_000, 5)];
  await lb.reseed();
  assert.deepEqual(lb.points('a', 'x').map((p) => p[0]), [0, 2000, 20_000], 'no point was drawn between 2000 and 20000');
});

test('LiveBuffers.reseed: only watched series, one request per device, and the window keeps its length', async () => {
  const calls = [];
  const api = { history: async (q) => { calls.push(q); return { step: 2000, series: Object.fromEntries(q.names.map((n) => [n, [pt(0, 1), pt(100_000, 2)]])) }; } };
  const lb = new LiveBuffers({ api, windowMs: 10_000 });
  await lb.watch('a', ['x', 'y']).ready;
  const wz = lb.watch('b', ['z']);
  await wz.ready;
  wz.release();
  calls.length = 0;
  await lb.reseed();
  assert.deepEqual(calls.map((c) => [c.device, c.names]), [['a', ['x', 'y']]], 'device b is not watched any more');
  assert.deepEqual(lb.points('a', 'x').map((p) => p[0]), [100_000], 'points older than the window are cut');
});

test('LiveBuffers.reseed: a failing request keeps the window and stays quiet; the next re-seed works', async () => {
  let fail = false;
  const api = { history: async () => { if (fail) throw new Error('down'); return { step: 2000, series: { x: [pt(0, 1)] } }; } };
  const lb = new LiveBuffers({ api, windowMs: 600_000 });
  await lb.watch('a', ['x']).ready;
  lb.apply({ deviceId: 'a', ts: 2000, v: { x: 2 } });
  fail = true;
  await lb.reseed();
  assert.deepEqual(lb.points('a', 'x').map((p) => p[0]), [0, 2000]);
  fail = false;
  await lb.reseed();
  assert.deepEqual(lb.points('a', 'x').map((p) => p[0]), [0, 2000]);
});

test('hiddenLongEnoughToMissSamples: a page hidden for at least one live step can have missed a sample', () => {
  assert.equal(hiddenLongEnoughToMissSamples(1999, 2000), false);
  assert.equal(hiddenLongEnoughToMissSamples(2000, 2000), true);
  assert.equal(hiddenLongEnoughToMissSamples(180_000, 2000), true);
  assert.equal(hiddenLongEnoughToMissSamples(NaN, 2000), false, 'unknown duration: do not fetch on a guess');
});
