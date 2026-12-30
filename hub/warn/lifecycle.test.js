// Device state, restart, removal and rule edits (spec 8 and 11).
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, at } from './testkit.js';
import { openConfig } from '../config/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GPU = 'gpu/0/temp';

/** an engine with one active GPU warning on d1 (id returned) */
function withActive(t, opts) {
  const e = setup(t, opts);
  e.run('d1', 0, 30, { [GPU]: 90 });
  const [w] = e.all();
  assert.equal(w.state, 'active');
  return { e, w };
}

test('a device that is not answering is not a warning by itself', (t) => {
  const e = setup(t);
  for (const st of ['connecting', 'unreachable', 'auth_failed', 'unsupported', 'online']) e.engine.status('d1', st);
  assert.deepEqual(e.all(), []);
  assert.deepEqual(e.events, []);
});

test('leaving online turns active warnings into unknown (same record, still open, no end time)', (t) => {
  const { e, w } = withActive(t);
  e.engine.status('d1', 'online');
  assert.equal(e.all()[0].state, 'active');
  e.engine.status('d1', 'unreachable');
  const [u] = e.all();
  assert.equal(u.id, w.id);
  assert.equal(u.state, 'unknown');
  assert.equal(u.endedAt, null);
  assert.equal(u.startedAt, at(0));
  assert.equal(e.store.openWarnings()[0].state, 'unknown');
  assert.deepEqual(e.trail(), [`active#${w.id}`, `unknown#${w.id}`]);
  assert.deepEqual(e.events.at(-1), u);
});

test('every status other than online makes warnings unknown, and repeating it is silent', (t) => {
  for (const st of ['connecting', 'unreachable', 'auth_failed', 'unsupported']) {
    const { e } = withActive(t);
    e.engine.status('d1', st);
    assert.equal(e.all()[0].state, 'unknown', st);
    const n = e.events.length;
    e.engine.status('d1', 'unreachable');
    e.engine.status('d1', 'connecting');
    assert.equal(e.events.length, n, 'already unknown: nothing new to say');
  }
});

test('only the device that left online is affected', (t) => {
  const e = setup(t);
  e.s('a', 0, { 'ssd/x/health': 1 });
  e.s('b', 0, { 'ssd/x/health': 2 });
  e.engine.status('a', 'unreachable');
  assert.deepEqual(e.store.openWarnings().map((w) => `${w.deviceId}:${w.state}`).sort(), ['a:unknown', 'b:active']);
});

test('back online and still true: unknown becomes active again, same record and startedAt, peak can grow', (t) => {
  const { e, w } = withActive(t);
  e.engine.status('d1', 'unreachable');
  e.engine.status('d1', 'connecting');
  e.engine.status('d1', 'online');
  assert.equal(e.all()[0].state, 'unknown', 'online alone resolves nothing: no value yet');
  e.s('d1', 112, { [GPU]: 93 });
  const all = e.all();
  assert.equal(all.length, 1, 'no new record');
  assert.equal(all[0].id, w.id);
  assert.equal(all[0].state, 'active');
  assert.equal(all[0].startedAt, at(0));
  assert.equal(all[0].endedAt, null);
  assert.equal(all[0].peak, 93);
  assert.deepEqual(e.trail(), [`active#${w.id}`, `unknown#${w.id}`, `active#${w.id}`]);
});

test('back online and now false: unknown becomes cleared, endedAt is that measurement time', (t) => {
  const { e, w } = withActive(t);
  e.engine.status('d1', 'unreachable');
  e.engine.status('d1', 'online');
  e.s('d1', 112, { [GPU]: 60 });
  const [c] = e.all();
  assert.equal(c.id, w.id);
  assert.equal(c.state, 'cleared');
  assert.equal(c.endedAt, at(112));
  assert.deepEqual(e.store.openWarnings(), []);
});

