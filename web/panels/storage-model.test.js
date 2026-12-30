import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cellFallbackText, ssdIds, storageHealthRows } from './storage-model.js';

const NOW = 10_000_000;
const dev = (series, over = {}) => ({
  id: 'd', displayName: 'd', color: '#123456', kind: 'mac', status: 'online', statusReason: null, series, lastSeenAt: 1, spec: null, ...over,
});
const entry = (v, f = [], at = {}) => ({ ts: NOW, v, f, at });
const SSD = ['ssd/disk0/health', 'ssd/disk0/wear'];

test('the three health values read 정상 / 주의 / 고장 and wear is the life used', () => {
  for (const [value, word, tone] of [[0, '정상', 'ok'], [1, '주의', 'caution'], [2, '고장', 'fault']]) {
    const { rows } = storageHealthRows(dev(SSD), entry({ 'ssd/disk0/health': value, 'ssd/disk0/wear': 37 }), NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].health.text, word);
    assert.equal(rows[0].health.tone, tone);
    assert.equal(rows[0].health.state, 'ok');
    assert.equal(rows[0].wear.text, '37% 사용');
    assert.equal(rows[0].wear.state, 'ok');
  }
});

test('a health value outside 0..2 is not turned into a word it does not have', () => {
  const { rows } = storageHealthRows(dev(SSD), entry({ 'ssd/disk0/health': 7, 'ssd/disk0/wear': 1 }), NOW);
  assert.equal(rows[0].health.text, '알 수 없음');
  assert.equal(rows[0].health.tone, 'plain');
});

test('zero wear is a real value and is shown as zero, not as missing', () => {
  const { rows } = storageHealthRows(dev(SSD), entry({ 'ssd/disk0/health': 0, 'ssd/disk0/wear': 0 }), NOW);
  assert.equal(rows[0].wear.text, '0.0% 사용');
  assert.equal(rows[0].wear.flag, null);
});

test('a device that cannot provide SSD values shows 측정 불가 on that line', () => {
  const r = storageHealthRows(dev(['cpu/total/usage', 'disk/C/used', 'disk/C/total']), entry({ 'cpu/total/usage': 5 }), NOW);
  assert.deepEqual(r.rows, []);
  assert.equal(r.unavailable.state, 'unsupported');
  assert.equal(r.unavailable.flag.text, '측정 불가');
  assert.equal(cellFallbackText(r.unavailable), '측정 불가');
});

test('one of the two values missing from the device: only that cell says 측정 불가', () => {
  const { rows } = storageHealthRows(dev(['ssd/disk0/health']), entry({ 'ssd/disk0/health': 0 }), NOW);
  assert.equal(rows[0].health.text, '정상');
  assert.equal(rows[0].wear.state, 'unsupported');
  assert.equal(rows[0].wear.flag.text, '측정 불가');
  assert.equal(rows[0].wear.text, '');
});

test('a failed read keeps the last value, dimmed, with the read-failed mark (and the time of the last good read)', () => {
  const e = entry({ 'ssd/disk0/health': 1, 'ssd/disk0/wear': 40 }, ['ssd/disk0/wear', 'ssd/disk0/health'], { 'ssd/disk0/wear': NOW - 600_000, 'ssd/disk0/health': NOW - 600_000 });
  const { rows } = storageHealthRows(dev(SSD), e, NOW);
  assert.equal(rows[0].wear.state, 'failed');
  assert.equal(rows[0].wear.text, '40% 사용');
  assert.equal(rows[0].wear.dim, true);
  assert.match(rows[0].wear.flag.text, /^읽기 실패/);
  assert.equal(rows[0].wear.flag.icon, 'warn');
  assert.equal(rows[0].health.state, 'failed');
  assert.equal(rows[0].health.text, '주의', 'the last state is still readable');
  assert.equal(rows[0].health.dim, true);
  assert.equal(rows[0].health.tone, 'plain', 'a dimmed old value does not raise an alarm colour');
});

test('a failed read that never had a value says only 읽기 실패', () => {
  const { rows } = storageHealthRows(dev(SSD), entry({}, ['ssd/disk0/wear']), NOW);
  assert.equal(rows[0].wear.state, 'failed');
  assert.equal(rows[0].wear.text, '');
  assert.equal(cellFallbackText(rows[0].wear), '읽기 실패');
  assert.equal(rows[0].wear.dim, false);
});

test('the three states are never mixed up with a number', () => {
  const states = new Set();
  states.add(storageHealthRows(dev(SSD), entry({ 'ssd/disk0/health': 0, 'ssd/disk0/wear': 3 }), NOW).rows[0].wear.state);
  states.add(storageHealthRows(dev(['ssd/disk0/health']), entry({ 'ssd/disk0/health': 0 }), NOW).rows[0].wear.state);
  states.add(storageHealthRows(dev(SSD), entry({ 'ssd/disk0/health': 0 }, ['ssd/disk0/wear']), NOW).rows[0].wear.state);
  assert.deepEqual([...states].sort(), ['failed', 'ok', 'unsupported']);
});

test('no value received yet: reading, not a number and not a failure', () => {
  const { rows } = storageHealthRows(dev(SSD), undefined, NOW);
  assert.equal(rows[0].health.state, 'pending');
  assert.equal(cellFallbackText(rows[0].health), '읽는 중…');
});

test('a device that never connected says so instead of 측정 불가', () => {
  const r = storageHealthRows(dev(null, { status: 'unreachable' }), undefined, NOW);
  assert.equal(r.unavailable.state, 'never');
  assert.equal(cellFallbackText(r.unavailable), '아직 연결된 적 없음');
});

test('several SSDs get one row each, in the order of the device; unusual ids stay text', () => {
  const markup = '<img src=x onerror=window.__pwned=1>';
  const series = ['ssd/disk0/health', `ssd/${markup}/health`, 'ssd/disk0/wear', 'ssd/disk1/wear', 'cpu/total/usage'];
  assert.deepEqual(ssdIds(series), ['disk0', markup, 'disk1']);
  assert.deepEqual(ssdIds(null), []);
  const { rows } = storageHealthRows(dev(series), entry({ 'ssd/disk0/health': 0 }), NOW);
  assert.deepEqual(rows.map((r) => r.name), ['disk0', markup, 'disk1']);
});
