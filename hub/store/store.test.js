import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { openStore } from './index.js';
import { setup, BASE, DAY, rng } from './testutil.js';

const CPU = 'cpu/total/usage';
const q = (store, over = {}) => store.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 80_000, ...over });

// ------------------------------------------------------------------ open, reopen, input checks

test('data survives close and reopen (10 s buckets, exact avg/min/max)', (t) => {
  const env = setup(t);
  for (let i = 0; i < 40; i++) env.feed('m01', BASE + i * 2000, { [CPU]: i });
  env.store.close();
  const again = env.another();
  const r = q(again);
  assert.equal(r.step, 10_000);
  const pts = r.series[CPU];
  assert.equal(pts.length, 8);
  // bucket k holds samples 5k..5k+4 -> avg 5k+2, min 5k, max 5k+4 (computed by hand)
  for (let k = 0; k < 8; k++) assert.deepEqual(pts[k], [BASE + k * 10_000, 5 * k + 2, 5 * k, 5 * k + 4]);
});

test('invalid input: bad device id, bad timestamp, bad values object', (t) => {
  const env = setup(t);
  assert.throws(() => env.store.ingest('a b;rm', BASE, { [CPU]: 1 }), TypeError);
  assert.throws(() => env.store.ingest('m01', Number.NaN, { [CPU]: 1 }), TypeError);
  assert.throws(() => env.store.ingest('m01', BASE, null), TypeError);
  assert.throws(() => env.store.history({ deviceId: 'm01', series: CPU, from: 0, to: 1 }), TypeError);
  assert.throws(() => env.store.history({ deviceId: 'm01', series: [CPU], from: 5, to: 1 }), RangeError);
});

test('a closed store refuses further use', (t) => {
  const env = setup(t);
  env.store.close();
  assert.throws(() => env.store.ingest('m01', BASE, { [CPU]: 1 }), /closed/);
  env.store.close(); // closing twice is harmless
});

test('a store file made with other bucket sizes is refused instead of misread', (t) => {
  const env = setup(t);
  env.feed('m01', BASE, { [CPU]: 1 });
  env.store.close();
  assert.throws(() => openStore(env.file, { now: () => BASE, midBucketMs: 5_000 }), /bucket/i);
});

// ------------------------------------------------------------------ missing values are never zeros

test('failed names: excluded from buckets and ring, even if also listed in values', (t) => {
  const env = setup(t);
  const T = 'temp/cpu/celsius';
  env.feed('m01', BASE + 0, { [T]: 10, [CPU]: 5 });
  env.feed('m01', BASE + 2000, { [T]: 20, [CPU]: 5 });
  env.feed('m01', BASE + 4000, { [CPU]: 5 }, [T]); // read failed
  env.feed('m01', BASE + 6000, { [T]: 999, [CPU]: 5 }, [T]); // listed as failed -> value must not be stored
  env.feed('m01', BASE + 8000, { [T]: 60, [CPU]: 5 });
  // live view (ring): no point at 4 s and 6 s
  const live = env.store.history({ deviceId: 'm01', series: [T], from: BASE, to: BASE + 9000 });
  assert.equal(live.step, 2000);
  assert.deepEqual(live.series[T].map((p) => p[0]), [BASE, BASE + 2000, BASE + 8000]);
  // bucket (after rollover): count 3 -> avg (10+20+60)/3 = 30, min 10, max 60 (999 never counted)
  env.feed('m01', BASE + 10_000, { [CPU]: 5 });
  env.store.flush();
  const other = env.another();
  const b = other.history({ deviceId: 'm01', series: [T, CPU], from: BASE, to: BASE + 10_000 });
  assert.equal(b.step, 10_000);
  assert.deepEqual(b.series[T], [[BASE, 30, 10, 60]]);
  assert.equal(b.series[CPU][0][1], 5);
});

