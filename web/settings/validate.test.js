import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameLength, parsePlainNumber, validateDisplayName, validateRetention, validateSustain, validateThreshold } from './validate.js';

test('display name: 1 to 40 characters after trimming, counted as characters not bytes', () => {
  assert.deepEqual(validateDisplayName('  안방 맥  '), { ok: true, value: '안방 맥' });
  assert.equal(validateDisplayName('').ok, false);
  assert.equal(validateDisplayName('   ').ok, false);
  assert.equal(validateDisplayName('a'.repeat(40)).ok, true);
  assert.equal(validateDisplayName('a'.repeat(41)).ok, false);
  assert.equal(validateDisplayName('가'.repeat(40)).ok, true);
  assert.equal(validateDisplayName('가'.repeat(41)).ok, false);
  // an emoji is one character for the owner (and for the hub), although two UTF-16 units
  assert.equal(validateDisplayName('💻'.repeat(40)).ok, true);
  assert.equal(validateDisplayName('💻'.repeat(41)).ok, false);
  assert.equal(nameLength('💻 a'), 3);
});

test('display name: control characters and non-strings are refused; markup is just text', () => {
  assert.equal(validateDisplayName('a\nb').ok, false);
  assert.equal(validateDisplayName('a\u0000b').ok, false);
  assert.equal(validateDisplayName(null).ok, false);
  assert.equal(validateDisplayName(5).ok, false);
  assert.deepEqual(validateDisplayName('<img src=x onerror=1>'), { ok: true, value: '<img src=x onerror=1>' });
  // decomposed Hangul is normalised like the hub does (NFC)
  const nfd = '한글'.normalize('NFD');
  assert.equal(validateDisplayName(nfd).value, '한글');
});

test('error messages name the limit', () => {
  assert.match(validateDisplayName('').message, /1자 이상/);
  assert.match(validateDisplayName('a'.repeat(41)).message, /40자.*41자/);
});

test('parsePlainNumber accepts plain decimals only', () => {
  assert.equal(parsePlainNumber('85'), 85);
  assert.equal(parsePlainNumber(' 82.5 '), 82.5);
  assert.equal(parsePlainNumber('-3'), -3);
  for (const bad of ['', ' ', '1e3', '0x10', '8 5', 'abc', '1,5', '.5', '5.', 'Infinity', 'NaN', null, undefined, {}]) {
    assert.equal(parsePlainNumber(bad), null, String(bad));
  }
  assert.equal(parsePlainNumber(7), 7);
  assert.equal(parsePlainNumber(NaN), null);
});

test('threshold: inside the limits of the rule, decimals allowed except for the SSD step', () => {
  assert.deepEqual(validateThreshold('gpu-temp', '80'), { ok: true, value: 80 });
  assert.deepEqual(validateThreshold('gpu-temp', '82.5'), { ok: true, value: 82.5 });
  assert.equal(validateThreshold('gpu-temp', '29').ok, false);
  assert.equal(validateThreshold('gpu-temp', '121').ok, false);
  assert.equal(validateThreshold('gpu-temp', '').ok, false);
  assert.equal(validateThreshold('sensor-temp', '150').ok, true);
  assert.equal(validateThreshold('sensor-temp', '151').ok, false);
  assert.equal(validateThreshold('disk-full', '100').ok, true);
  assert.equal(validateThreshold('disk-full', '0').ok, false);
  assert.equal(validateThreshold('disk-full', '100.5').ok, false);
  assert.equal(validateThreshold('ram-full', '1').ok, true);
  assert.equal(validateThreshold('ssd-health', '0').ok, true);
  assert.equal(validateThreshold('ssd-health', '2').ok, true);
  assert.equal(validateThreshold('ssd-health', '3').ok, false);
  assert.equal(validateThreshold('ssd-health', '1.5').ok, false);
  assert.equal(validateThreshold('nope', '1').ok, false);
  assert.match(validateThreshold('gpu-temp', '500').message, /30°C부터 120°C까지/);
  assert.match(validateThreshold('ssd-health', '9').message, /정상.*주의.*고장/);
});

test('sustain time: whole seconds from 0 to one day', () => {
  assert.deepEqual(validateSustain('0'), { ok: true, value: 0 });
  assert.deepEqual(validateSustain('90'), { ok: true, value: 90 });
  assert.equal(validateSustain('86400').ok, true);
  assert.equal(validateSustain('86401').ok, false);
  assert.equal(validateSustain('-1').ok, false);
  assert.equal(validateSustain('1.5').ok, false);
  assert.equal(validateSustain('').ok, false);
  assert.equal(validateSustain('abc').ok, false);
});

test('retention: a whole number from 1 to 365', () => {
  assert.deepEqual(validateRetention('30'), { ok: true, value: 30 });
  assert.equal(validateRetention('1').ok, true);
  assert.equal(validateRetention('365').ok, true);
  assert.equal(validateRetention('0').ok, false);
  assert.equal(validateRetention('366').ok, false);
  assert.equal(validateRetention('-5').ok, false);
  assert.equal(validateRetention('30.5').ok, false);
  assert.equal(validateRetention('').ok, false);
  assert.equal(validateRetention('1e2').ok, false);
  assert.match(validateRetention('400').message, /1일부터 365일/);
});