test('unknown stays unknown while the value is failed or absent, even with the device online', (t) => {
  const { e } = withActive(t);
  e.engine.status('d1', 'unreachable');
  e.engine.status('d1', 'online');
  e.s('d1', 102, { 'cpu/total/usage': 3 }); // absent
  e.s('d1', 104, {}, [GPU]); // failed
  e.s('d1', 106, { [GPU]: 10 }, [GPU]); // failed wins
  assert.equal(e.all()[0].state, 'unknown');
  e.s('d1', 108, { [GPU]: 10 });
  assert.equal(e.all()[0].state, 'cleared');
});

test('a sample itself proves the device answered: it resolves unknown even without an online status event', (t) => {
  const { e } = withActive(t);
  e.engine.status('d1', 'unreachable');
  e.s('d1', 100, { [GPU]: 92 });
  assert.equal(e.all()[0].state, 'active');
});

test('a slow value resolves its own unknown warning only when it is measured', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'disk/X/usedPct': 95, [GPU]: 40 });
  e.engine.status('d1', 'unreachable');
  e.engine.status('d1', 'online');
  e.s('d1', 22, { [GPU]: 40 });
  e.s('d1', 24, { [GPU]: 40 });
  assert.equal(e.all()[0].state, 'unknown');
  e.s('d1', 60, { 'disk/X/usedPct': 96 });
  assert.equal(e.all()[0].state, 'active');
});

test('a not-yet-active condition is dropped when the device leaves online (unobserved time does not count)', (t) => {
  const e = setup(t);
  e.run('d1', 0, 20, { [GPU]: 90 }); // pending, 20 of 30 s
  e.engine.status('d1', 'unreachable');
  e.engine.status('d1', 'online');
  e.run('d1', 302, 320, { [GPU]: 90 }); // 18 s of a NEW run
  assert.deepEqual(e.all(), []);
  e.s('d1', 332, { [GPU]: 90 });
  assert.equal(e.all()[0].startedAt, at(302), 'the run started after the gap');
});

// ------------------------------------------------------------------ restart

test('hub start: warnings the store lists as active begin as unknown (real file, reopened)', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  e.run('d2', 0, 4, { 'ssd/x/health': 2 });
  const before = e.all();
  assert.equal(before.length, 2);
  assert.ok(before.every((w) => w.state === 'active'));

  // the hub stops and starts again on the same file
  e.reopenStore();
  e.events.length = 0;
  e.makeEngine();
  const after = e.all();
  assert.deepEqual(after.map((w) => w.state), ['unknown', 'unknown']);
  assert.deepEqual(after.map((w) => [w.id, w.startedAt, w.endedAt, w.peak]), before.map((w) => [w.id, w.startedAt, w.endedAt, w.peak]));
  assert.equal(e.engine.openWarnings().length, 2);
  assert.deepEqual(e.engine.openCount(), { total: 2, active: 0, unknown: 2 });
});

test('after a restart the unknown warning resolves like any other: still true -> active, same record', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  const [w] = e.all();
  e.reopenStore();
  e.events.length = 0;
  e.makeEngine();
  e.engine.status('d1', 'connecting');
  e.engine.status('d1', 'online');
  e.s('d1', 106, { [GPU]: 91 });
  const all = e.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, w.id);
  assert.equal(all[0].state, 'active');
  assert.equal(all[0].startedAt, at(0));
  assert.equal(all[0].peak, 91);
  assert.deepEqual(e.trail(), [`active#${w.id}`], 'the engine started after the restart: only its own event');
});

test('after a restart the unknown warning resolves: false -> cleared', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  e.reopenStore();
  e.makeEngine();
  e.s('d1', 106, { [GPU]: 20 });
  const [w] = e.all();
  assert.equal(w.state, 'cleared');
  assert.equal(w.endedAt, at(106));
});

test('warnings that were already cleared stay cleared across a restart, unknown ones stay unknown (idempotent)', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'ssd/a/health': 1 });
  e.s('d1', 2, { 'ssd/a/health': 0 }); // cleared
  e.s('d1', 4, { 'ssd/b/health': 2 }); // active
  e.reopenStore();
  e.makeEngine();
  assert.deepEqual(e.all().map((w) => w.state), ['cleared', 'unknown']);
  e.reopenStore();
  e.makeEngine();
  assert.deepEqual(e.all().map((w) => w.state), ['cleared', 'unknown']);
  assert.equal(e.all()[0].endedAt, at(2));
});

