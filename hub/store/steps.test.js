import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseStep } from './steps.js';

const H = 3_600_000;
const D = 24 * H;
const base = { minPoints: 300, maxPoints: 1000, desiredPoints: 600 };

test('chooseStep: a window shorter than the data resolution can offer returns the native resolution', () => {
  assert.equal(chooseStep({ ...base, windowMs: 60_000, resolutionMs: 2_000 }), 2_000);
  assert.equal(chooseStep({ ...base, windowMs: 600_000, resolutionMs: 2_000 }), 2_000);
});

test('chooseStep: each standard window lands inside 300..1000 points', () => {
  const cases = [
    [H, 10_000],
    [24 * H, 10_000],
    [7 * D, 60_000],
    [30 * D, 60_000],
    [365 * D, 60_000],
  ];
  for (const [windowMs, resolutionMs] of cases) {
    const step = chooseStep({ ...base, windowMs, resolutionMs });
    const n = windowMs / step;
    assert.ok(step % resolutionMs === 0, `step ${step} must be a multiple of ${resolutionMs}`);
    assert.ok(n >= 300 && n <= 1000, `window ${windowMs}: ${n} points at step ${step}`);
  }
});

test('chooseStep: more desired points means a finer (or equal) step', () => {
  const fine = chooseStep({ ...base, desiredPoints: 1000, windowMs: 7 * D, resolutionMs: 60_000 });
  const coarse = chooseStep({ ...base, desiredPoints: 300, windowMs: 7 * D, resolutionMs: 60_000 });
  assert.ok(fine < coarse, `${fine} should be < ${coarse}`);
});

test('chooseStep: when no nice step fits, falls back to a multiple of the resolution that stays under the maximum', () => {
  // 7 s has no round multiple near this window: a plain multiple of the resolution is used
  const step = chooseStep({ minPoints: 1, maxPoints: 3, desiredPoints: 2, windowMs: 100_000, resolutionMs: 7_000 });
  assert.equal(step % 7_000, 0);
  assert.ok(100_000 / step <= 3 && 100_000 / step >= 1, `step ${step}`);
});