test('null, NaN, strings and invalid names are rejected and stored as nothing (never as zero)', (t) => {
  const env = setup(t);
  const res = env.feed('m01', BASE, {
    [CPU]: 50,
    'ram/main/used': null,
    'ram/main/total': Number.NaN,
    'gpu/0/usage': '12',
    'gpu/0/temp': Number.POSITIVE_INFINITY,
    'bogus name': 5,
    __proto__x: 1,
  });
  assert.equal(res.stored, 1);
  assert.deepEqual(res.rejected.sort(), ['__proto__x', 'bogus name', 'gpu/0/temp', 'gpu/0/usage', 'ram/main/total', 'ram/main/used'].sort());
  const r = env.store.history({
    deviceId: 'm01',
    series: [CPU, 'ram/main/used', 'ram/main/total', 'gpu/0/usage', 'gpu/0/temp'],
    from: BASE,
    to: BASE + 1000,
  });
  assert.equal(r.series[CPU].length, 1);
  for (const n of ['ram/main/used', 'ram/main/total', 'gpu/0/usage', 'gpu/0/temp']) assert.deepEqual(r.series[n], [], n);
});

test('gaps come back as missing points, not zeros', (t) => {
  const env = setup(t);
  // minutes 0-2 and 6-8 have data every 2 s, minutes 3-5 are a gap (device not answering)
  for (let s = 0; s < 540; s += 2) {
    if (s >= 180 && s < 360) continue;
    env.feed('m01', BASE + s * 1000, { [CPU]: 5 + (s % 7) });
  }
  env.store.flush();
  const other = env.another(); // buckets only: no live memory
  const r = other.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 540_000 });
  assert.equal(r.step, 10_000);
  const pts = r.series[CPU];
  assert.equal(pts.length, 36); // 18 buckets before + 18 after
  assert.ok(pts.every((p) => p[0] < BASE + 180_000 || p[0] >= BASE + 360_000), 'no point inside the gap');
  assert.ok(pts.every((p) => p[2] >= 5), 'no zero was invented');
  // two neighbouring points around the gap are further than 1.5 steps apart: the screen breaks the line
  const before = pts.filter((p) => p[0] < BASE + 180_000).at(-1)[0];
  const after = pts.find((p) => p[0] >= BASE + 360_000)[0];
  assert.ok(after - before > 1.5 * r.step);
  // 1-minute buckets (long source): also no point for gap minutes
  env.clock.t = BASE + 5 * DAY; // makes `from` older than the 48 h mid horizon -> long source
  const lg = env.store.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 540_000 });
  assert.equal(lg.step, 60_000);
  assert.deepEqual(lg.series[CPU].map((p) => (p[0] - BASE) / 60_000), [0, 1, 2, 6, 7, 8]);
});

test('a name the device never sent, or an unknown device, gives an empty list', (t) => {
  const env = setup(t);
  env.feed('m01', BASE, { [CPU]: 1 });
  const r = env.store.history({ deviceId: 'm01', series: ['fan/0/rpm', 'not a name'], from: BASE, to: BASE + 1000 });
  assert.deepEqual(r.series, { 'fan/0/rpm': [], 'not a name': [] });
  const u = env.store.history({ deviceId: 'nope', series: [CPU], from: BASE, to: BASE + 1000 });
  assert.deepEqual(u.series, { [CPU]: [] });
});

// ------------------------------------------------------------------ bucket maths

test('a single 2-second spike survives as the max of its 1-minute bucket, also after coarser grouping', (t) => {
  const env = setup(t, { midRetentionMs: 300_000 });
  for (let s = 0; s <= 180; s += 2) env.feed('m01', BASE + s * 1000, { [CPU]: s === 70 ? 100 : 10 });
  env.store.flush();
  env.clock.t = BASE + 3_600_000; // `from` is now older than the (shortened) mid retention -> 1 minute buckets
  const fine = env.store.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 3_600_000 });
  assert.equal(fine.step, 60_000);
  // minute 1 holds 30 samples: 29 x 10 and one 100 -> avg 13, min 10, max 100
  assert.deepEqual(fine.series[CPU][1], [BASE + 60_000, 13, 10, 100]);
  assert.equal(fine.series[CPU][0][3], 10);
  // three days window -> 5-minute groups (BASE is a multiple of 5 min); the spike is still the group's max
  const coarse = env.store.history({ deviceId: 'm01', series: [CPU], from: BASE - 3 * DAY, to: BASE + 3_600_000 });
  assert.equal(coarse.step, 300_000);
  const spiked = coarse.series[CPU].find((p) => p[3] === 100);
  assert.ok(spiked, 'spike lost after regrouping');
  assert.equal(spiked[2], 10);
  // the group holds minutes 0..3 = 91 samples (one is 100): sum 1000 -> avg 1000/91 = 10.989...;
  // an average of the four minute averages (10, 13, 10, 10 with only one sample in minute 3) would give 10.75
  assert.equal(spiked[0], BASE);
  assert.ok(Math.abs(spiked[1] - 1000 / 91) < 1e-9, `avg ${spiked[1]}`);
});

