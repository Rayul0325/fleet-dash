// Rule evaluation (spec 8): sustain time, clearing, peak, wildcard, values that are not numbers,
// slow values and the event rate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, at, fakeConfig } from './testkit.js';

const GPU = 'gpu/0/temp';

test('a spike shorter than sustainSec creates no warning', (t) => {
  const e = setup(t);
  e.run('d1', 0, 28, { [GPU]: 90 }); // 30 s rule, held 28 s
  e.s('d1', 30, { [GPU]: 60 });
  e.run('d1', 32, 100, { [GPU]: 60 });
  assert.deepEqual(e.all(), []);
  assert.deepEqual(e.events, []);
});

test('reaching sustainSec creates exactly one active record, startedAt = first sample of the run', (t) => {
  const e = setup(t);
  e.run('d1', 10, 28, { [GPU]: 88 });
  assert.deepEqual(e.all(), [], 'not yet: 18 s held');
  e.s('d1', 30, { [GPU]: 88 }); // 20 s held
  assert.deepEqual(e.all(), []);
  e.run('d1', 32, 40, { [GPU]: 88 }); // t=40 is exactly 30 s after t=10
  const all = e.all();
  assert.equal(all.length, 1);
  assert.deepEqual(all[0], {
    id: all[0].id, deviceId: 'd1', ruleId: 'gpu-temp', series: GPU,
    state: 'active', startedAt: at(10), endedAt: null, peak: 88,
  });
  assert.equal(e.events.length, 1);
  assert.deepEqual(e.events[0], all[0], 'the event carries the full record');
  // more hot samples: still one record
  e.run('d1', 42, 200, { [GPU]: 88 });
  assert.equal(e.all().length, 1);
});

test('the sustain boundary is inclusive: held exactly sustainSec seconds activates, one tick less does not', (t) => {
  const e = setup(t);
  e.s('d1', 0, { [GPU]: 90 });
  e.s('d1', 29.999, { [GPU]: 90 });
  assert.equal(e.all().length, 0);
  e.s('d1', 30, { [GPU]: 90 });
  assert.equal(e.all().length, 1);
});

test('sustainSec 0 activates on the first sample where the condition holds', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'disk/Macintosh HD/usedPct': 89.9 });
  assert.equal(e.all().length, 0);
  e.s('d1', 2, { 'disk/Macintosh HD/usedPct': 90 }); // >= is inclusive
  const [w] = e.all();
  assert.equal(w.state, 'active');
  assert.equal(w.startedAt, at(2));
  assert.equal(w.ruleId, 'disk-full');
});

test('it clears on the first sample where the condition is false: endedAt is that sample time', (t) => {
  const e = setup(t);
  e.run('d1', 0, 40, { [GPU]: 90 });
  e.run('d1', 42, 50, { [GPU]: 85 }); // 85 >= 85 still true
  e.s('d1', 52, { [GPU]: 84.9 });
  const [w] = e.all();
  assert.equal(w.state, 'cleared');
  assert.equal(w.endedAt, at(52));
  assert.equal(w.startedAt, at(0));
  assert.deepEqual(e.store.openWarnings(), []);
  assert.deepEqual(e.trail(), [`active#${w.id}`, `cleared#${w.id}`]);
  assert.deepEqual(e.events.at(-1), w);
});

test('a false sample inside the pending window restarts the run; startedAt is the new run start', (t) => {
  const e = setup(t);
  e.run('d1', 0, 20, { [GPU]: 90 });
  e.s('d1', 22, { [GPU]: 70 }); // observed false: pending run is gone
  e.run('d1', 24, 50, { [GPU]: 90 }); // 26 s: not enough
  assert.equal(e.all().length, 0, 'time before the false sample does not count');
  e.s('d1', 54, { [GPU]: 90 });
  const [w] = e.all();
  assert.equal(w.startedAt, at(24));
});

