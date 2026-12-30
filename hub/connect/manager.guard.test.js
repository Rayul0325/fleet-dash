// Spec 3.3 and hand-off rule 4: the manager must never start ssh for a name the SSH configuration
// does not define (second line of defence behind the config module), and a device name is only ever
// one element of an argument array.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createConnectionManager } from './index.js';
import { FAST, fakeStore, makeEnv, sleep, waitFor } from './testkit.js';
import { createFakeSpawn } from '../../test/fixtures/fake-device/index.js';

const base = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };

describe('an id outside the SSH host-name list never starts ssh', () => {
  it('GUARD allowlist: no spawn call for a device whose name is not defined in the SSH configuration', async (t) => {
    const env = await makeEnv(t, { allowed: ['somebody-else', 'prod-server'], autoStart: false });
    env.config.updateRuntime('m01', { kind: 'mac' });
    await env.manager.start();
    await waitFor(() => env.manager.getStatus('m01').status === 'unreachable', { label: 'refused locally' });
    await sleep(250); // several retry rounds at the test timings (20-80 ms)
    assert.equal(env.spawn.calls.length, 0, `spawn was called: ${JSON.stringify(env.spawn.calls.map((c) => c.args))}`);
    assert.equal(env.manager.getStatus('m01').detail, 'not_in_ssh_config');
    assert.equal(env.config.getDevice('m01').series, null);

    // every other way of reaching a device is refused the same way
    assert.equal((await env.manager.reinstallHelper('m01')).ok, false);
    const r = await env.manager.removeHelperEverywhere();
    assert.deepEqual(r.failed.map((f) => f.deviceId), ['m01']);
    assert.equal(r.failed[0].reason, 'not_in_ssh_config');
    assert.equal(env.spawn.calls.length, 0, 'reinstall and uninstall did not reach spawn either');

    // the name is re-read on every attempt: once it is defined the device connects
    env.allowed.current = ['m01'];
    await env.waitStatus('m01', 'online');
    assert.ok(env.spawn.calls.length >= 1);

    // and a removed device is never contacted for clean-up when its name is gone again
    env.allowed.current = [];
    const before = env.spawn.calls.length;
    env.config.removeDevice('m01');
    await waitFor(() => env.manager.getStatus('m01') === null);
    assert.equal(env.spawn.calls.length, before);
  });

  it('GUARD fail closed: reading the names throws or returns something that is not an array', async (t) => {
    for (const bad of [() => { throw new Error('boom'); }, () => Promise.resolve(['m01']), () => 'm01', () => null]) {
      const env = await makeEnv(t, { manager: { hostNames: bad } });
      await env.waitStatus('m01', 'unreachable');
      await sleep(80);
      assert.equal(env.spawn.calls.length, 0);
      await env.manager.stop();
    }
  });

  it('the hub\'s own device does not need an SSH name and never uses ssh', async (t) => {
    const env = await makeEnv(t, { self: 'm02', devices: ['m02'], allowed: [], manager: { platform: 'darwin' }, local: { collector: base } });
    await env.waitStatus('m02', 'online');
    assert.ok(env.spawn.calls.every((c) => c.role === 'local' && c.command !== 'ssh' && !c.command.endsWith('/ssh')));
  });
});

describe('the device name is one argument, never part of a shell string', () => {
  it('every ssh call carries the id as exactly one element and no element embeds it', async (t) => {
    const home = (await import('./testkit.js')).makeHome(t);
    const { fakeHelperBinary } = await import('./testkit.js');
    const bin = fakeHelperBinary((await import('./testkit.js')).makeHome(t, 'b'), '9.9.9');
    const env = await makeEnv(t, {
      devices: ['m01', 'win1'],
      helper: { version: '9.9.9', build: async () => ({ ok: true, binaryPath: bin, version: '9.9.9' }) },
      fake: { m01: { kind: 'mac', home, collector: base }, 'win1': { kind: 'windows', collector: { ...base, kind: 'windows' } } },
    });
    await env.waitStatus('m01', 'online');
    await env.waitStatus('win1', 'online');
    await env.manager.reinstallHelper('m01');
    env.config.removeDevice('m01');
    await waitFor(() => env.manager.getStatus('m01') === null);
    const roles = new Set(env.spawn.calls.map((c) => c.role));
    for (const r of ['probe', 'helper-command', 'collect']) assert.ok(roles.has(r), `exercised: ${r}`);
    for (const call of env.spawn.calls) {
      if (!call.host) continue;
      assert.equal(call.command, '/usr/bin/ssh');
      const id = call.host;
      assert.equal(call.args.filter((a) => a === id).length, 1, `${id} appears once as its own element`);
      assert.equal(call.args[call.args.indexOf(id) - 1], '--');
      assert.ok(call.args.every((a) => a === id || !a.includes(id)), `no element embeds ${id}: ${JSON.stringify(call.args)}`);
    }
  });

  it('GUARD naming rule: refuses an id that breaks it even when the SSH list contains it', async (t) => {
    const evil = 'x; touch /tmp/pwned';
    const calls = [];
    const spawn = createFakeSpawn({ devices: { [evil]: { kind: 'mac', collector: base } } });
    const wrapped = (...a) => { calls.push(a); return spawn(...a); };
    const device = { id: evil, displayName: evil, color: '#000000', order: 0, kind: 'unknown', local: false, statusReason: null, helper: { state: 'pending', reason: null, leftover: false }, series: null, lastSeenAt: null, spec: null, removedAt: null };
    const config = { listDevices: () => [device], getDevice: () => device, updateRuntime() {}, purgeDevice() {}, on: () => () => {} };
    const manager = createConnectionManager({ config, store: fakeStore(), hostNames: () => [evil], spawn: wrapped, helper: { version: '1', build: async () => ({ ok: false, reason: 'no_compiler', message: '' }) }, ...FAST });
    t.after(() => manager.stop());
    await manager.start();
    await sleep(200);
    assert.equal(calls.length, 0, 'the naming rule is enforced here as well');
    assert.equal(manager.getStatus(evil).status, 'unreachable');
  });
});