test('a restart does not invent time: an unknown warning does not clear just because the hub was away', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'ssd/a/health': 1 });
  e.reopenStore();
  e.clock.t = at(86_400);
  e.makeEngine();
  e.s('d1', 86_400, { 'cpu/total/usage': 5 });
  assert.equal(e.all()[0].state, 'unknown');
});

test('two open records for the same key (damaged log) are reduced to the newest one', (t) => {
  const e = setup(t);
  e.engine.dispose();
  const a = e.store.addWarning({ deviceId: 'd1', ruleId: 'ssd-health', series: 'ssd/a/health', startedAt: at(1), peak: 1 });
  const b = e.store.addWarning({ deviceId: 'd1', ruleId: 'ssd-health', series: 'ssd/a/health', startedAt: at(5), peak: 2 });
  e.clock.t = at(10);
  e.makeEngine();
  const all = e.all();
  assert.equal(all.find((w) => w.id === a.id).state, 'cleared');
  assert.equal(all.find((w) => w.id === b.id).state, 'unknown');
  assert.equal(e.engine.openWarnings().length, 1);
});

test('warnings of devices listed as removed at start are closed, not made unknown', (t) => {
  const e = setup(t);
  e.engine.dispose();
  e.store.addWarning({ deviceId: 'gone', ruleId: 'ssd-health', series: 'ssd/a/health', startedAt: at(1), peak: 1 });
  e.clock.t = at(50);
  e.makeEngine({ removedDeviceIds: ['gone'] });
  const [w] = e.all();
  assert.equal(w.state, 'cleared');
  assert.equal(w.endedAt, at(50));
  assert.deepEqual(e.engine.openWarnings(), []);
});

// ------------------------------------------------------------------ removal

test('removing a device closes its active and unknown warnings as cleared at the removal time and drops them from the count', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  e.s('d1', 31, { 'ssd/a/health': 1 });
  e.engine.status('d1', 'unreachable'); // both unknown
  e.s('d2', 0, { 'ssd/a/health': 1 }); // another device, stays
  e.run('d1', 0, 0, {}); // no-op
  assert.equal(e.engine.openCount().total, 3);
  e.events.length = 0;
  e.engine.removeDevice('d1', at(40));
  const d1 = e.all().filter((w) => w.deviceId === 'd1');
  assert.equal(d1.length, 2);
  assert.ok(d1.every((w) => w.state === 'cleared' && w.endedAt === at(40)));
  assert.equal(e.events.length, 2);
  assert.ok(e.events.every((w) => w.state === 'cleared' && w.endedAt === at(40) && w.deviceId === 'd1'));
  assert.deepEqual(e.engine.openCount(), { total: 1, active: 1, unknown: 0 });
  assert.deepEqual(e.engine.openWarnings().map((w) => w.deviceId), ['d2']);
  // the past list still has them
  assert.equal(e.store.warningsSince(0).filter((w) => w.deviceId === 'd1').length, 2);
});

test('removal also closes an active (not unknown) warning, and the closing keeps the peak', (t) => {
  const { e } = withActive(t);
  e.s('d1', 32, { [GPU]: 90.5 });
  e.engine.removeDevice('d1', at(40));
  const [w] = e.all();
  assert.equal(w.state, 'cleared');
  assert.equal(w.peak, 90.5);
});

test('removal drops a pending condition too, and nothing further is evaluated for the removed device', (t) => {
  const e = setup(t);
  e.run('d1', 0, 20, { [GPU]: 90 }); // pending
  e.engine.removeDevice('d1', at(22));
  e.run('d1', 24, 200, { [GPU]: 99, 'ssd/a/health': 2 });
  e.engine.status('d1', 'online');
  e.engine.status('d1', 'unreachable');
  assert.deepEqual(e.all(), []);
  assert.deepEqual(e.events, []);
});