test('regrouping weights the average by sample count (min of mins, max of maxes)', (t) => {
  const env = setup(t, { historyPointsMin: 1, historyPointsMax: 2 });
  // bucket A (10 s) has one sample (10); bucket B has three samples (20,20,20)
  env.feed('m01', BASE, { [CPU]: 10 });
  env.feed('m01', BASE + 10_000, { [CPU]: 20 });
  env.feed('m01', BASE + 12_000, { [CPU]: 20 });
  env.feed('m01', BASE + 14_000, { [CPU]: 20 });
  env.store.flush();
  const other = env.another({ historyPointsMin: 1, historyPointsMax: 2 });
  const r = other.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 20_000, points: 1 });
  assert.equal(r.step, 20_000);
  assert.deepEqual(r.series[CPU], [[BASE, 17.5, 10, 20]]);
});

test('regrouping takes the lowest min and the highest max even when they sit in a later bucket', (t) => {
  const env = setup(t, { historyPointsMin: 1, historyPointsMax: 2 });
  env.feed('m01', BASE, { [CPU]: 30 }); // bucket A: min = max = 30
  env.feed('m01', BASE + 10_000, { [CPU]: 5 }); // bucket B holds both extremes
  env.feed('m01', BASE + 12_000, { [CPU]: 50 });
  env.store.flush();
  const other = env.another({ historyPointsMin: 1, historyPointsMax: 2 });
  const r = other.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 20_000, points: 1 });
  assert.equal(r.step, 20_000);
  assert.deepEqual(r.series[CPU], [[BASE, (30 + 5 + 50) / 3, 5, 50]]);
});

test('a late sample older than the live window does not linger in memory', (t) => {
  const env = setup(t, { liveWindowMs: 20_000 });
  env.feed('m01', BASE + 100_000, { [CPU]: 1 });
  env.store.ingest('m01', BASE, { [CPU]: 2 }); // late: far before the live window
  assert.equal(env.store.stats().liveSamples, 1);
  env.store.ingest('m01', BASE + 95_000, { [CPU]: 3 }); // late but inside the window: kept, in order
  const r = env.store.history({ deviceId: 'm01', series: [CPU], from: BASE + 90_000, to: BASE + 100_000 });
  assert.deepEqual(r.series[CPU].map((p) => p[1]), [3, 1]);
});

test('continuing a bucket after a reopen or a flush merges instead of overwriting', (t) => {
  const env = setup(t);
  [10, 20, 30].forEach((v, i) => env.feed('m01', BASE + i * 2000, { [CPU]: v }));
  env.store.flush();
  env.feed('m01', BASE + 6000, { [CPU]: 40 }); // same bucket, after a partial flush
  env.store.close();
  const again = env.another();
  again.ingest('m01', BASE + 8000, { [CPU]: 50 }); // same bucket, new handle
  again.flush();
  again.close();
  // five samples 10,20,30,40,50 -> avg 30, min 10, max 50 (an overwrite would give avg 50 / min 50)
  const check = env.another().history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 9000 });
  assert.deepEqual(check.series[CPU], [[BASE, 30, 10, 50]]);
});

test('a late sample for an already closed bucket is merged into it, not dropped', (t) => {
  const env = setup(t);
  env.feed('m01', BASE, { [CPU]: 10 });
  env.feed('m01', BASE + 12_000, { [CPU]: 99 }); // rollover closes bucket 0
  env.store.ingest('m01', BASE + 4_000, { [CPU]: 30 }); // late, belongs to bucket 0
  env.store.flush();
  const r = env.another().history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 20_000 });
  assert.deepEqual(r.series[CPU][0], [BASE, 20, 10, 30]);
  assert.deepEqual(r.series[CPU][1], [BASE + 10_000, 99, 99, 99]);
});

test('hub-computed names are stored like any other value', (t) => {
  const env = setup(t);
  env.feed('m01', BASE, { 'ram/main/used': 50, 'ram/main/total': 100, 'ram/main/usedPct': 50 });
  const r = env.store.history({ deviceId: 'm01', series: ['ram/main/usedPct'], from: BASE, to: BASE + 1 });
  assert.deepEqual(r.series['ram/main/usedPct'], [[BASE, 50, 50, 50]]);
});

