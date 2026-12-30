import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isGap, segmentize, countGaps, alignSeries, aggregatePoints, mergePoints, appendLive, nearestPoint, seriesMax,
  gapStepOf, isolatedIndices,
} from './series.js';

const pts = (...ts) => ts.map((t, i) => [t, i + 1, i, i + 2]);

test('isGap: strictly more than 1.5 x step', () => {
  assert.equal(isGap(0, 3000, 2000), false);
  assert.equal(isGap(0, 3001, 2000), true);
  assert.equal(isGap(0, 2000, 2000), false);
});

test('segmentize splits at gaps and keeps order', () => {
  const p = pts(0, 2000, 4000, 20000, 22000, 60000);
  const segs = segmentize(p, 2000);
  assert.deepEqual(segs.map((s) => s.length), [3, 2, 1]);
  assert.equal(countGaps(p, 2000), 2);
  assert.equal(countGaps([], 2000), 0);
  assert.deepEqual(segmentize([], 2000), []);
});

test('alignSeries: a gap becomes a null, never a number (no zero filling, no line across)', () => {
  const p = pts(0, 2000, 4000, 20000, 22000);
  const r = alignSeries([p], 2000);
  // xs: 0,2,4 (s), the gap marker at 6 s, 20,22
  assert.deepEqual(r.xs, [0, 2, 4, 6, 20, 22]);
  assert.deepEqual(r.avg[0], [1, 2, 3, null, 4, 5]);
  assert.ok(!r.avg[0].some((v) => v === 0), 'no zero was invented');
});

test('alignSeries: positions that belong to another series are undefined (spanned), not zero or null', () => {
  const a = pts(0, 2000, 4000);
  const b = [[1000, 9, 8, 10], [3000, 9, 8, 10]];
  const r = alignSeries([a, b], 2000);
  assert.deepEqual(r.xs, [0, 1, 2, 3, 4]);
  assert.deepEqual(r.avg[0], [1, undefined, 2, undefined, 3]);
  assert.deepEqual(r.avg[1], [undefined, 9, undefined, 9, undefined]);
});

test('alignSeries: min and max channels follow the same positions', () => {
  const r = alignSeries([[[0, 5, 1, 9], [2000, 6, 2, 10]]], 2000);
  assert.deepEqual(r.min[0], [1, 2]);
  assert.deepEqual(r.max[0], [9, 10]);
});

test('alignSeries: a gap in one series does not break another series', () => {
  const a = pts(0, 2000, 20000);
  const b = pts(0, 2000, 4000, 6000, 8000, 10000, 12000, 14000, 16000, 18000, 20000);
  const r = alignSeries([a, b], 2000);
  const ai = r.avg[0];
  const bi = r.avg[1];
  assert.ok(ai.includes(null), 'series a has its gap');
  assert.ok(!bi.includes(null), 'series b has none');
});

test('alignSeries: empty input', () => {
  const r = alignSeries([[]], 2000);
  assert.deepEqual(r.xs, []);
  assert.deepEqual(r.avg, [[]]);
});

test('aggregatePoints sum and max over the timestamps where every part has a point', () => {
  const a = [[0, 1, 0, 2], [2000, 3, 2, 4]];
  const b = [[0, 10, 9, 11], [2000, 5, 4, 6]];
  assert.deepEqual(aggregatePoints('sum', [a, b]), [[0, 11, 9, 13], [2000, 8, 6, 10]]);
  assert.deepEqual(aggregatePoints('max', [a, b]), [[0, 10, 9, 11], [2000, 5, 4, 6]]);
  assert.deepEqual(aggregatePoints('sum', []), []);
  assert.deepEqual(aggregatePoints('sum', [[], []]), []);
});