test('at most one open warning per (device, rule, value); a later run after clearing is a new record', (t) => {
  const e = setup(t);
  e.run('d1', 0, 60, { 'ram/main/usedPct': 95 }); // ram-full: 60 s
  e.run('d1', 62, 100, { 'ram/main/usedPct': 96 });
  assert.equal(e.all().length, 1);
  e.s('d1', 102, { 'ram/main/usedPct': 50 });
  e.run('d1', 104, 200, { 'ram/main/usedPct': 95 });
  const all = e.all();
  assert.equal(all.length, 2);
  assert.equal(all[0].state, 'cleared');
  assert.equal(all[1].state, 'active');
  assert.notEqual(all[0].id, all[1].id);
  assert.equal(e.store.openWarnings().length, 1);
});

test('the same rule on two devices is evaluated separately', (t) => {
  const e = setup(t);
  e.s('a', 0, { 'disk/X/usedPct': 95 });
  e.s('b', 0, { 'disk/X/usedPct': 10 });
  assert.deepEqual(e.all().map((w) => w.deviceId), ['a']);
  e.s('b', 2, { 'disk/X/usedPct': 99 });
  assert.deepEqual(e.all().map((w) => w.deviceId).sort(), ['a', 'b']);
  e.s('a', 4, { 'disk/X/usedPct': 10 });
  assert.deepEqual(e.store.openWarnings().map((w) => w.deviceId), ['b']);
});

test('peak is the highest value seen while open (>=) and is stored', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 86 }); // activates at 30
  e.s('d1', 32, { [GPU]: 91 });
  e.s('d1', 34, { [GPU]: 88 });
  assert.equal(e.all()[0].peak, 91);
  e.s('d1', 36, { [GPU]: 80 });
  const [w] = e.all();
  assert.equal(w.state, 'cleared');
  assert.equal(w.peak, 91);
});

test('peak also covers the values of the pending run (startedAt is that run start)', (t) => {
  const e = setup(t);
  e.s('d1', 0, { [GPU]: 99 });
  e.run('d1', 2, 30, { [GPU]: 86 });
  assert.equal(e.all()[0].peak, 99);
});

test('a peak that grows by less than a step is kept in memory, written exactly when the warning clears', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 86 });
  e.s('d1', 32, { [GPU]: 86.4 });
  assert.equal(e.events.length, 1, 'no event for +0.4');
  e.s('d1', 34, { [GPU]: 50 });
  assert.equal(e.all()[0].peak, 86.4);
  assert.equal(e.events.at(-1).peak, 86.4);
});

test('a peak that grows meaningfully is announced and stored', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 86 });
  e.s('d1', 32, { [GPU]: 90 });
  assert.equal(e.events.length, 2);
  assert.equal(e.events[1].state, 'active');
  assert.equal(e.events[1].peak, 90);
  assert.equal(e.all()[0].peak, 90, 'stored');
});

test('the peakStep option changes what "meaningful" means', (t) => {
  const e = setup(t, { engine: { peakStep: 0.1 } });
  e.run('d1', 0, 30, { [GPU]: 86 });
  e.s('d1', 32, { [GPU]: 86.2 });
  assert.equal(e.events.length, 2);
});

test('!= rule (SSD health): any value other than the threshold starts at once, peak = farthest from the threshold', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'ssd/disk0/health': 0 });
  assert.equal(e.all().length, 0, '0 = healthy');
  e.s('d1', 60, { 'ssd/disk0/health': 1 });
  let [w] = e.all();
  assert.equal(w.ruleId, 'ssd-health');
  assert.equal(w.state, 'active');
  assert.equal(w.startedAt, at(60));
  assert.equal(w.peak, 1);
  e.s('d1', 120, { 'ssd/disk0/health': 2 });
  [w] = e.all();
  assert.equal(w.peak, 2);
  e.s('d1', 180, { 'ssd/disk0/health': 1 });
  assert.equal(e.all()[0].peak, 2, 'peak does not fall back');
  e.s('d1', 240, { 'ssd/disk0/health': 0 });
  assert.equal(e.all()[0].state, 'cleared');
  assert.equal(e.all()[0].endedAt, at(240));
});

