import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultSelection, normalizeSelection, selectionToHash, selectionFromHash, initialSelection, saveSelection,
  toggleDevice, toggleChip, setMode, setRange, rangeAllowed, clampRange, selectedDevices, selectAllDevices,
  STORAGE_KEY, canonicalChips,
} from './selection.js';

test('the first screen is by device, all, CPU GPU RAM, live (spec 7.5)', () => {
  assert.deepEqual(defaultSelection(), { deviceIds: 'all', chips: ['cpu', 'gpu', 'ram'], mode: 'by-device', range: 'live', viewId: null });
});

test('hash round trip: all devices, a device list, a view id, every mode and range', () => {
  const samples = [
    defaultSelection(),
    { deviceIds: ['m01', 'win1', 'a.b-c_d'.replace('_', '-')], chips: ['cpu', 'net', 'procs'], mode: 'compare', range: '30d', viewId: null },
    { deviceIds: 'all', chips: ['vram', 'disk', 'fan', 'temp', 'power', 'battery'], mode: 'by-metric', range: '1h', viewId: 'v-123' },
    { deviceIds: ['m02'], chips: ['ram'], mode: 'by-device', range: '24h', viewId: null },
    { deviceIds: ['m02'], chips: ['ram'], mode: 'by-device', range: '7d', viewId: null },
  ];
  for (const s of samples) {
    const h = selectionToHash(s);
    assert.match(h, /^#/);
    assert.deepEqual(selectionFromHash(h), s, h);
  }
});

test('hash with no known key is not a selection; invalid parts are ignored', () => {
  assert.equal(selectionFromHash(''), null);
  assert.equal(selectionFromHash('#foo=bar'), null);
  const s = selectionFromHash('#mode=nope&chips=cpu,zzz,ram&range=2y&dev=bad id,m01');
  assert.deepEqual(s, { deviceIds: ['m01'], chips: ['cpu', 'ram'], mode: 'by-device', range: 'live', viewId: null });
});

test('chips come out in canonical order regardless of the hash order', () => {
  assert.deepEqual(selectionFromHash('#chips=ram,cpu,gpu').chips, ['cpu', 'gpu', 'ram']);
  assert.deepEqual(canonicalChips(['procs', 'cpu', 'cpu', 'x']), ['cpu', 'procs']);
});

test('hash parts that are missing fall back to the stored screen', () => {
  const base = { deviceIds: ['m03'], chips: ['disk'], mode: 'compare', range: '7d', viewId: 'x' };
  const s = selectionFromHash('#range=1h', base);
  assert.deepEqual(s, { ...base, range: '1h' });
});

test('initialSelection: hash beats storage beats the default; broken storage is ignored', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.deepEqual(initialSelection(storage, ''), defaultSelection());
  const mine = { deviceIds: ['m01'], chips: ['net'], mode: 'by-metric', range: '24h', viewId: null };
  saveSelection(storage, mine);
  assert.deepEqual(initialSelection(storage, ''), mine);
  assert.equal(initialSelection(storage, '#mode=compare').mode, 'compare');
  assert.deepEqual(initialSelection(storage, '#mode=compare').chips, ['net']);
  mem.set(STORAGE_KEY, '{not json');
  assert.deepEqual(initialSelection(storage, ''), defaultSelection());
  assert.deepEqual(initialSelection(null, ''), defaultSelection());
});

test('saveSelection survives a throwing storage', () => {
  assert.doesNotThrow(() => saveSelection({ setItem() { throw new Error('quota'); } }, defaultSelection()));
});

test('normalizeSelection rejects garbage', () => {
  assert.deepEqual(normalizeSelection(null), defaultSelection());
  assert.deepEqual(normalizeSelection({ deviceIds: [], chips: 'x', mode: 5, range: {}, viewId: 7 }), defaultSelection());
  assert.equal(normalizeSelection({ deviceIds: ['../x'] }).deviceIds, 'all');
});

test('toggleDevice: from all choose one, then add and remove, last removal returns to all', () => {
  let s = defaultSelection();
  s = toggleDevice(s, 'm01');
  assert.deepEqual(s.deviceIds, ['m01']);
  s = toggleDevice(s, 'win1');
  assert.deepEqual(s.deviceIds, ['m01', 'win1']);
  s = toggleDevice(s, 'm01');
  assert.deepEqual(s.deviceIds, ['win1']);
  s = toggleDevice(s, 'win1');
  assert.equal(s.deviceIds, 'all');
  assert.equal(selectAllDevices(toggleDevice(defaultSelection(), 'a')).deviceIds, 'all');
});

test('toggleChip keeps canonical order and refuses unknown chips; modes and ranges validate', () => {
  let s = defaultSelection();
  s = toggleChip(s, 'net');
  assert.deepEqual(s.chips, ['cpu', 'gpu', 'ram', 'net']);
  s = toggleChip(s, 'vram');
  assert.deepEqual(s.chips, ['cpu', 'gpu', 'vram', 'ram', 'net']);
  s = toggleChip(s, 'cpu');
  assert.deepEqual(s.chips, ['gpu', 'vram', 'ram', 'net']);
  assert.equal(toggleChip(s, 'bogus'), s);
  assert.equal(setMode(s, 'compare').mode, 'compare');
  assert.equal(setMode(s, 'nope'), s);
  assert.equal(setRange(s, '7d').range, '7d');
  assert.equal(setRange(s, '2y'), s);
});

test('ranges longer than the retention are not allowed (spec 7.1)', () => {
  assert.equal(rangeAllowed('30d', 30), true);
  assert.equal(rangeAllowed('30d', 7), false);
  assert.equal(rangeAllowed('7d', 7), true);
  assert.equal(rangeAllowed('24h', 1), true);
  assert.equal(rangeAllowed('7d', 1), false);
  assert.equal(rangeAllowed('live', 1), true);
  assert.equal(rangeAllowed('bogus', 30), false);
  assert.equal(clampRange('30d', 7), '7d');
  assert.equal(clampRange('30d', 1), '24h');
  assert.equal(clampRange('1h', 30), '1h');
});

test('selectedDevices follows screen order and drops missing devices', () => {
  const devices = [{ id: 'b', order: 2 }, { id: 'a', order: 1 }, { id: 'c', order: 3 }];
  assert.deepEqual(selectedDevices(defaultSelection(), devices).map((d) => d.id), ['a', 'b', 'c']);
  assert.deepEqual(selectedDevices({ ...defaultSelection(), deviceIds: ['c', 'zzz', 'a'] }, devices).map((d) => d.id), ['a', 'c']);
});
