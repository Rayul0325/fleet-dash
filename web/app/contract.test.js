// The browser copy of the contract must agree with hub/contract.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hub from '../../hub/contract.js';
import * as web from './contract.js';

test('simple constants agree with the hub contract', () => {
  assert.deepEqual(web.DEVICE_STATUS, hub.DEVICE_STATUS);
  assert.deepEqual(web.MODES, hub.MODES);
  assert.deepEqual(web.RANGES, hub.RANGES);
  assert.deepEqual(web.FORMS, hub.FORMS);
  assert.deepEqual(web.FIRST_SCREEN, hub.FIRST_SCREEN);
  assert.deepEqual(web.VALUE_LABELS, hub.VALUE_LABELS);
  assert.deepEqual(web.FIELDS, hub.FIELDS);
  assert.equal(web.DEVICE_ID_RE.source, hub.DEVICE_ID_RE.source);
  assert.equal(web.LIVE_WINDOW_MS, hub.DEFAULTS.liveWindowMs);
  assert.equal(web.FAST_INTERVAL_MS, hub.DEFAULTS.fastIntervalMs);
  assert.equal(web.SLOW_INTERVAL_MS, hub.DEFAULTS.slowIntervalMs);
  assert.equal(web.RARE_INTERVAL_MS, hub.DEFAULTS.rareIntervalMs);
});

test('chips: same keys, same order, same labels', () => {
  assert.deepEqual(web.CHIP_KEYS, hub.CHIP_KEYS);
  for (const k of hub.CHIP_KEYS) assert.equal(web.CHIPS[k].label, hub.CHIPS[k].label, k);
});

test('tileKey and name helpers behave like the hub ones', () => {
  for (const [mode, dev, chip, sub] of [
    ['by-device', 'm01', 'cpu', undefined],
    ['by-metric', 'win1', 'gpu', undefined],
    ['compare', null, 'cpu', undefined],
    ['compare', null, 'net', 'rx'],
    ['compare', null, 'net', 'tx'],
  ]) {
    assert.equal(web.tileKey(mode, dev, chip, sub), hub.tileKey(mode, dev, chip, sub));
  }
  const names = ['cpu/total/usage', 'disk/Macintosh HD/used', 'net/en0/rxRate', 'bad', 'cpu//usage', 'foo/x/y', 'ram/main/nope'];
  for (const n of names) {
    assert.deepEqual(web.parseSeriesName(n), hub.parseSeriesName(n), n);
    assert.equal(web.unitOf(n), hub.unitOf(n), n);
  }
});

test('derivedSeriesNames agrees with the hub for typical series lists', () => {
  const lists = [
    [],
    ['ram/main/used', 'ram/main/total'],
    ['ram/main/used'],
    ['vram/0/used', 'ram/main/total'],
    ['vram/0/used', 'vram/0/total', 'disk/C/used', 'disk/C/total', 'disk/all/used', 'disk/all/total'],
    ['disk/Macintosh HD/used', 'disk/Macintosh HD/total', 'disk/데이터 볼륨/used'],
  ];
  for (const l of lists) assert.deepEqual(web.derivedSeriesNames(l), hub.derivedSeriesNames(l), JSON.stringify(l));
});

test('measuring interval: the fast / slow / rare rule agrees with the hub for every kind of name', () => {
  const names = [
    'cpu/total/usage', 'cpu/core3/usage', 'cpu/total/load1', 'gpu/0/usage', 'gpu/1/temp', 'vram/0/used', 'vram/0/usedPct',
    'ram/main/used', 'ram/main/usedPct', 'ram/main/swapUsed', 'ram/main/total', 'disk/all/readRate', 'disk/all/writeRate',
    'disk/C/used', 'disk/C/total', 'disk/Macintosh HD/usedPct', 'net/en0/rxRate', 'fan/0/rpm', 'temp/CPU die/celsius',
    'power/system/watts', 'battery/main/percent', 'battery/main/charging', 'uptime/main/seconds', 'ssd/disk0/wear', 'bad name',
  ];
  for (const n of names) {
    assert.equal(web.isFastName(n), hub.isFastName(n), n);
    assert.equal(web.measureIntervalMs(n), hub.measureIntervalMs(n), n);
  }
  assert.deepEqual(
    ['cpu/total/usage', 'ram/main/usedPct', 'disk/C/usedPct', 'battery/main/percent', 'uptime/main/seconds', 'ssd/disk0/wear'].map(hub.measureIntervalMs),
    [2_000, 2_000, 60_000, 60_000, 60_000, 3_600_000],
  );
});
