// The browser copy of what the settings screen needs must agree with hub/contract.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hub from '../../hub/contract.js';
import * as web from './constants.js';

test('palette, name length and retention limits agree with the hub contract', () => {
  assert.deepEqual([...web.DEVICE_PALETTE], [...hub.DEVICE_PALETTE]);
  assert.equal(web.DISPLAY_NAME_MAX, hub.DISPLAY_NAME_MAX);
  assert.equal(web.RETENTION_MIN, hub.DEFAULTS.retentionDaysMin);
  assert.equal(web.RETENTION_MAX, hub.DEFAULTS.retentionDaysMax);
});

test('every palette colour has a distinct plain name', () => {
  assert.equal(new Set(web.PALETTE.map((p) => p.name)).size, web.PALETTE.length);
  for (const p of web.PALETTE) assert.match(p.name, /^[가-힣]+$/);
});

test('the five rules equal the contract defaults (id, target, op, threshold, sustain)', () => {
  assert.equal(web.RULES.length, 5);
  assert.deepEqual(
    web.RULES.map(({ id, target, op, threshold, sustainSec }) => ({ id, target, op, threshold, sustainSec })),
    hub.DEFAULT_RULES.map(({ id, target, op, threshold, sustainSec }) => ({ id, target, op, threshold, sustainSec })),
  );
});

test('the default of every rule lies inside its own input limits', () => {
  for (const r of web.RULES) {
    assert.ok(r.threshold >= r.min && r.threshold <= r.max, r.id);
    assert.ok(r.sustainSec >= 0 && r.sustainSec <= web.SUSTAIN_MAX_SEC, r.id);
  }
});
