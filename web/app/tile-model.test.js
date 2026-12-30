import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineValue, extraValue, sinceLastGood, failingNames } from './tile-model.js';
import { describeChip } from './metrics.js';

const device = (series, over = {}) => ({ id: 'a', displayName: 'a', color: '#2f6fed', kind: 'mac', status: 'online', statusReason: null, series, lastSeenAt: 1, spec: null, ...over });
const entry = (v, f = [], at = {}) => ({ ts: 10, v, f, at });

test('lineValue: ok, zero is a value, failed keeps the last number, unsupported has none', () => {
  const d = device(['cpu/total/usage', 'gpu/0/usage']);
  const line = (name) => ({ id: 'x', label: 'x', names: [name], agg: 'single', unit: '%', variant: 0 });
  assert.deepEqual(lineValue(line('cpu/total/usage'), d, entry({ 'cpu/total/usage': 0 })), { state: 'ok', value: 0, lastGoodAt: null });
  const failed = lineValue(line('gpu/0/usage'), d, entry({ 'gpu/0/usage': 40 }, ['gpu/0/usage'], { 'gpu/0/usage': 7 }));
  assert.deepEqual(failed, { state: 'failed', value: 40, lastGoodAt: 7 });
  assert.deepEqual(lineValue(line('fan/0/rpm'), d, entry({})), { state: 'unsupported', value: null, lastGoodAt: null });
  assert.equal(lineValue(line('cpu/total/usage'), device(null), undefined).state, 'never');
});

test('lineValue: sum and max of several names when every part has a number', () => {
  const d = device(['net/en0/rxRate', 'net/en1/rxRate', 'temp/a/celsius', 'temp/b/celsius']);
  const e = entry({ 'net/en0/rxRate': 100, 'net/en1/rxRate': 50, 'temp/a/celsius': 40, 'temp/b/celsius': 61 });
  assert.equal(lineValue({ id: 'n', label: '', names: ['net/en0/rxRate', 'net/en1/rxRate'], agg: 'sum', unit: 'B/s', variant: 0 }, d, e).value, 150);
  assert.equal(lineValue({ id: 't', label: '', names: ['temp/a/celsius', 'temp/b/celsius'], agg: 'max', unit: '°C', variant: 0 }, d, e).value, 61);
});

test('lineValue: a combined line with a failed part is failed, never the sum or maximum of the parts that arrived', () => {
  const d = device(['power/cpu/watts', 'power/gpu/watts', 'temp/a/celsius', 'temp/b/celsius']);
  const power = { id: 'p', label: '합계', names: ['power/cpu/watts', 'power/gpu/watts'], agg: 'sum', unit: 'W', variant: 0 };
  // the reviewer's case: gpu failed, its last number is 40 (read at 7), cpu is current (read at 10)
  const r = lineValue(power, d, entry({ 'power/cpu/watts': 5, 'power/gpu/watts': 40 }, ['power/gpu/watts'], { 'power/cpu/watts': 10, 'power/gpu/watts': 7 }));
  assert.equal(r.state, 'failed');
  assert.equal(r.value, 45, 'the dimmed number is the combination of every part last number');
  assert.equal(r.lastGoodAt, 7, 'as old as its stalest part');
  // a failed part with no number at all: nothing complete to show dimmed
  const none = lineValue(power, d, entry({ 'power/cpu/watts': 5 }, ['power/gpu/watts'], { 'power/cpu/watts': 10 }));
  assert.deepEqual(none, { state: 'failed', value: null, lastGoodAt: null });
  // the hottest sensor with the hotter one failed must not read the cooler one as the maximum
  const hottest = { id: 't', label: '', names: ['temp/a/celsius', 'temp/b/celsius'], agg: 'max', unit: '°C', variant: 0 };
  const h = lineValue(hottest, d, entry({ 'temp/a/celsius': 40 }, ['temp/b/celsius']));
  assert.equal(h.state, 'failed');
  assert.equal(h.value, null);
  // nothing received yet: pending, not ok
  assert.equal(lineValue(power, d, undefined).state, 'pending');
});

test('lineValue: parts the device cannot measure are not parts of a combined line', () => {
  const d = device(['power/gpu/watts']);
  const power = { id: 'p', label: '', names: ['power/cpu/watts', 'power/gpu/watts'], agg: 'sum', unit: 'W', variant: 0 };
  assert.deepEqual(lineValue(power, d, entry({ 'power/gpu/watts': 40 })), { state: 'ok', value: 40, lastGoodAt: null });
});

test('extraValue: used/total text, shared memory on a Mac, charging flag, failed and unsupported', () => {
  const d = device(['vram/0/used', 'ram/main/total', 'ram/main/used', 'battery/main/charging', 'cpu/total/load1']);
  const e = entry({ 'vram/0/used': 2 * 1024 ** 3, 'ram/main/total': 16 * 1024 ** 3, 'ram/main/used': 8 * 1024 ** 3, 'battery/main/charging': 1, 'cpu/total/load1': 2.5 });
  const vram = describeChip('vram', d).extras[0];
  assert.equal(extraValue(vram, d, e).text, '2.00 GB · RAM과 공유');
  const ram = describeChip('ram', d).extras[0];
  assert.equal(extraValue(ram, d, e).text, '8.00 GB / 16.0 GB');
  const bat = describeChip('battery', d).extras[0];
  assert.equal(extraValue(bat, d, e).text, '충전 중');
  assert.equal(extraValue(bat, d, entry({ 'battery/main/charging': 0 })).text, '충전 안 함', 'zero charging flag is a real value');
  assert.equal(extraValue(describeChip('cpu', d).extras[0], d, e).text, '2.50');
  assert.equal(extraValue(bat, d, entry({}, ['battery/main/charging'])).state, 'failed');
  assert.equal(extraValue({ id: 'x', label: 'x', kind: 'value', name: 'gpu/0/temp', unit: '°C' }, d, e).state, 'unsupported');
});

test('sinceLastGood', () => {
  assert.equal(sinceLastGood(1000, 4000), 3000);
  assert.equal(sinceLastGood(null, 4000), null);
  assert.equal(sinceLastGood(5000, 4000), 0);
});

test('failingNames: the parts of a line whose latest read failed or is missing (so history can refuse a partial combination)', () => {
  const d = device(['net/en0/rxRate', 'net/en5/rxRate', 'fan/0/rpm']);
  const net = { id: 'n', label: '', names: ['net/en0/rxRate', 'net/en5/rxRate', 'net/en9/rxRate'], agg: 'sum', unit: 'B/s', variant: 0 };
  assert.deepEqual(failingNames(net, d, entry({ 'net/en0/rxRate': 5 }, ['net/en5/rxRate'])), ['net/en5/rxRate'], 'listed as failed; en9 is not measurable so it is no part');
  assert.deepEqual(failingNames(net, d, entry({ 'net/en0/rxRate': 5 })), ['net/en5/rxRate'], 'missing from the latest entry counts as failed');
  assert.deepEqual(failingNames(net, d, entry({ 'net/en0/rxRate': 5, 'net/en5/rxRate': 1 })), []);
  assert.deepEqual(failingNames(net, d, undefined), [], 'nothing received yet is pending, not failed');
  assert.deepEqual(failingNames(net, device(null), undefined), []);
});
