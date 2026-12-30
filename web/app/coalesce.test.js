import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coalesce } from './coalesce.js';

/** A run function whose every call waits until the test finishes it. */
function manual() {
  const calls = [];
  const run = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
  return { run, calls };
}
const tick = () => new Promise((r) => setImmediate(r));

test('coalesce: a request while idle starts a run and returns its result', async () => {
  const m = manual();
  const request = coalesce(m.run);
  const p = request();
  assert.equal(m.calls.length, 1);
  m.calls[0].resolve('a');
  assert.equal(await p, 'a');
  await tick();
  assert.equal(m.calls.length, 1, 'nothing else was asked for');
});

test('coalesce: requests made while a run is in flight cause exactly one more run after it', async () => {
  const m = manual();
  const request = coalesce(m.run);
  const first = request();
  const second = request();
  const third = request();
  const fourth = request();
  assert.equal(m.calls.length, 1, 'no second run while the first is in flight');
  m.calls[0].resolve('old');
  assert.equal(await first, 'old', 'the first caller gets the first run');
  await tick();
  assert.equal(m.calls.length, 2, 'exactly one follow-up run, not one per request');
  m.calls[1].resolve('new');
  assert.deepEqual(await Promise.all([second, third, fourth]), ['new', 'new', 'new'], 'later callers get the run that started after them');
  await tick();
  assert.equal(m.calls.length, 2);
});

test('coalesce: a request during the follow-up run asks for yet another run; idle again afterwards', async () => {
  const m = manual();
  const request = coalesce(m.run);
  request();
  request();
  m.calls[0].resolve(1);
  await tick();
  assert.equal(m.calls.length, 2);
  const late = request();
  assert.equal(m.calls.length, 2, 'still one run at a time');
  m.calls[1].resolve(2);
  await tick();
  assert.equal(m.calls.length, 3);
  m.calls[2].resolve(3);
  assert.equal(await late, 3);
  await tick();
  const again = request();
  assert.equal(m.calls.length, 4, 'idle: a new request runs at once');
  m.calls[3].resolve(4);
  assert.equal(await again, 4);
});

test('coalesce: a failing run still lets the follow-up happen, and later requests work', async () => {
  const m = manual();
  const request = coalesce(m.run);
  const first = request();
  const second = request();
  m.calls[0].reject(new Error('boom'));
  await assert.rejects(first, /boom/);
  await tick();
  assert.equal(m.calls.length, 2);
  m.calls[1].resolve('ok');
  assert.equal(await second, 'ok');
  const third = request();
  assert.equal(m.calls.length, 3);
  m.calls[2].resolve('again');
  assert.equal(await third, 'again');
});
