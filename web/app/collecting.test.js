import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COLLECTING_SPAN_MS, isCollecting } from './collecting.js';

const pts = (...ts) => ts.map((t) => [t, 1]);

test('a live chart with only seconds of data is collecting', () => {
  assert.equal(isCollecting([pts(1000, 3000, 5000)], 'live'), true);
  assert.equal(isCollecting([pts(1000)], 'live'), true, 'a single point');
});

test('enough data, no data, or another range is not collecting', () => {
  assert.equal(isCollecting([pts(0, COLLECTING_SPAN_MS)], 'live'), false, 'exactly the limit is enough');
  assert.equal(isCollecting([pts(0, 5 * 60_000)], 'live'), false);
  assert.equal(isCollecting([[], []], 'live'), false, 'nothing yet is the empty note, not collecting');
  assert.equal(isCollecting([pts(1000, 3000)], '1h'), false, 'history ranges never say collecting');
});

test('the span is taken over all lines, not per line', () => {
  assert.equal(isCollecting([pts(0, 2000), pts(0, 60_000)], 'live'), false, 'one long line is enough data');
  assert.equal(isCollecting([pts(0, 2000), []], 'live'), true);
});