// ------------------------------------------------------------------ live memory

test('the last 10 minutes come from memory at the original 2 s resolution', (t) => {
  const env = setup(t);
  for (let i = 0; i < 150; i++) env.feed('m01', BASE + i * 2000, { [CPU]: i });
  const end = BASE + 149 * 2000;
  const live = env.store.history({ deviceId: 'm01', series: [CPU], from: end - 600_000, to: end });
  assert.equal(live.step, 2000);
  assert.equal(live.series[CPU].length, 150);
  assert.deepEqual(live.series[CPU][3], [BASE + 6000, 3, 3, 3]);
  // the file alone only has 10 s buckets for the same window: the 2 s values are memory only
  const fromFile = env.another().history({ deviceId: 'm01', series: [CPU], from: end - 600_000, to: end });
  assert.equal(fromFile.step, 10_000);
});

test('the live memory keeps only liveWindowMs of samples', (t) => {
  const env = setup(t, { liveWindowMs: 20_000 });
  for (let i = 0; i < 50; i++) env.feed('m01', BASE + i * 2000, { [CPU]: i });
  assert.equal(env.store.stats().liveSamples, 11); // newest and everything within 20 s before it
});

// ------------------------------------------------------------------ crash safety

test('abrupt stop: a second handle on the same file reads consistent data, losing only the open bucket', (t) => {
  const env = setup(t);
  // 5 minutes of 2 s samples, never flushed, handle never closed (as if the process was killed here)
  for (let s = 0; s < 300; s += 2) env.feed('m01', BASE + s * 1000, { [CPU]: s });
  const second = env.another({ now: () => BASE + 3 * DAY }); // far clock -> 1 minute buckets
  assert.equal(second.integrityCheck(), 'ok');
  const r = second.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 300_000 });
  assert.equal(r.step, 60_000);
  // minutes 0..3 were closed by rollover; minute 4 was still open in memory -> lost
  assert.deepEqual(r.series[CPU].map((p) => (p[0] - BASE) / 60_000), [0, 1, 2, 3]);
  // and what is there is exact: minute 1 holds s = 60,62,...,118 -> avg 89, min 60, max 118
  assert.deepEqual(r.series[CPU][1], [BASE + 60_000, 89, 60, 118]);
  // an explicit flush makes the open minute durable too
  env.store.flush();
  const third = env.another({ now: () => BASE + 3 * DAY });
  assert.deepEqual(third.history({ deviceId: 'm01', series: [CPU], from: BASE, to: BASE + 300_000 }).series[CPU].map((p) => (p[0] - BASE) / 60_000), [0, 1, 2, 3, 4]);
  assert.equal(third.integrityCheck(), 'ok');
});

// ------------------------------------------------------------------ process snapshots

const snap = (name, extra = {}) => ({
  cpu: [{ name, pid: 1, cpu: 50, ram: 1000, gpu: null, ...extra }],
  ram: [{ name: 'mem', pid: 2, cpu: 1, ram: 9000, gpu: null }],
  gpu: null,
});

test('process snapshots: at most one per minute bucket, nearest one within the lookup window, else null', (t) => {
  const env = setup(t);
  assert.equal(env.store.saveProcs('m01', BASE + 5_000, snap('a')), true);
  assert.equal(env.store.saveProcs('m01', BASE + 15_000, snap('b')), false); // same minute: ignored
  assert.equal(env.store.saveProcs('m01', BASE + 65_000, snap('c')), true);
  assert.equal(env.store.saveProcs('m01', BASE + 125_000, snap('d')), true);
  // minute 0 kept the first one
  assert.equal(env.store.getProcs('m01', BASE + 6_000).cpu[0].name, 'a');
  // nearest: 90 s is 25 s from the snapshot at 65 s and 35 s from the one at 125 s
  assert.equal(env.store.getProcs('m01', BASE + 90_000).cpu[0].name, 'c');
  assert.equal(env.store.getProcs('m01', BASE + 90_000).ts, BASE + 65_000);
  assert.equal(env.store.getProcs('m01', BASE + 100_000).cpu[0].name, 'd');
  // exactly on the window edge still counts, one ms beyond does not (default window 120 s)
  assert.equal(env.store.getProcs('m01', BASE + 125_000 + 120_000).cpu[0].name, 'd');
  assert.equal(env.store.getProcs('m01', BASE + 125_000 + 120_001), null);
  assert.equal(env.store.getProcs('m01', BASE - 120_001), null);
  assert.equal(env.store.getProcs('other', BASE), null);
  // the shape handed back
  const got = env.store.getProcs('m01', BASE + 125_000);
  assert.deepEqual(Object.keys(got).sort(), ['cpu', 'gpu', 'ram', 'ts']);
  assert.equal(got.gpu, null);
});