test('removing a device that has no warnings, or was never seen, is fine; removing twice is fine', (t) => {
  const e = setup(t);
  e.engine.removeDevice('nobody', at(1));
  e.engine.removeDevice('nobody', at(2));
  assert.deepEqual(e.events, []);
});

test('a device added again after removal is evaluated again, from scratch', (t) => {
  const { e } = withActive(t);
  e.engine.removeDevice('d1', at(40));
  e.engine.restoreDevice('d1');
  e.run('d1', 100, 130, { [GPU]: 90 });
  const all = e.all();
  assert.equal(all.length, 2);
  assert.equal(all[0].state, 'cleared');
  assert.equal(all[1].state, 'active');
  assert.equal(all[1].startedAt, at(100));
});

test('removal does not touch other devices that share a rule and value name', (t) => {
  const e = setup(t);
  e.s('a', 0, { 'ssd/x/health': 1 });
  e.s('b', 0, { 'ssd/x/health': 1 });
  e.engine.removeDevice('a', at(5));
  e.s('b', 6, { 'ssd/x/health': 2 });
  assert.equal(e.engine.openWarnings().length, 1);
  assert.equal(e.engine.openWarnings()[0].peak, 2);
});

// ------------------------------------------------------------------ open list

test('openWarnings / openCount: active and unknown, optionally for one device, never removed devices', (t) => {
  const e = setup(t);
  e.s('a', 0, { 'ssd/x/health': 1, 'disk/V/usedPct': 95 });
  e.s('b', 0, { 'ssd/x/health': 2 });
  e.s('b', 2, { 'ssd/x/health': 0 }); // cleared: not open
  e.engine.status('a', 'unreachable');
  assert.equal(e.engine.openWarnings().length, 2);
  assert.deepEqual(e.engine.openCount(), { total: 2, active: 0, unknown: 2 });
  assert.equal(e.engine.openWarnings('a').length, 2);
  assert.equal(e.engine.openWarnings('b').length, 0);
  assert.ok(e.engine.openWarnings().every((w) => w.state === 'unknown' || w.state === 'active'));
  e.engine.removeDevice('a', at(6));
  assert.equal(e.engine.openCount().total, 0);
});

// ------------------------------------------------------------------ rule edits

test('a threshold edit applies to later samples; an open warning is re-evaluated with the new threshold', (t) => {
  const { e, w } = withActive(t);
  assert.equal(e.all()[0].state, 'active'); // 90 >= 85
  e.config.edit('gpu-temp', { threshold: 95 });
  assert.equal(e.all()[0].state, 'active', 'edit alone changes nothing until a sample arrives');
  e.s('d1', 40, { [GPU]: 90 }); // 90 < 95 now false
  const [c] = e.all();
  assert.equal(c.id, w.id);
  assert.equal(c.state, 'cleared');
  assert.equal(c.endedAt, at(40));
});

test('a threshold edit that makes an open warning still true keeps it open and keeps its peak', (t) => {
  const { e } = withActive(t);
  e.config.edit('gpu-temp', { threshold: 80 });
  e.s('d1', 40, { [GPU]: 82 });
  assert.equal(e.all()[0].state, 'active');
  assert.equal(e.all()[0].peak, 90);
});

test('sustainSec 0: a raised threshold ends an open warning at the next sample, also inside the margin', (t) => {
  const e = setup(t);
  const DISK = 'disk/Macintosh HD/usedPct';
  e.s('d1', 0, { [DISK]: 95 });
  e.config.edit('disk-full', { threshold: 96 });
  e.s('d1', 60, { [DISK]: 95 });
  assert.equal(e.all()[0].state, 'cleared');
});

test('sustainSec 0: after a threshold edit the margin counts from the new threshold', (t) => {
  const e = setup(t);
  const DISK = 'disk/Macintosh HD/usedPct';
  e.s('d1', 0, { [DISK]: 95 });
  e.config.edit('disk-full', { threshold: 80 });
  e.s('d1', 60, { [DISK]: 95 });
  e.s('d1', 120, { [DISK]: 79 });
  assert.equal(e.all()[0].state, 'active');
  e.s('d1', 180, { [DISK]: 77 });
  assert.equal(e.all()[0].state, 'cleared');
});