test('!= peak is the value farthest from the threshold, in either direction', (t) => {
  const cfg = fakeConfig([{ id: 'ssd-health', target: 'ssd/*/health', op: '!=', threshold: 5, sustainSec: 0 }]);
  const e = setup(t, { config: cfg });
  e.s('d1', 0, { 'ssd/a/health': 4 }); // distance 1
  e.s('d1', 2, { 'ssd/a/health': 9 }); // distance 4
  e.s('d1', 4, { 'ssd/a/health': 0 }); // distance 5 (the other way)
  e.s('d1', 6, { 'ssd/a/health': 6 }); // distance 1
  assert.equal(e.all()[0].peak, 0);
});

test('a wildcard rule makes a separate warning per GPU, and each clears on its own', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { 'gpu/0/temp': 90, 'gpu/1/temp': 60 });
  assert.deepEqual(e.all().map((w) => w.series), ['gpu/0/temp']);
  e.run('d1', 32, 70, { 'gpu/0/temp': 91, 'gpu/1/temp': 88 });
  const all = e.all();
  assert.deepEqual(all.map((w) => w.series), ['gpu/0/temp', 'gpu/1/temp']);
  assert.equal(all[0].startedAt, at(0));
  assert.equal(all[1].startedAt, at(32), 'its own run start');
  e.s('d1', 72, { 'gpu/0/temp': 60, 'gpu/1/temp': 89 });
  assert.deepEqual(e.store.openWarnings().map((w) => w.series), ['gpu/1/temp']);
  assert.equal(e.all()[0].state, 'cleared');
});

test('a rule only applies to names its target covers', (t) => {
  const e = setup(t);
  e.s('d1', 0, {
    'gpu/0/usage': 100, // wrong field
    'cpu/total/usage': 100,
    'ram/main/used': 1e12, // not usedPct
    'ram/main/total': 1,
    'disk/all/readRate': 1e12,
    'temp/cpu/celsius': 40, // below its threshold
  });
  assert.deepEqual(e.all(), []);
  e.run('d1', 2, 40, { 'temp/CPU die/celsius': 96 });
  const [w] = e.all();
  assert.equal(w.ruleId, 'sensor-temp');
  assert.equal(w.series, 'temp/CPU die/celsius');
});

test('failed names change nothing: they do not start, sustain or clear a warning', (t) => {
  const e = setup(t);
  // does not start
  e.run('d1', 0, 100, {}, 2);
  for (let sec = 0; sec < 100; sec += 2) e.s('d1', sec + 200, {}, [GPU]);
  assert.deepEqual(e.all(), []);
  // active stays active through failed reads
  e.run('d1', 300, 330, { [GPU]: 90 });
  const before = e.events.length;
  for (let sec = 332; sec < 600; sec += 2) e.s('d1', sec, {}, [GPU]);
  assert.equal(e.all()[0].state, 'active');
  assert.equal(e.all()[0].endedAt, null);
  assert.equal(e.events.length, before);
  // and it still clears once a real false value arrives
  e.s('d1', 602, { [GPU]: 40 });
  assert.equal(e.all()[0].state, 'cleared');
});

test('a name that is both in the values and in the failed list is treated as failed', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  assert.equal(e.all()[0].state, 'active');
  e.s('d1', 32, { [GPU]: 10 }, [GPU]); // would clear if the 10 counted
  assert.equal(e.all()[0].state, 'active');
  e.s('d1', 34, { 'disk/X/usedPct': 99 }, ['disk/X/usedPct']); // would start if the 99 counted
  assert.equal(e.all().length, 1);
});

test('values that are not finite numbers move nothing (null, NaN, strings, undefined, Infinity)', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  const n = e.events.length;
  for (const bad of [null, Number.NaN, '10', undefined, {}, [], true, -Infinity]) {
    e.s('d1', 40, { [GPU]: bad });
  }
  assert.equal(e.all()[0].state, 'active', 'a non-number is not "false"');
  assert.equal(e.events.length, n);
  e.s('d1', 50, { 'disk/X/usedPct': Number.POSITIVE_INFINITY, 'disk/Y/usedPct': '99' });
  assert.equal(e.all().length, 1, 'and not "true" either');
});

