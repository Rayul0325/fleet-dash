import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import { open } from './testkit.js';

const onDisk = (path, id) => JSON.parse(readFileSync(path, 'utf8')).devices.find((d) => d.id === id);

test('throttle: a runtime update does not rewrite the file before the interval, and does after it', (t) => {
  const { cfg, path, clock } = open(t);
  const before = readFileSync(path, 'utf8');
  cfg.updateRuntime('m01', { lastSeenAt: 111 });
  clock.advance(2_000);
  cfg.updateRuntime('m01', { lastSeenAt: 222 });
  clock.advance(30_000);
  cfg.updateRuntime('m01', { lastSeenAt: 333 });
  assert.equal(readFileSync(path, 'utf8'), before, 'file untouched inside the 60 s interval');
  assert.equal(cfg.getDevice('m01').lastSeenAt, 333, 'memory is always current');
  clock.advance(28_000); // 60 s since the file was last written
  cfg.updateRuntime('m01', { lastSeenAt: 444 });
  assert.equal(onDisk(path, 'm01').lastSeenAt, 444, 'written once the interval has passed');
  const afterWrite = readFileSync(path, 'utf8');
  clock.advance(2_000);
  cfg.updateRuntime('m01', { lastSeenAt: 555 });
  assert.equal(readFileSync(path, 'utf8'), afterWrite, 'and throttled again after that write');
});

test('throttle: an explicit flush writes right away', (t) => {
  const { cfg, path } = open(t);
  cfg.updateRuntime('m01', { lastSeenAt: 999, series: ['cpu/total/usage'] });
  assert.equal(onDisk(path, 'm01').lastSeenAt, null);
  cfg.flush();
  assert.equal(onDisk(path, 'm01').lastSeenAt, 999);
  assert.deepEqual(onDisk(path, 'm01').series, ['cpu/total/usage']);
});

test('throttle: close() flushes pending runtime data', (t) => {
  const { cfg, path } = open(t);
  cfg.updateRuntime('m01', { lastSeenAt: 777 });
  assert.equal(onDisk(path, 'm01').lastSeenAt, null);
  cfg.close();
  assert.equal(onDisk(path, 'm01').lastSeenAt, 777);
});

test('throttle: flush with nothing pending does not write', (t) => {
  let writes = 0;
  const fsOps = { ...fs, renameSync: (a, b) => { writes++; return fs.renameSync(a, b); } };
  const { cfg } = open(t, { fs: fsOps });
  writes = 0;
  cfg.flush();
  cfg.updateRuntime('m01', { lastSeenAt: 5 });
  cfg.flush();
  cfg.flush();
  assert.equal(writes, 1);
});

test('throttle: an update that changes nothing is not pending work', (t) => {
  let writes = 0;
  const fsOps = { ...fs, renameSync: (a, b) => { writes++; return fs.renameSync(a, b); } };
  const { cfg } = open(t, { fs: fsOps });
  writes = 0;
  cfg.updateRuntime('m01', { kind: 'unknown', lastSeenAt: null, series: null });
  cfg.flush();
  assert.equal(writes, 0);
});

test('throttle: a pending update is written by a timer when no further update arrives; the interval is a parameter', (t) => {
  const { cfg, path, timers, clock } = open(t, { flushIntervalMs: 5_000 });
  cfg.updateRuntime('m01', { lastSeenAt: 31 });
  assert.equal(timers.pending.size, 1);
  assert.equal([...timers.pending.values()][0].ms, 5_000, 'scheduled for the rest of the interval');
  assert.equal(onDisk(path, 'm01').lastSeenAt, null);
  clock.advance(5_000);
  timers.fire();
  assert.equal(onDisk(path, 'm01').lastSeenAt, 31);
  assert.equal(timers.pending.size, 0);
});

test('throttle: more updates while a timer is pending do not pile up timers; close cancels it', (t) => {
  const { cfg, timers } = open(t);
  cfg.updateRuntime('m01', { lastSeenAt: 1 });
  cfg.updateRuntime('m01', { lastSeenAt: 2 });
  cfg.updateRuntime('m03', { lastSeenAt: 3 });
  assert.equal(timers.pending.size, 1);
  cfg.close();
  assert.equal(timers.pending.size, 0);
});

test('throttle: a structural change writes everything, including pending runtime data, and clears the pending state', (t) => {
  const { cfg, path, timers } = open(t);
  cfg.updateRuntime('m01', { lastSeenAt: 4242 });
  cfg.patchDevice('m03', { displayName: 'x' });
  assert.equal(onDisk(path, 'm01').lastSeenAt, 4242);
  assert.equal(timers.pending.size, 0);
});

test('throttle: a failed background write is reported through onError and retried, never thrown into the caller', (t) => {
  let fail = false;
  const fsOps = { ...fs, renameSync: (a, b) => { if (fail) throw new Error('EIO simulated'); return fs.renameSync(a, b); } };
  const { cfg, path, clock, errors } = open(t, { fs: fsOps });
  cfg.updateRuntime('m01', { lastSeenAt: 1 });
  fail = true;
  clock.advance(60_000);
  cfg.updateRuntime('m01', { lastSeenAt: 2 }); // interval elapsed -> tries to persist -> fails quietly
  assert.equal(errors.length, 1);
  assert.equal(cfg.getDevice('m01').lastSeenAt, 2);
  fail = false;
  clock.advance(2_000);
  cfg.updateRuntime('m01', { lastSeenAt: 3 });
  assert.equal(errors.length, 1, 'no retry (and no error spam) before another full interval has passed');
  clock.advance(60_000);
  cfg.updateRuntime('m01', { lastSeenAt: 4 });
  assert.equal(onDisk(path, 'm01').lastSeenAt, 4, 'the next update after the interval retries and succeeds');
});

test('throttle: flush() on a failing disk throws so the caller knows', (t) => {
  let fail = false;
  const fsOps = { ...fs, renameSync: (a, b) => { if (fail) throw new Error('EIO simulated'); return fs.renameSync(a, b); } };
  const { cfg } = open(t, { fs: fsOps });
  cfg.updateRuntime('m01', { lastSeenAt: 1 });
  fail = true;
  assert.throws(() => cfg.flush(), /저장/);
  fail = false;
  cfg.flush();
});