test('sustainSec 0: a warning that could not be written is not started later by a value below the threshold', (t) => {
  const e = setup(t);
  const DISK = 'disk/Macintosh HD/usedPct';
  const add = e.store.addWarning;
  e.store.addWarning = () => { throw new Error('disk error'); };
  assert.throws(() => e.s('d1', 0, { [DISK]: 90 }), /disk error/);
  e.store.addWarning = add;
  e.s('d1', 60, { [DISK]: 89 });
  assert.equal(e.all().length, 0);
});

test('sustainSec 0: after a restart a value just below the threshold leaves the warning open', (t) => {
  const e = setup(t);
  const DISK = 'disk/Macintosh HD/usedPct';
  e.s('d1', 0, { [DISK]: 95 });
  e.reopenStore();
  e.makeEngine();
  e.s('d1', 60, { [DISK]: 89 });
  assert.equal(e.all()[0].state, 'active', 'measured again, so no longer unknown');
  e.s('d1', 120, { [DISK]: 87 });
  assert.equal(e.store.openWarnings().length, 0);
});

test('a lowered threshold starts a warning on a value that was fine before', (t) => {
  const e = setup(t);
  e.run('d1', 0, 100, { [GPU]: 80 });
  assert.deepEqual(e.all(), []);
  e.config.edit('gpu-temp', { threshold: 75 });
  e.run('d1', 102, 132, { [GPU]: 80 });
  assert.equal(e.all()[0].startedAt, at(102));
});

test('a sustain edit applies to a pending run on the next sample; it does not touch open warnings', (t) => {
  const e = setup(t);
  e.run('d1', 0, 20, { [GPU]: 90 }); // pending 20 s of 30
  e.config.edit('gpu-temp', { sustainSec: 10 });
  e.s('d1', 22, { [GPU]: 90 });
  const [w] = e.all();
  assert.equal(w.state, 'active');
  assert.equal(w.startedAt, at(0));
  e.config.edit('gpu-temp', { sustainSec: 600 });
  e.s('d1', 24, { [GPU]: 90 });
  assert.equal(e.all()[0].state, 'active', 'sustain only decides when a warning starts');
});

test('a raised sustain makes a pending run wait longer', (t) => {
  const e = setup(t);
  e.run('d1', 0, 20, { [GPU]: 90 });
  e.config.edit('gpu-temp', { sustainSec: 100 });
  e.run('d1', 22, 90, { [GPU]: 90 });
  assert.deepEqual(e.all(), []);
  e.s('d1', 100, { [GPU]: 90 });
  assert.equal(e.all().length, 1);
});

test('the engine follows the real config: settings change -> new thresholds (temporary settings file)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetdash-t7cfg-'));
  const config = openConfig({ path: path.join(dir, 'settings.json'), hostNames: () => ['d1'], selfDeviceId: 'm02', now: () => at(0) });
  t.after(() => {
    config.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const e = setup(t, { config });
  e.run('d1', 0, 30, { [GPU]: 90 });
  assert.equal(e.all()[0].state, 'active');
  config.setSetting('rule.gpu-temp.threshold', '92');
  e.s('d1', 32, { [GPU]: 90 });
  assert.equal(e.all()[0].state, 'cleared');
  config.setSetting('rule.gpu-temp.sustainSec', '0');
  config.setSetting('rule.gpu-temp.threshold', '85');
  e.s('d1', 34, { [GPU]: 90 });
  assert.equal(e.all().length, 2);
  assert.equal(e.all()[1].state, 'active');
});

test('dispose unsubscribes from the config', (t) => {
  const e = setup(t);
  assert.equal(e.config.listenerCount(), 1);
  e.engine.dispose();
  assert.equal(e.config.listenerCount(), 0);
});