test('process snapshots survive reopen and never keep command lines', (t) => {
  const env = setup(t);
  env.store.saveProcs('m01', BASE, snap('ssh', { cmd: 'ssh -i /home/x/.ssh/key host', args: ['-i'] }));
  env.store.close();
  const again = env.another();
  const got = again.getProcs('m01', BASE);
  assert.deepEqual(Object.keys(got.cpu[0]).sort(), ['cpu', 'gpu', 'name', 'pid', 'ram']);
  again.close();
  // look at what is really in the file: the inflated snapshot text must not contain the command line
  const db = new DatabaseSync(env.file);
  try {
    const rows = db.prepare('SELECT data FROM procs').all();
    assert.equal(rows.length, 1);
    const text = inflateSync(rows[0].data).toString('utf8');
    assert.ok(text.includes('ssh'), 'the process name is stored');
    for (const leaked of ['/home/x/.ssh/key', 'ssh -i', 'args']) assert.ok(!text.includes(leaked), `file contains ${leaked}`);
  } finally {
    db.close();
  }
});

test('the file uses a write-ahead log (a killed process cannot tear it)', (t) => {
  const env = setup(t);
  env.feed('m01', BASE, { [CPU]: 1 });
  assert.equal(env.store.stats().journalMode, 'wal');
});

test('saveProcs refuses a malformed snapshot', (t) => {
  const env = setup(t);
  assert.throws(() => env.store.saveProcs('m01', BASE, { cpu: 'x', ram: [], gpu: null }), TypeError);
  assert.throws(() => env.store.saveProcs('m01', BASE, { cpu: [{ pid: 1 }], ram: [], gpu: null }), TypeError);
});

// ------------------------------------------------------------------ warnings

test('warnings: insert, update, list since, list open', (t) => {
  const env = setup(t);
  const w1 = env.store.addWarning({ deviceId: 'm01', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'active', startedAt: BASE, peak: 86 });
  assert.deepEqual(w1, { id: w1.id, deviceId: 'm01', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'active', startedAt: BASE, endedAt: null, peak: 86 });
  const w2 = env.store.addWarning({ deviceId: 'win1', ruleId: 'disk-full', series: 'disk/C:/usedPct', state: 'active', startedAt: BASE + 1000, peak: 91 });
  assert.notEqual(w1.id, w2.id);
  const up = env.store.updateWarning(w1.id, { peak: 90, state: 'unknown' });
  assert.equal(up.peak, 90);
  assert.equal(up.state, 'unknown');
  assert.equal(up.endedAt, null);
  const done = env.store.updateWarning(w1.id, { state: 'cleared', endedAt: BASE + 5000 });
  assert.equal(done.state, 'cleared');
  assert.equal(done.endedAt, BASE + 5000);
  assert.equal(done.peak, 90, 'fields not mentioned stay as they were');
  assert.equal(env.store.updateWarning(9999, { peak: 1 }), null);
  assert.deepEqual(env.store.openWarnings().map((w) => w.id), [w2.id]);
  assert.deepEqual(env.store.openWarnings('m01'), []);
  assert.deepEqual(env.store.openWarnings('win1').map((w) => w.id), [w2.id]);
  // since: the cleared one ended at BASE+5000; the open one is always listed
  assert.deepEqual(env.store.warningsSince(BASE + 6000).map((w) => w.id), [w2.id]);
  assert.deepEqual(env.store.warningsSince(BASE).map((w) => w.id).sort(), [w1.id, w2.id].sort());
  assert.deepEqual(env.store.warningsSince(BASE + 5000).map((w) => w.id).sort(), [w1.id, w2.id].sort());
  // survives reopen with every field of spec section 8
  env.store.close();
  const again = env.another();
  assert.deepEqual(Object.keys(again.warningsSince(0)[0]).sort(), ['deviceId', 'endedAt', 'id', 'peak', 'ruleId', 'series', 'startedAt', 'state']);
});

