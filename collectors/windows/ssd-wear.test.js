// Regression test found by the live check (scripts/check-live, T14): the collector never announced
// `ssd/disk<id>/wear` on any PC although the Storage reliability counter answers with a value.
// Cause: MSFT_PhysicalDisk was read with a partial property list (`SELECT DeviceId,...`). Such a
// ManagementObject has no object path, so `GetRelated('MSFT_StorageReliabilityCounter')` throws
// "invalid operation for the current state of the object" and the surrounding `catch { }` hid it.
// A related-object call needs the whole object: `SELECT *`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scriptPath } from './index.js';
import { parseDeviceLine, parseSeriesName } from '../../hub/contract.js';

const text = readFileSync(scriptPath, 'utf8');

test('every MSFT_PhysicalDisk query selects all properties (GetRelated needs the object path)', () => {
  const queries = text.split('\n').filter((l) => /FROM MSFT_PhysicalDisk/.test(l));
  assert.ok(queries.length >= 2, 'expected the probe query and the rare-group query');
  for (const q of queries) assert.match(q, /SELECT \* FROM MSFT_PhysicalDisk/, q.trim());
});

test('a real recording announces and delivers ssd wear as a percentage', () => {
  const file = new URL('../../test/fixtures/windows/win3-ssd-wear.ndjson', import.meta.url);
  assert.ok(existsSync(fileURLToPath(file)), 'recording win3-ssd-wear.ndjson is missing');
  const msgs = readFileSync(fileURLToPath(file), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const r = parseDeviceLine(l);
      assert.ok(r.ok, l.slice(0, 100));
      return r.msg;
    });
  const wear = msgs[0].series.filter((n) => /^ssd\/[^/]+\/wear$/.test(n));
  assert.ok(wear.length >= 1, `no wear series announced: ${msgs[0].series.filter((n) => n.startsWith('ssd/')).join(',')}`);
  for (const name of wear) {
    assert.equal(parseSeriesName(name).field, 'wear');
    const delivered = msgs.filter((m) => m.t === 's' && name in m.v).map((m) => m.v[name]);
    assert.ok(delivered.length >= 1, `${name} announced but never delivered`);
    for (const v of delivered) assert.ok(Number.isFinite(v) && v >= 0 && v <= 100, `${name}=${v}`);
  }
});