test('absent names change nothing: an open warning stays open while the value is not in the sample', (t) => {
  const e = setup(t);
  e.run('d1', 0, 30, { [GPU]: 90 });
  const n = e.events.length;
  e.run('d1', 32, 400, { 'cpu/total/usage': 10 }); // other values keep arriving, the GPU value is absent
  assert.equal(e.all()[0].state, 'active');
  assert.equal(e.events.length, n);
});

test('failed and absent reads do not reset a pending run; pending time is not counted across them, both ends must be observed true', (t) => {
  const e = setup(t);
  e.s('d1', 0, { [GPU]: 90 }); // pending since 0
  for (let sec = 2; sec < 120; sec += 2) e.s('d1', sec, { 'cpu/total/usage': 1 }, sec % 4 === 0 ? [GPU] : []);
  assert.equal(e.all().length, 0, 'unobserved time alone never activates');
  e.s('d1', 120, { [GPU]: 90 }); // observed true again at the far end of the window
  const [w] = e.all();
  assert.equal(w.state, 'active');
  assert.equal(w.startedAt, at(0));
});

test('an observed false between the two ends still resets the run', (t) => {
  const e = setup(t);
  e.s('d1', 0, { [GPU]: 90 });
  e.s('d1', 60, { [GPU]: 50 }); // observed false in between
  e.s('d1', 120, { [GPU]: 90 });
  assert.equal(e.all().length, 0);
});

test('sustainSec 0: a value hovering around the threshold is one warning, and it ends 2 below', (t) => {
  const e = setup(t);
  const DISK = 'disk/Macintosh HD/usedPct';
  [90.1, 89.9, 90.2, 88.4, 91, 88].forEach((v, i) => e.s('d1', i * 60, { [DISK]: v }));
  assert.equal(e.all().length, 1);
  assert.equal(e.all()[0].state, 'active', '88 is exactly 2 below: still open');
  e.s('d1', 360, { [DISK]: 87.9 });
  assert.equal(e.all()[0].state, 'cleared');
  assert.equal(e.all()[0].endedAt, at(360));
  e.s('d1', 420, { [DISK]: 89.9 });
  assert.equal(e.all().length, 1, 'the margin only keeps an open warning, it never starts one');
});

test('slow values: a once-a-minute disk value between 2-second samples never flaps the warning', (t) => {
  const e = setup(t);
  const DISK = 'disk/Macintosh HD/usedPct';
  // 10 minutes of realistic samples: fast values every 2 s, the disk value only every 60 s
  for (let sec = 0; sec <= 600; sec += 2) {
    const v = { 'cpu/total/usage': 12, 'ram/main/usedPct': 40 };
    if (sec % 60 === 0) v[DISK] = 93;
    e.s('d1', sec, v);
  }
  assert.equal(e.all().length, 1);
  assert.equal(e.all()[0].state, 'active');
  assert.equal(e.all()[0].startedAt, at(0));
  assert.equal(e.events.length, 1, 'one event for the whole stretch');
  // the next real measurement says it is fine again: only now does it clear
  for (let sec = 602; sec < 660; sec += 2) e.s('d1', sec, { 'cpu/total/usage': 12 });
  assert.equal(e.all()[0].state, 'active');
  e.s('d1', 660, { 'cpu/total/usage': 12, [DISK]: 80 });
  assert.equal(e.all()[0].state, 'cleared');
  assert.equal(e.all()[0].endedAt, at(660));
});

test('slow values with a sustain time: absent samples do not interrupt the run, the next measured value completes it', (t) => {
  const e = setup(t);
  e.config.edit('disk-full', { sustainSec: 120 });
  const DISK = 'disk/Macintosh HD/usedPct';
  const feed = (from, to) => {
    for (let sec = from; sec <= to; sec += 2) {
      const v = { 'cpu/total/usage': 12 };
      if (sec % 60 === 0) v[DISK] = 95; // measured at 0, 60, 120, 180
      e.s('d1', sec, v);
    }
  };
  feed(0, 118);
  assert.deepEqual(e.all(), [], 'measured true at 0 and 60 only: 120 s have not passed yet');
  feed(120, 180);
  const all = e.all();
  assert.equal(all.length, 1);
  assert.equal(all[0].startedAt, at(0));
  assert.equal(all[0].state, 'active');
  assert.equal(e.events.length, 1);
});

