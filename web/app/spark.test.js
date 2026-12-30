import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sparkPaths } from './spark.js';

const base = { step: 2000, xMin: 0, xMax: 20_000, yMax: 100, width: 100, height: 30, pad: 2 };

test('one path per run: a gap breaks the line, no path crosses it', () => {
  const pts = [[0, 10, 10, 10], [2000, 20, 20, 20], [4000, 30, 30, 30], [16_000, 50, 50, 50], [18_000, 60, 60, 60]];
  const paths = sparkPaths(pts, base);
  assert.equal(paths.length, 2);
  assert.ok(paths.every((d) => d.startsWith('M')));
});

test('a real zero is drawn on the baseline; nothing is drawn for no data', () => {
  const zero = sparkPaths([[0, 0, 0, 0], [2000, 0, 0, 0]], base);
  assert.equal(zero.length, 1);
  assert.match(zero[0], /M0 28L10 28/, 'y of zero is the bottom padding line');
  assert.deepEqual(sparkPaths([], base), []);
});

test('a lone point is a dot; points outside the window are not drawn; bad domains give nothing', () => {
  assert.equal(sparkPaths([[2000, 50, 50, 50]], base)[0].endsWith('h0.01'), true);
  assert.deepEqual(sparkPaths([[99_000, 1, 1, 1]], base), []);
  assert.deepEqual(sparkPaths([[0, 1, 1, 1]], { ...base, xMax: 0 }), []);
  assert.deepEqual(sparkPaths([[0, 1, 1, 1]], { ...base, yMax: 0 }), []);
});

test('values above the maximum are clamped to the top', () => {
  const [d] = sparkPaths([[0, 500, 500, 500], [2000, 500, 500, 500]], base);
  assert.match(d, /M0 2L/);
});

test('values measured once a minute make one line when the step is their own interval, not the chart step', () => {
  const minute = [[0, 80, 80, 80], [60_000, 80, 80, 80], [120_000, 79, 79, 79]];
  const wide = { ...base, xMax: 120_000 };
  assert.equal(sparkPaths(minute, { ...wide, step: 60_000 }).length, 1);
  const lone = sparkPaths(minute, { ...wide, step: 2000 });
  assert.equal(lone.length, 3, 'at the chart step each reading is alone');
  assert.ok(lone.every((d) => d.endsWith('h0.01')), 'and each lone reading is a dot, never invisible');
});
