import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBytes, formatRate, formatPercent, formatWithUnit, splitValue, formatTick, niceMax,
  formatDuration, formatAgo, formatClock, specSummary,
} from './format.js';

test('formatBytes: 1024 steps, sensible digits', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1.00 KB');
  assert.equal(formatBytes(1536), '1.50 KB');
  assert.equal(formatBytes(12.3 * 1024 ** 3), '12.3 GB');
  assert.equal(formatBytes(256 * 1024 ** 3), '256 GB');
  assert.equal(formatBytes(2 * 1024 ** 4), '2.00 TB');
  assert.equal(formatBytes(NaN), '');
});

test('formatRate and percent', () => {
  assert.equal(formatRate(1024 * 1024 * 3), '3.00 MB/s');
  assert.equal(formatRate(0), '0 B/s');
  assert.equal(formatPercent(0), '0.0%');
  assert.equal(formatPercent(7.26), '7.3%');
  assert.equal(formatPercent(42.4), '42%');
  assert.equal(formatPercent(100), '100%');
});

test('formatWithUnit covers every unit of the contract', () => {
  assert.equal(formatWithUnit('%', 12.5), '13%');
  assert.equal(formatWithUnit('°C', 61.234), '61.2℃');
  assert.equal(formatWithUnit('W', 120.4), '120 W');
  assert.equal(formatWithUnit('rpm', 1234.6), '1,235 rpm');
  assert.equal(formatWithUnit('s', 3 * 86400 + 4 * 3600), '3일 4시간');
  assert.equal(formatWithUnit('', 1), '1');
  assert.equal(formatWithUnit('%', NaN), '');
  assert.equal(formatWithUnit('B', 0), '0 B');
});

test('splitValue separates number and unit', () => {
  assert.deepEqual(splitValue('%', 42.4), { num: '42', unit: '%' });
  assert.deepEqual(splitValue('B/s', 3 * 1024 * 1024), { num: '3.00', unit: 'MB/s' });
  assert.deepEqual(splitValue('rpm', 1200), { num: '1,200', unit: 'rpm' });
});

test('axis ticks and nice maxima', () => {
  assert.equal(formatTick('%', 50), '50%');
  assert.equal(formatTick('B/s', 1024 * 1024), '1 MB/s');
  assert.equal(formatTick('rpm', 1200), '1200');
  assert.equal(niceMax(0, '%'), 100);
  assert.equal(niceMax(0, 'W'), 1);
  assert.equal(niceMax(73, 'W'), 100);
  assert.equal(niceMax(1.2, 'W'), 2);
  assert.equal(niceMax(3 * 1024 * 1024, 'B/s'), 5 * 1024 * 1024);
  assert.ok(niceMax(900, 'B/s') >= 900);
});

test('durations and "ago" text', () => {
  assert.equal(formatDuration(30), '30초');
  assert.equal(formatDuration(7 * 60 + 5), '7분');
  assert.equal(formatDuration(5 * 3600 + 12 * 60), '5시간 12분');
  assert.equal(formatDuration(2 * 86400), '2일');
  assert.equal(formatDuration(-1), '');
  assert.equal(formatAgo(3_000), '방금 전');
  assert.equal(formatAgo(45_000), '45초 전');
  assert.equal(formatAgo(5 * 60_000 + 10), '5분 전');
  assert.equal(formatAgo(3 * 3_600_000), '3시간 전');
  assert.equal(formatAgo(3 * 86_400_000), '3일 전');
});

test('formatClock', () => {
  const ts = new Date(2026, 11, 5, 9, 7, 3).getTime();
  assert.equal(formatClock(ts), '09:07');
  assert.equal(formatClock(ts, { seconds: true }), '09:07:03');
  assert.equal(formatClock(ts, { withDate: true }), '12월 5일 09:07');
});

test('specSummary: known parts only, unknown -> 사양 알 수 없음', () => {
  assert.equal(specSummary({ chip: 'Apple M3 Ultra', cores: 24, ramTotal: 256 * 1024 ** 3 }), 'Apple M3 Ultra · 24코어 · RAM 256 GB');
  assert.equal(specSummary({ chip: null, model: 'Mac Studio', cores: null, ramTotal: null }), 'Mac Studio');
  assert.equal(specSummary({ chip: null, model: null, cores: null, ramTotal: null }), '사양 알 수 없음');
  assert.equal(specSummary(null), '사양 알 수 없음');
});