test('an hourly SSD health value keeps its warning open between measurements', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'ssd/disk0/health': 1 });
  for (let sec = 2; sec < 3600; sec += 2) e.s('d1', sec, { 'cpu/total/usage': 3 });
  assert.equal(e.all()[0].state, 'active');
  assert.equal(e.events.length, 1);
  e.s('d1', 3600, { 'ssd/disk0/health': 1 });
  assert.equal(e.all()[0].state, 'active');
});

test('no event storm: a long steady run emits only what changed', (t) => {
  const e = setup(t);
  // 2 hours of 2-second samples, GPU hot all the time but wobbling inside one step, RAM fine
  for (let i = 0; i <= 3600; i++) {
    const wobble = 86 + ((i * 7) % 10) / 10 * 0.9; // 86.0 .. 86.8
    e.s('d1', i * 2, { [GPU]: wobble, 'ram/main/usedPct': 50, 'cpu/total/usage': 20 + (i % 5) });
  }
  assert.equal(e.events.length, 1, 'only the creation');
  assert.equal(e.all().length, 1);
});

test('no event storm: a slow ramp announces only meaningful growth', (t) => {
  const e = setup(t);
  for (let i = 0; i <= 1000; i++) e.s('d1', i * 2, { [GPU]: 86 + i * 0.01 }); // 86.00 -> 96.00
  assert.ok(e.events.length <= 12, `got ${e.events.length}`);
  assert.ok(e.events.length >= 2);
  assert.ok(e.events.every((w) => w.state === 'active'));
  assert.equal(e.events.at(-1).peak <= 96, true);
});

test('nothing at all is emitted while nothing crosses a rule', (t) => {
  const e = setup(t);
  for (let i = 0; i < 1800; i++) e.s('d1', i * 2, { [GPU]: 50 + (i % 20), 'ram/main/usedPct': 60 });
  assert.deepEqual(e.events, []);
  assert.deepEqual(e.all(), []);
});

test('an event is a copy: changing it does not change the engine or the store', (t) => {
  const e = setup(t);
  e.s('d1', 0, { 'ssd/disk0/health': 1 });
  e.events[0].state = 'cleared';
  e.events[0].peak = 999;
  assert.equal(e.store.openWarnings()[0].peak, 1);
  assert.equal(e.engine.openWarnings()[0].state, 'active');
});

test('samples that are older than the last one of that device are ignored', (t) => {
  const e = setup(t);
  e.s('d1', 100, { 'cpu/total/usage': 1 });
  e.engine.sample('d1', at(50), { 'disk/X/usedPct': 99 }, []);
  assert.deepEqual(e.all(), []);
});

test('bad arguments are programming errors and throw', (t) => {
  const e = setup(t);
  assert.throws(() => e.engine.sample('', at(0), {}, []), TypeError);
  assert.throws(() => e.engine.sample('d1', Number.NaN, {}, []), TypeError);
  assert.throws(() => e.engine.sample('d1', at(0), null, []), TypeError);
  assert.throws(() => e.engine.sample('d1', at(0), {}, 'x'), TypeError);
  assert.throws(() => e.engine.status('d1', 'sleeping'), TypeError);
  assert.throws(() => e.engine.on('nope', () => {}), TypeError);
  assert.throws(() => e.engine.on('warning', 5), TypeError);
});

test('a listener that throws is reported to onError and never breaks evaluation', (t) => {
  const e = setup(t);
  e.engine.on('warning', () => {
    throw new Error('boom');
  });
  e.s('d1', 0, { 'ssd/disk0/health': 1 });
  assert.equal(e.all().length, 1);
  assert.equal(e.errors.length, 1);
  assert.equal(e.errors[0].message, 'boom');
  assert.equal(e.events.length, 1, 'other listeners still hear it');
});

test('unsubscribe stops a listener', (t) => {
  const e = setup(t);
  const seen = [];
  const off = e.engine.on('warning', (w) => seen.push(w));
  e.s('d1', 0, { 'ssd/disk0/health': 1 });
  off();
  e.s('d1', 2, { 'ssd/disk0/health': 0 });
  assert.equal(seen.length, 1);
});
