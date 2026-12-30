// Spec 3.3, 3.4, 11: the device list changes while the manager runs; one session at a time.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeEnv, sleep, waitFor } from './testkit.js';

const base = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };

describe('reacting to the device list without a restart', () => {
  it('a device added later is started', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'], fake: { m03: { kind: 'mac', collector: base } }, allowed: ['m01', 'm03'] });
    await env.waitStatus('m01', 'online');
    assert.equal(env.manager.getStatus('m03'), null);
    env.config.addDevice('m03');
    await env.waitStatus('m03', 'online');
    assert.deepEqual(env.statusPath('m03'), ['connecting', 'online']);
  });

  it('a removed device is stopped at once and vanishes from the snapshot', async (t) => {
    const env = await makeEnv(t, { devices: ['m01', 'm03'], fake: { m03: { kind: 'mac', collector: base } }, allowed: ['m01', 'm03'] });
    await env.waitStatus('m01', 'online');
    await env.waitStatus('m03', 'online');
    env.config.removeDevice('m03');
    await waitFor(() => env.manager.getStatus('m03') === null);
    assert.deepEqual(env.manager.snapshot().map((s) => s.deviceId), ['m01']);
    const n = env.samples('m03').length;
    await sleep(120);
    assert.equal(env.samples('m03').length, n, 'no more samples from a removed device');
    assert.equal(env.manager.getStatus('m01').status, 'online', 'the others are untouched');
  });

  it('a revived device connects again and keeps its identity', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'] });
    await env.waitStatus('m01', 'online');
    const color = env.config.getDevice('m01').color;
    env.config.removeDevice('m01');
    await waitFor(() => env.manager.getStatus('m01') === null);
    env.config.addDevice('m01');
    await env.waitStatus('m01', 'online');
    assert.equal(env.config.getDevice('m01').color, color);
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1, 'the old session was gone before the new one started');
  });

  it('removing a device while it is still being probed leaves no process behind', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', connectDelayMs: 300, collector: base } } });
    await waitFor(() => env.calls('m01', 'probe').length === 1);
    env.config.removeDevice('m01');
    await waitFor(() => env.manager.getStatus('m01') === null);
    await waitFor(() => env.spawn.live.size === 0, { label: 'probe killed' });
    assert.equal(env.calls('m01', 'collect').length, 0);
  });
});

describe('one session at a time per device (spec 11)', () => {
  it('holds while the device list changes rapidly', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'], fake: { m01: { kind: 'mac', connectDelayMs: 5, collector: base } } });
    await env.waitStatus('m01', 'online');
    for (let i = 0; i < 20; i += 1) {
      env.config.removeDevice('m01');
      if (i % 3 === 0) await sleep(2);
      env.config.addDevice('m01');
      if (i % 4 === 0) await sleep(3);
    }
    await env.waitStatus('m01', 'online');
    await env.waitSamples('m01', env.samples('m01').length + 3);
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1, `at most one process of m01 at any time (saw ${env.spawn.maxConcurrent.get('m01')})`);
    assert.equal(env.spawn.active.get('m01'), 1, 'and exactly one collector is alive at the end');
  });

  it('holds when a device is revived while its clean-up is still running', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'], fake: { m01: { kind: 'mac', connectDelayMs: 30, collector: base } } });
    await env.waitStatus('m01', 'online');
    env.config.updateRuntime('m01', { kind: 'mac' });
    env.config.removeDevice('m01'); // clean-up command (30 ms) will run
    env.config.addDevice('m01');
    await env.waitStatus('m01', 'online');
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1);
  });

  it('a reinstall request does not overlap with the running session either', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'] });
    await env.waitStatus('m01', 'online');
    await Promise.all([env.manager.reinstallHelper('m01'), env.manager.reinstallHelper('m01')]);
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1);
  });
});

describe('forgetting removed devices (spec 3.4)', () => {
  it('purges a removed device once it has no history left', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'], manager: { purgeIntervalMs: 25 } });
    await env.waitStatus('m01', 'online');
    env.store.withHistory.add('m01');
    env.config.removeDevice('m01');
    await waitFor(() => env.manager.getStatus('m01') === null);
    await sleep(120);
    assert.ok(env.config.getDevice('m01', { includeRemoved: true }), 'history is still there: the record stays');
    env.store.withHistory.delete('m01');
    await waitFor(() => env.config.getDevice('m01', { includeRemoved: true }) === null, { label: 'purged on the slow timer' });
  });

  it('purgeExpired() reports what it purged and skips devices that are active, busy or have files left on them', async (t) => {
    const env = await makeEnv(t, { devices: ['m01', 'm03'], autoStart: false, fake: { m03: { kind: 'mac', collector: base } }, allowed: ['m01', 'm03'] });
    env.config.removeDevice('m01');
    env.config.removeDevice('m03');
    env.config.updateRuntime('m03', { helper: { state: 'installed', reason: null, leftover: true } });
    const purged = env.manager.purgeExpired();
    assert.ok(purged.includes('m01'));
    assert.ok(!purged.includes('m03'), 'its helper file is still on the device: the record is needed by the uninstall command');
    assert.equal(env.config.getDevice('m01', { includeRemoved: true }), null);
    assert.ok(env.config.getDevice('m03', { includeRemoved: true }));
  });

  it('never purges a device that is listed', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'], autoStart: false });
    assert.deepEqual(env.manager.purgeExpired().filter((x) => x === 'm01'), []);
    assert.ok(env.config.getDevice('m01'));
  });
});