test('aggregatePoints: a timestamp where one part has no point is a gap, not a partial sum', () => {
  // gpu misses t = 2000: the sum must not dip to the cpu value alone (45, 5, 45)
  const cpu = [[0, 5, 5, 5], [2000, 5, 5, 5], [4000, 5, 5, 5]];
  const gpu = [[0, 40, 40, 40], [4000, 40, 40, 40]];
  assert.deepEqual(aggregatePoints('sum', [cpu, gpu]), [[0, 45, 45, 45], [4000, 45, 45, 45]]);
  // the maximum of the one that is present would read the cooler sensor as the hottest
  const cool = [[0, 40, 40, 40], [2000, 40, 40, 40]];
  const hot = [[0, 61, 61, 61]];
  assert.deepEqual(aggregatePoints('max', [cool, hot]), [[0, 61, 61, 61]]);
});

test('aggregatePoints: a part with no data in the window is not required unless it is failing now', () => {
  const cpu = [[0, 5, 5, 5], [2000, 6, 6, 6]];
  assert.deepEqual(aggregatePoints('sum', [cpu, []]), [[0, 5, 5, 5], [2000, 6, 6, 6]], 'unknown parts are not part of the line');
  assert.deepEqual(aggregatePoints('sum', [cpu, []], [false, false]), [[0, 5, 5, 5], [2000, 6, 6, 6]]);
});

test('aggregatePoints: a part that is failing now and has no point in the whole window removes the line (no partial sum or maximum)', () => {
  const wifi = [[0, 5, 5, 5], [2000, 5, 5, 5]];
  assert.deepEqual(aggregatePoints('sum', [wifi, []], [false, true]), [], 'the dock interface failed for longer than the window');
  assert.deepEqual(aggregatePoints('max', [[], wifi], [true, false]), [], 'the hotter sensor failed for longer than the window');
  assert.deepEqual(aggregatePoints('sum', [[], []], [true, true]), []);
});

test('aggregatePoints: a part that appears later in the window does not blank the earlier history of the others', () => {
  const cpu = [[0, 5, 5, 5], [2000, 5, 5, 5], [4000, 5, 5, 5], [6000, 5, 5, 5]];
  const gpu = [[4000, 40, 40, 40], [6000, 40, 40, 40]];
  assert.deepEqual(aggregatePoints('sum', [cpu, gpu]), [[0, 5, 5, 5], [2000, 5, 5, 5], [4000, 45, 45, 45], [6000, 45, 45, 45]]);
});

test('aggregatePoints: once a part has started, a missing point of it is a gap, also after its last point', () => {
  const cpu = [[0, 5, 5, 5], [2000, 5, 5, 5], [4000, 5, 5, 5], [6000, 5, 5, 5]];
  const gpu = [[2000, 40, 40, 40], [4000, 40, 40, 40]]; // started at 2000, failing since 4000
  assert.deepEqual(aggregatePoints('sum', [cpu, gpu], [false, true]), [[0, 5, 5, 5], [2000, 45, 45, 45], [4000, 45, 45, 45]]);
});

test('aggregatePoints: parts of different cadence combine only where both have a point (the slow cadence)', () => {
  const fast = Array.from({ length: 31 }, (_, i) => [i * 2000, 10, 10, 10]);
  const slow = [[0, 1, 1, 1], [60_000, 2, 2, 2]];
  assert.deepEqual(aggregatePoints('sum', [fast, slow]), [[0, 11, 11, 11], [60_000, 12, 12, 12]]);
});

test('gapStepOf: the chart step, widened to the slowest part measuring interval', () => {
  assert.equal(gapStepOf(['cpu/total/usage'], 2000), 2000);
  assert.equal(gapStepOf(['battery/main/percent'], 2000), 60_000);
  assert.equal(gapStepOf(['disk/Macintosh HD/usedPct'], 10_000), 60_000);
  assert.equal(gapStepOf(['uptime/main/seconds'], 120_000), 120_000, 'a coarser chart step wins');
  assert.equal(gapStepOf(['power/cpu/watts', 'battery/main/percent'], 2000), 60_000, 'a combined line follows its slowest part');
  assert.equal(gapStepOf([], 2000), 2000);
});

