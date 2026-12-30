import { test } from 'node:test';
import assert from 'node:assert/strict';
import { specAccessDevices } from './spec-access.js';

const devices = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
const tiles = [{ key: 'a:cpu', deviceId: 'a' }, { key: 'a:ram', deviceId: 'a' }, { key: 'c:cpu', deviceId: 'c' }];

test('specAccessDevices: a hand-made by-device layout (no card headers) offers one way in per device that has a tile, in order', () => {
  assert.deepEqual(specAccessDevices({ mode: 'by-device', handMade: true, tiles, devices }), ['a', 'c']);
});

test('specAccessDevices: the automatic by-device layout has card headers, the other modes have chip hover and long press: nothing extra', () => {
  assert.deepEqual(specAccessDevices({ mode: 'by-device', handMade: false, tiles, devices }), []);
  assert.deepEqual(specAccessDevices({ mode: 'by-metric', handMade: true, tiles, devices }), []);
  assert.deepEqual(specAccessDevices({ mode: 'compare', handMade: true, tiles: [{ key: '*:cpu', deviceId: null }], devices }), []);
});

test('specAccessDevices: no tiles, no devices', () => {
  assert.deepEqual(specAccessDevices({ mode: 'by-device', handMade: true, tiles: [], devices }), []);
  assert.deepEqual(specAccessDevices({ mode: 'by-device', handMade: true, tiles, devices: [] }), []);
});