test('warnings reject a state that is not one of the three', (t) => {
  const env = setup(t);
  assert.throws(() => env.store.addWarning({ deviceId: 'm01', ruleId: 'r', series: 's', state: 'weird', startedAt: BASE }), TypeError);
  const w = env.store.addWarning({ deviceId: 'm01', ruleId: 'r', series: 'gpu/0/temp', state: 'active', startedAt: BASE });
  assert.throws(() => env.store.updateWarning(w.id, { state: 'done' }), TypeError);
});

// ------------------------------------------------------------------ retention

test('retention with an injected clock: preview does not erase, apply erases only older history', (t) => {
  const env = setup(t, { autoMaintain: false });
  const OLD = BASE - 40 * DAY;
  // old device: samples 40 days ago, a snapshot, a cleared warning and a still-active warning
  env.clock.t = OLD;
  env.feed('old', OLD, { [CPU]: 10 });
  env.feed('old', OLD + 2000, { [CPU]: 20 });
  env.store.saveProcs('old', OLD + 30_000, snap('a'));
  const wCleared = env.store.addWarning({ deviceId: 'old', ruleId: 'r1', series: 'gpu/0/temp', state: 'cleared', startedAt: OLD + 1000, endedAt: OLD + 9000, peak: 90 });
  const wActive = env.store.addWarning({ deviceId: 'old', ruleId: 'r2', series: 'gpu/0/temp', state: 'active', startedAt: OLD + 2000 });
  // new device: today
  env.clock.t = BASE;
  env.feed('new', BASE, { [CPU]: 70 });
  env.store.saveProcs('new', BASE, snap('b'));
  env.store.addWarning({ deviceId: 'new', ruleId: 'r3', series: 'gpu/0/temp', state: 'cleared', startedAt: BASE - 1000, endedAt: BASE - 500 });
  env.store.flush();
  const histOld = () => env.store.history({ deviceId: 'old', series: [CPU], from: OLD - DAY, to: OLD + DAY });

  assert.equal(env.store.hasHistory('old'), true);
  assert.equal(env.store.hasHistory('new'), true);
  assert.equal(env.store.hasHistory('never-seen'), false);

  const preview = env.store.previewRetention(30);
  assert.deepEqual(preview, { olderThanDays: 30, deviceCount: 1, oldestTs: OLD });
  assert.equal(histOld().series[CPU].length, 1, 'preview must not erase');
  assert.equal(env.store.hasHistory('old'), true);
  // a retention long enough to keep everything would erase nothing
  assert.deepEqual(env.store.previewRetention(60), { olderThanDays: 60, deviceCount: 0, oldestTs: null });

  const done = env.store.applyRetention(30);
  assert.ok(done.buckets >= 2 && done.procs === 1 && done.warnings === 1, JSON.stringify(done));
  assert.equal(histOld().series[CPU].length, 0);
  assert.equal(env.store.getProcs('old', OLD + 30_000), null);
  assert.deepEqual(env.store.warningsSince(0).map((w) => w.id).sort(), [wActive.id, env.store.warningsSince(0).find((w) => w.ruleId === 'r3').id].sort());
  assert.equal(env.store.history({ deviceId: 'new', series: [CPU], from: BASE, to: BASE + 1000 }).series[CPU].length, 1);
  assert.notEqual(wCleared.id, wActive.id);
  // the active warning is not history yet: the old device still "has history"
  assert.equal(env.store.hasHistory('old'), true);
  env.store.updateWarning(wActive.id, { state: 'cleared', endedAt: OLD + 3000 });
  env.store.applyRetention(30);
  assert.equal(env.store.hasHistory('old'), false);
  assert.equal(env.store.hasHistory('new'), true);
});

test('retention keeps a bucket that only partly lies before the cutoff, erases one that lies entirely before', (t) => {
  const env = setup(t, { autoMaintain: false });
  const cutoffClock = BASE + 30_000; // cutoff = clock - 1 day = BASE - DAY + 30 s
  const D1 = BASE - DAY;
  for (const ts of [D1 - 60_000, D1, D1 + 60_000]) env.feed('m01', ts, { [CPU]: 1 });
  env.store.flush();
  env.clock.t = cutoffClock;
  env.store.applyRetention(1);
  env.clock.t = BASE + 5 * DAY; // look through the 1-minute buckets
  const r = env.store.history({ deviceId: 'm01', series: [CPU], from: D1 - 120_000, to: D1 + 120_000 });
  // bucket [D1-60s, D1) ended before the cutoff -> gone ; bucket [D1, D1+60s) crosses the cutoff -> kept
  assert.deepEqual(r.series[CPU].map((p) => p[0]), [D1, D1 + 60_000]);
});