test('alignSeries: a series measured once a minute is one line, a real outage still breaks it', () => {
  const minute = [[0, 80, 80, 80], [60_000, 80, 80, 80], [120_000, 79, 79, 79], [300_000, 79, 79, 79]];
  // chart step 2 s: every neighbour pair would be a gap; with the series own step (60 s) only the outage is
  const alone = alignSeries([minute], [60_000]);
  assert.deepEqual(alone.avg[0], [80, 80, 79, null, 79]);
  assert.deepEqual(alone.xs, [0, 60, 120, 180, 300]);
  const stretched = alignSeries([minute], 2000);
  assert.equal(stretched.avg[0].filter((v) => v === null).length, 3, 'the old single step cuts it at every pair');
});

test('alignSeries: each series is cut by its own step', () => {
  const fast = [[0, 1, 1, 1], [2000, 1, 1, 1], [4000, 1, 1, 1]];
  const slow = [[0, 9, 9, 9], [60_000, 9, 9, 9]];
  const r = alignSeries([fast, slow], [2000, 60_000]);
  assert.equal(r.avg[1].includes(null), false);
  assert.equal(r.avg[0].includes(null), false);
});

test('isolatedIndices: a number with only gaps (null) or the edge beside it; other series positions are skipped', () => {
  assert.deepEqual(isolatedIndices([1, null, 2, null, 3]), [0, 2, 4]);
  assert.deepEqual(isolatedIndices([1, 2, null, 3]), [3]);
  assert.deepEqual(isolatedIndices([undefined, 5, undefined, undefined]), [1], 'positions of another series do not connect or separate');
  assert.deepEqual(isolatedIndices([1, undefined, 2]), [], 'two own points with only foreign positions between are one line');
  assert.deepEqual(isolatedIndices([null, null]), []);
  assert.deepEqual(isolatedIndices([]), []);
});

test('mergePoints: sorted, de-duplicated by ts, trimmed to the window', () => {
  const list = [[0, 1, 1, 1], [2000, 2, 2, 2]];
  mergePoints(list, [[2000, 9, 9, 9], [4000, 4, 4, 4], [1000, 5, 5, 5]], 1000);
  assert.deepEqual(list.map((p) => p[0]), [1000, 2000, 4000]);
  assert.equal(list[1][1], 9);
});

test('appendLive keeps a rolling window and replaces a same-ts point', () => {
  const list = [];
  for (let t = 0; t <= 20; t++) appendLive(list, t * 1000, t, 10_000);
  assert.equal(list[0][0], 10_000);
  assert.equal(list.length, 11);
  appendLive(list, 20_000, 99, 10_000);
  assert.equal(list.at(-1)[1], 99);
  assert.equal(list.length, 11);
  appendLive(list, 15_500, 7, 10_000); // out of order
  assert.deepEqual(list.map((p) => p[0]), [...list.map((p) => p[0])].sort((a, b) => a - b));
});

test('appendLive stores a real zero as a point', () => {
  const list = [];
  appendLive(list, 1000, 0, 10_000);
  assert.deepEqual(list, [[1000, 0, 0, 0]]);
});

test('nearestPoint respects the maximum distance', () => {
  const p = pts(0, 2000, 4000);
  assert.equal(nearestPoint(p, 1900, 2000)[0], 2000);
  assert.equal(nearestPoint(p, 10_000, 2000), null);
  assert.equal(nearestPoint([], 0, 2000), null);
});

test('seriesMax', () => {
  assert.equal(seriesMax([[0, 1, 0, 5], [1, 3, 2, 4]]), 3);
  assert.equal(seriesMax([[0, 1, 0, 5], [1, 3, 2, 4]], true), 5);
  assert.equal(seriesMax([]), null);
});
