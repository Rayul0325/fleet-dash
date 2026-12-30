import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isValidDeviceId, parseSeriesName, isDeviceSeriesName, sanitizeTarget, seriesName,
  derivedSeriesNames, computeDerived, parseDeviceLine, parseHelperLine, ruleMatches,
  tileKey, CHIP_KEYS, DEVICE_STATUS, DEFAULT_RULES, ERROR_CODES, SSE_EVENTS, settingNames,
} from './contract.js';

test('device id rule', () => {
  for (const ok of ['m01', 'win1', 'a.b-c_d', 'A'.repeat(64)]) assert.equal(isValidDeviceId(ok), true, ok);
  for (const bad of ['', '-x', '.x', 'a b', 'a;rm', 'a/b', 'A'.repeat(65), 5, null, 'x\n']) {
    assert.equal(isValidDeviceId(bad), false, String(bad));
  }
});

test('value names', () => {
  assert.deepEqual(parseSeriesName('cpu/total/usage'), { family: 'cpu', target: 'total', field: 'usage' });
  assert.deepEqual(parseSeriesName('net/en0/rxRate'), { family: 'net', target: 'en0', field: 'rxRate' });
  assert.deepEqual(parseSeriesName('disk/Macintosh HD/used'), { family: 'disk', target: 'Macintosh HD', field: 'used' });
  for (const bad of ['cpu/usage', 'cpu//usage', 'nope/x/usage', 'cpu/total/nope', 'cpu/a/b/usage', '', 7]) {
    assert.equal(parseSeriesName(bad), null, String(bad));
  }
  assert.equal(isDeviceSeriesName('ram/main/used'), true);
  assert.equal(isDeviceSeriesName('ram/main/usedPct'), false);
  assert.equal(sanitizeTarget('a/b\tc'), 'a_b_c');
  assert.equal(seriesName('disk', 'D:/x', 'used'), 'disk/D:_x/used');
});

test('derived values follow their ingredients', () => {
  const mac = ['ram/main/used', 'ram/main/total', 'vram/0/used', 'disk/Data/used', 'disk/Data/total', 'disk/all/readRate'];
  assert.deepEqual(derivedSeriesNames(mac).sort(), ['disk/Data/usedPct', 'ram/main/usedPct', 'vram/0/usedPct']);
  const r = computeDerived({ 'ram/main/used': 50, 'vram/0/used': 25 }, mac, { 'ram/main/total': 200 });
  assert.deepEqual(r.values, { 'ram/main/usedPct': 25, 'vram/0/usedPct': 12.5 });
  assert.deepEqual(r.failed, []);
  const f = computeDerived({ 'ram/main/used': 50 }, mac, {});
  assert.deepEqual(f.values, {});
  assert.deepEqual(f.failed, ['ram/main/usedPct']);
  const win = ['vram/0/used', 'vram/0/total'];
  assert.deepEqual(computeDerived({ 'vram/0/used': 1, 'vram/0/total': 4 }, win).values, { 'vram/0/usedPct': 25 });
});

test('device lines', () => {
  const hello = parseDeviceLine('{"t":"hello","proto":1,"kind":"mac","spec":{"chip":"Apple M1 Max","junk":1},"series":["cpu/total/usage"]}');
  assert.equal(hello.ok, true);
  assert.equal(hello.msg.spec.chip, 'Apple M1 Max');
  assert.equal(hello.msg.spec.model, null);
  assert.equal('junk' in hello.msg.spec, false);
  assert.equal(parseDeviceLine('{"t":"hello","proto":2,"kind":"mac","spec":{},"series":[]}').ok, false);
  assert.equal(parseDeviceLine('{"t":"hello","proto":1,"kind":"linux","spec":{},"series":[]}').ok, false);
  assert.equal(parseDeviceLine('{"t":"hello","proto":1,"kind":"mac","spec":{},"series":["ram/main/usedPct"]}').ok, false);
  const s = parseDeviceLine('{"t":"s","v":{"cpu/total/usage":12.5},"f":["temp/cpu/celsius"]}');
  assert.deepEqual(s.msg, { t: 's', v: { 'cpu/total/usage': 12.5 }, f: ['temp/cpu/celsius'] });
  assert.equal(parseDeviceLine('{"t":"s","v":{"cpu/total/usage":"12"}}').ok, false);
  assert.equal(parseDeviceLine('{"t":"s","v":{"cpu/total/usage":null}}').ok, false);
  const p = parseDeviceLine('{"t":"p","cpu":[{"name":"node","pid":1,"cpu":9,"ram":10,"gpu":null,"cmd":"secret"}],"ram":[],"gpu":null}');
  assert.equal(p.ok, true);
  assert.equal('cmd' in p.msg.cpu[0], false);
  assert.equal(p.msg.gpu, null);
  for (const bad of ['', 'not json', '[]', '{"t":"x"}', '{"t":"p","cpu":[{"name":1,"pid":1}],"ram":[]}']) {
    assert.equal(parseDeviceLine(bad).ok, false, bad);
  }
});

test('helper lines', () => {
  assert.equal(parseHelperLine('{"t":"h-hello","series":["fan/0/rpm","temp/cpu/celsius","power/system/watts"]}').ok, true);
  assert.equal(parseHelperLine('{"t":"h-hello","series":["cpu/total/usage"]}').ok, false);
  assert.equal(parseHelperLine('{"t":"h-hello","series":["cpu/core0/usage"]}').ok, true);
  assert.deepEqual(parseHelperLine('{"t":"h","v":{"fan/0/rpm":1200}}').msg, { t: 'h', v: { 'fan/0/rpm': 1200 }, f: [] });
});

test('rules, tiles, fixed sets', () => {
  assert.equal(ruleMatches('gpu/*/temp', 'gpu/1/temp'), true);
  assert.equal(ruleMatches('gpu/*/temp', 'gpu/1/usage'), false);
  assert.equal(ruleMatches('ram/main/usedPct', 'ram/main/usedPct'), true);
  assert.equal(ruleMatches('disk/*/usedPct', 'disk/C:/usedPct'), true);
  assert.equal(tileKey('by-device', 'm02', 'cpu'), 'm02:cpu');
  assert.equal(tileKey('compare', null, 'net', 'rx'), '*:net:rx');
  assert.equal(CHIP_KEYS.length, 11);
  assert.equal(Object.keys(DEVICE_STATUS).length, 5);
  assert.equal(DEFAULT_RULES.length, 5);
  assert.equal(Object.keys(ERROR_CODES).length, 9);
  assert.equal(SSE_EVENTS.length, 6);
  assert.equal(settingNames().length, 11);
});
