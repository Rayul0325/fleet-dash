import { test } from 'node:test';
import assert from 'node:assert/strict';
import { legendFlag, lastGoodText, displayState, barFraction } from './legend.js';

const v = (state, value = null, lastGoodAt = null) => ({ state, value, lastGoodAt });

test('the three value states give three different flags; ok has none', () => {
  const ok = legendFlag(v('ok', 0), 0);
  const unsupported = legendFlag(v('unsupported'), 0);
  const failed = legendFlag(v('failed', 12), 0);
  assert.equal(ok.flagText, null);
  assert.equal(unsupported.flagText, '측정 불가');
  assert.match(failed.flagText, /^읽기 실패/);
  assert.notEqual(unsupported.icon, failed.icon, 'distinguishable by shape, not only by text');
  assert.equal(failed.valueText, null, 'a failed read keeps showing its last number (dimmed by the caller)');
  assert.equal(unsupported.valueText, '', 'unsupported shows no number at all, never 0');
});

test('never-connected and pending flags', () => {
  assert.equal(legendFlag(v('never'), 0).flagText, '아직 연결된 적 없음');
  assert.equal(legendFlag(v('pending'), 0).flagText, '읽는 중…');
});

test('failed flag includes the time of the last good read', () => {
  const at = new Date(2026, 11, 5, 12, 3).getTime();
  const now = new Date(2026, 11, 5, 12, 10).getTime();
  assert.equal(legendFlag(v('failed', 5, at), now).flagText, '읽기 실패 · 12:03 마지막 정상');
  assert.equal(lastGoodText(null, now), null);
  const yesterday = new Date(2026, 11, 4, 23, 50).getTime();
  assert.match(lastGoodText(yesterday, now), /12월 4일 23:50/);
});

test('the unsupported-kind state of a computer has its own words (T16)', () => {
  const f = legendFlag(v('kind'), 0);
  assert.equal(f.flagText, '지원하지 않는 종류');
  assert.equal(f.valueText, '');
  assert.notEqual(f.flagText, legendFlag(v('never'), 0).flagText);
  assert.notEqual(f.flagText, legendFlag(v('unsupported'), 0).flagText);
});

test('a row of a device that is not online says so instead of presenting its last number as current', () => {
  const away = { text: '응답 없음 · 마지막 응답 5분 전' };
  const f = legendFlag(v('ok', 87), 0, away);
  assert.equal(f.flagText, '응답 없음 · 마지막 응답 5분 전');
  assert.equal(f.icon, 'ring');
  assert.equal(f.valueText, null, 'the number stays (dimmed by the caller), it is not erased or turned into 0');
  assert.equal(legendFlag(v('ok', 87), 0, null).flagText, null, 'online: no flag');
  assert.match(legendFlag(v('failed', 5, 1), 0, away).flagText, /^응답 없음/, 'the device-level reason wins over a value-level one');
  // a value that has no number keeps its own words
  assert.equal(legendFlag(v('unsupported'), 0, away).flagText, '측정 불가');
  assert.equal(legendFlag(v('never'), 0, away).flagText, '아직 연결된 적 없음');
});

test('displayState: an away row is styled by the away mark alone', () => {
  const away = { text: 'x' };
  assert.equal(displayState(v('ok', 1), away), 'away');
  assert.equal(displayState(v('failed', 1), away), 'away');
  assert.equal(displayState(v('failed', 1), null), 'failed');
  assert.equal(displayState(v('unsupported'), away), 'unsupported');
});

test('barFraction: no number means no bar, a real zero is a bar of length 0', () => {
  assert.equal(barFraction(null, 100), null, 'failed without a previous number, pending, unsupported');
  assert.equal(barFraction(NaN, 100), null);
  assert.equal(barFraction(0, 100), 0, 'a real 0 is drawn (with its stub)');
  assert.equal(barFraction(50, 100), 0.5);
  assert.equal(barFraction(250, 100), 1, 'clamped');
  assert.equal(barFraction(-3, 100), 0);
  assert.equal(barFraction(5, 0), null, 'no scale, no bar');
});

test('away tooltip follows the device status and whether a number is shown', () => {
  const t = (kind, value) => legendFlag(value, 0, { text: 'x', kind }).flagTitle;
  // a number is shown: it is the last number received, not the current one
  assert.equal(t('unreachable', v('ok', 5)), '지금 값이 아닙니다. 기기가 응답하지 않아 마지막으로 받은 값입니다');
  assert.equal(t('auth_failed', v('ok', 5)), '지금 값이 아닙니다. 기기가 접속을 거부해 마지막으로 받은 값입니다');
  assert.equal(t('connecting', v('failed', 5, 1)), '지금 값이 아닙니다. 기기에 연결하는 중이라 마지막으로 받은 값입니다');
  // no number: nothing is claimed about a last value, and a connecting device is not "not answering"
  assert.equal(t('connecting', v('pending')), '기기에 연결하는 중이라 아직 받은 값이 없습니다');
  assert.equal(t('unreachable', v('failed', null)), '받은 값이 없습니다');
  assert.equal(t('auth_failed', v('pending')), '받은 값이 없습니다');
  assert.ok(!/응답하지 않/.test(t('connecting', v('ok', 5))), 'connecting never says the device is not answering');
});