test('automatic maintenance drops 10 s buckets after midRetention and old history after retentionDays', (t) => {
  const env = setup(t, { midRetentionMs: 3_600_000, retentionDays: 1, maintainIntervalMs: 60_000 });
  env.feed('m01', BASE, { [CPU]: 1 });
  env.feed('m01', BASE + 20_000, { [CPU]: 2 }); // closes the first buckets
  env.store.flush();
  assert.equal(env.store.stats().rows.mid, 2);
  const long0 = env.store.stats().rows.long;
  // two hours later: the 10 s buckets are past their 1 h retention, the 1-minute ones are not
  env.feed('m01', BASE + 2 * 3_600_000, { [CPU]: 3 });
  assert.ok(env.store.stats().rows.mid <= 1);
  assert.ok(env.store.stats().rows.long >= long0);
  // two days later everything from the first day is older than retentionDays=1
  env.feed('m01', BASE + 2 * DAY, { [CPU]: 4 });
  env.store.flush();
  const r = env.store.history({ deviceId: 'm01', series: [CPU], from: BASE - DAY, to: BASE + 3_600_000 });
  assert.deepEqual(r.series[CPU], []);
});

// ------------------------------------------------------------------ point counts per window (spec 7.1)

test('a 1 h, 24 h, 7 d and 30 d window each give roughly 300..1000 points per series', (t) => {
  const env = setup(t, { retentionDays: 31, autoMaintain: false });
  const rand = rng(7);
  const END = BASE + 3 * DAY;
  const START = END - 30 * DAY;
  const names = [CPU, 'cpu/core0/usage', 'ram/main/usedPct'];
  const feedOne = (ts) => {
    const v = {};
    for (const n of names) v[n] = Math.round(rand() * 1000) / 10;
    env.feed('m01', ts, v);
  };
  // 10 s cadence for the last 48 h, 60 s before that: every bucket of its tier gets data
  for (let ts = START; ts < END - 2 * DAY; ts += 60_000) feedOne(ts);
  for (let ts = END - 2 * DAY; ts <= END; ts += 10_000) feedOne(ts);
  env.store.flush();
  const rows = [];
  for (const [label, windowMs] of [['1h', 3_600_000], ['24h', DAY], ['7d', 7 * DAY], ['30d', 30 * DAY]]) {
    const r = env.store.history({ deviceId: 'm01', series: names, from: END - windowMs, to: END });
    for (const n of names) {
      const pts = r.series[n];
      rows.push(`${label} ${n}: step ${r.step} ms, ${pts.length} points`);
      assert.ok(pts.length >= 300 && pts.length <= 1000, `${label} ${n}: ${pts.length} points (step ${r.step})`);
      assert.ok(pts.every((p) => p[2] <= p[1] && p[1] <= p[3]), 'min <= avg <= max');
    }
    // consecutive points are exactly one step apart where data is continuous
    const ts = r.series[CPU].map((p) => p[0]);
    assert.ok(ts.every((x, i) => i === 0 || x - ts[i - 1] === r.step), `${label}: uneven spacing`);
  }
  console.log(rows.join('\n'));
});

test('the points argument steers the count inside the allowed range', (t) => {
  const env = setup(t, { retentionDays: 31, autoMaintain: false });
  const END = BASE + 2 * DAY;
  for (let ts = END - 7 * DAY; ts <= END; ts += 60_000) env.feed('m01', ts, { [CPU]: ts % 97 });
  env.store.flush();
  const many = env.store.history({ deviceId: 'm01', series: [CPU], from: END - 7 * DAY, to: END, points: 1000 }).series[CPU].length;
  const few = env.store.history({ deviceId: 'm01', series: [CPU], from: END - 7 * DAY, to: END, points: 300 }).series[CPU].length;
  assert.ok(many > few, `${many} vs ${few}`);
  assert.ok(few >= 300 && many <= 1000);
});
