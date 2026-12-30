import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uptimeView } from './uptime.js';

const info = (state, value = null) => ({ state, value, lastGoodAt: null });

test('uptimeView: an online device with a good value shows it plainly', () => {
  assert.deepEqual(uptimeView(true, info('ok', 90061)), { state: 'ok', text: '켜진 지 1일 1시간', flag: '' });
});

test('uptimeView: a failed read shows the last value dimmed with the 읽기 실패 mark, never a fresh number', () => {
  assert.deepEqual(uptimeView(true, info('failed', 3600)), { state: 'failed', text: '켜진 지 1시간', flag: '읽기 실패' });
  const none = uptimeView(true, info('failed', null));
  assert.equal(none.state, 'failed');
  assert.equal(none.flag, '읽기 실패');
  assert.ok(!/\d/.test(none.text), 'no number when there is none: not 0, not "0초"');
});

test('uptimeView: a device that is not online does not present an uptime as current', () => {
  for (const i of [info('ok', 5000), info('failed', 5000), info('failed', null), info('pending')]) {
    assert.deepEqual(uptimeView(false, i), { state: 'hidden', text: '', flag: '' });
  }
});

test('uptimeView: nothing to say when the device does not report an uptime or has not yet', () => {
  for (const s of ['unsupported', 'never', 'pending']) assert.equal(uptimeView(true, info(s)).state, 'hidden');
});

test('uptimeView: a zero uptime is a real value; an unusable number is hidden, not zero', () => {
  assert.equal(uptimeView(true, info('ok', 0)).text, '켜진 지 0초');
  assert.equal(uptimeView(true, info('ok', NaN)).state, 'hidden');
  assert.equal(uptimeView(true, info('ok', -5)).state, 'hidden');
});
