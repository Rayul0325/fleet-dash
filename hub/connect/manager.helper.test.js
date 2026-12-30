// Spec 3.4, 4.3: the macOS helper's life on a device: version check, install, failure isolation,
// reinstall, removal. The commands that run on the device really run (in /bin/sh, with HOME set to a
// temporary directory), so the install script itself is tested, not a copy of it.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fakeHelperBinary, makeEnv, makeHome, waitFor } from './testkit.js';

const base = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
const V = '9.9.9';

/** A helper whose build counts how often it ran. */
function helperOf(t, { version = V, binaryVersion = version, fail = null } = {}) {
  const dir = makeHome(t, 'build');
  const bin = fakeHelperBinary(dir, binaryVersion);
  const h = {
    version,
    builds: 0,
    build: async () => {
      h.builds += 1;
      if (fail) return fail;
      return { ok: true, binaryPath: bin, version };
    },
  };
  return h;
}

const korean = /[가-힣]/;

describe('install on first connect', () => {
  it('builds once, copies over the session, makes it executable, renames it into place, writes VERSION last', async (t) => {
    const home = makeHome(t);
    const helper = helperOf(t);
    const env = await makeEnv(t, { helper, fake: { m01: { kind: 'mac', home, collector: base } } });
    await env.waitStatus('m01', 'online');
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed', { label: 'installed' });
    const dir = join(home, '.fleet-dash');
    assert.deepEqual(readdirSync(dir).sort(), ['VERSION', 'fleet-helper'], 'nothing but the two files, no temporary leftovers');
    assert.equal(readFileSync(join(dir, 'VERSION'), 'utf8'), `${V}\n`);
    assert.ok(statSync(join(dir, 'fleet-helper')).mode & 0o100, 'executable');
    assert.deepEqual(readdirSync(home), ['.fleet-dash'], 'nothing outside ~/.fleet-dash/');
    assert.equal(helper.builds, 1);
    assert.deepEqual(env.config.getDevice('m01').helper, { state: 'installed', reason: null, leftover: false });
    assert.deepEqual(env.calls('m01').map((c) => c.role), ['probe', 'helper-command', 'helper-command', 'collect'], 'one process at a time: probe, version check, install, collect');
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1);
    assert.ok(env.events.status.some((e) => e.helper.state === 'pending'), 'a pending state is visible while it installs');
  });

  it('shows the steps as a pending -> installed sequence in status events', async (t) => {
    const home = makeHome(t);
    const env = await makeEnv(t, { helper: helperOf(t), fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    const states = env.events.status.map((e) => e.helper.state).filter((s, i, a) => i === 0 || a[i - 1] !== s);
    assert.deepEqual(states, ['pending', 'installed']);
  });

  it('the same version already on the device: no build and no copy', async (t) => {
    const home = makeHome(t);
    mkdirSync(join(home, '.fleet-dash'));
    fakeHelperBinary(join(home, '.fleet-dash'), V);
    writeFileSync(join(home, '.fleet-dash', 'VERSION'), `${V}\n`);
    const helper = helperOf(t);
    const env = await makeEnv(t, { helper, fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    await env.waitStatus('m01', 'online');
    assert.equal(helper.builds, 0, 'nothing to build');
    assert.equal(env.calls('m01', 'helper-command').length, 1, 'only the version check ran');
    assert.ok(!env.calls('m01', 'helper-command').some((c) => /cat > /.test(c.args.at(-1))), 'no copy');
  });

  it('a different version on the device is overwritten', async (t) => {
    const home = makeHome(t);
    mkdirSync(join(home, '.fleet-dash'));
    fakeHelperBinary(join(home, '.fleet-dash'), '0.0.1');
    writeFileSync(join(home, '.fleet-dash', 'VERSION'), '0.0.1\n');
    const env = await makeEnv(t, { helper: helperOf(t), fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    assert.equal(readFileSync(join(home, '.fleet-dash', 'VERSION'), 'utf8'), `${V}\n`);
    assert.match(execFileSync(join(home, '.fleet-dash', 'fleet-helper'), ['--version'], { encoding: 'utf8' }), new RegExp(V));
  });

  it('a binary without a VERSION file counts as missing', async (t) => {
    const home = makeHome(t);
    mkdirSync(join(home, '.fleet-dash'));
    fakeHelperBinary(join(home, '.fleet-dash'), V);
    const helper = helperOf(t);
    const env = await makeEnv(t, { helper, fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    assert.equal(helper.builds, 1);
    assert.ok(existsSync(join(home, '.fleet-dash', 'VERSION')));
  });

  it('two Macs share one build', async (t) => {
    const h1 = makeHome(t, 'a');
    const h2 = makeHome(t, 'b');
    const helper = helperOf(t);
    const env = await makeEnv(t, {
      devices: ['m01', 'm03'],
      helper,
      fake: { m01: { kind: 'mac', home: h1, collector: base }, m03: { kind: 'mac', home: h2, collector: base } },
    });
    await waitFor(() => ['m01', 'm03'].every((id) => env.manager.getStatus(id).helper.state === 'installed'));
    assert.equal(helper.builds, 1, 'built once per hub run');
    assert.ok(existsSync(join(h1, '.fleet-dash', 'fleet-helper')) && existsSync(join(h2, '.fleet-dash', 'fleet-helper')));
  });

  it('a Windows device gets no helper and no helper command', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'windows', collector: { ...base, kind: 'windows' } } } });
    await env.waitStatus('m01', 'online');
    assert.equal(env.manager.getStatus('m01').helper.state, 'not_needed');
    assert.equal(env.calls('m01', 'helper-command').length, 0);
    assert.deepEqual(env.config.getDevice('m01').helper, { state: 'not_needed', reason: null, leftover: false });
  });
});

describe('a failing helper never stops the other values (spec 4.3)', () => {
  const cases = [
    {
      name: 'no compiler on the hub',
      helper: (t) => helperOf(t, { fail: { ok: false, reason: 'no_compiler', message: 'x', detail: '' } }),
    },
    {
      name: 'the device refuses to run it (smoke test fails)',
      helper: (t) => helperOf(t, { binaryVersion: '1.2.3' }),
    },
  ];
  for (const c of cases) {
    it(c.name, async (t) => {
      const home = makeHome(t);
      const env = await makeEnv(t, { helper: c.helper(t), fake: { m01: { kind: 'mac', home, collector: base } } });
      await waitFor(() => env.manager.getStatus('m01').helper.state === 'failed', { label: 'helper failed' });
      const h = env.manager.getStatus('m01').helper;
      assert.match(h.reason, korean, `a short Korean reason: ${h.reason}`);
      assert.ok(h.reason.length <= 80, 'short');
      assert.equal(h.leftover, false);
      await env.waitStatus('m01', 'online');
      await env.waitSamples('m01', 4);
      assert.ok(env.store.ingests.length >= 4, 'the other values keep flowing');
      assert.deepEqual(env.config.getDevice('m01').helper, h);
      if (existsSync(join(home, '.fleet-dash'))) {
        assert.ok(!existsSync(join(home, '.fleet-dash', 'VERSION')), 'VERSION is only written for a helper that ran');
        assert.ok(!existsSync(join(home, '.fleet-dash', '.fleet-helper.tmp')), 'no temporary file left behind');
      }
    });
  }

  it('the device cannot store the file (copy fails)', async (t) => {
    const home = makeHome(t);
    const notADir = join(home, 'file');
    writeFileSync(notADir, 'x');
    const env = await makeEnv(t, { helper: helperOf(t), fake: { m01: { kind: 'mac', home: notADir, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'failed');
    assert.match(env.manager.getStatus('m01').helper.reason, korean);
    await env.waitStatus('m01', 'online');
    await env.waitSamples('m01', 3);
  });

  it('a failed install is tried again on the next connection', async (t) => {
    const home = makeHome(t);
    const helper = helperOf(t, { fail: { ok: false, reason: 'no_compiler', message: 'x', detail: '' } });
    const lost = { ...base, die: { afterSamples: 1 } };
    const env = await makeEnv(t, { helper, fake: { m01: { kind: 'mac', home, collector: (n) => (n === 1 ? lost : base) } } });
    await waitFor(() => env.calls('m01', 'collect').length >= 2, { label: 'second connection' });
    assert.ok(env.calls('m01', 'helper-command').length >= 2, 'the version check ran again');
  });
});

describe('reinstall on request', () => {
  it('ends the session, installs again (even at the same version) and collects again, still one process at a time', async (t) => {
    const home = makeHome(t);
    const helper = helperOf(t);
    const env = await makeEnv(t, { helper, fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    await env.waitSamples('m01', 2);
    const collects = env.calls('m01', 'collect').length;
    const installs = () => env.calls('m01', 'helper-command').filter((c) => /cat > /.test(c.args.at(-1))).length;
    const before = installs();
    const r = await env.manager.reinstallHelper('m01');
    assert.equal(r.ok, true);
    assert.deepEqual(r.helper, { state: 'installed', reason: null, leftover: false });
    assert.equal(installs(), before + 1, 'copied again although the version matched');
    await waitFor(() => env.calls('m01', 'collect').length > collects, { label: 'collecting again' });
    await env.waitStatus('m01', 'online');
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1);
    assert.equal(helper.builds, 2, 'an explicit reinstall builds again');
  });

  it('recovers a failed helper', async (t) => {
    const home = makeHome(t);
    const good = helperOf(t);
    let fail = true;
    const helper = { version: V, build: async () => (fail ? { ok: false, reason: 'no_compiler', message: 'x', detail: '' } : good.build()) };
    const env = await makeEnv(t, { helper, fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'failed');
    fail = false;
    const r = await env.manager.reinstallHelper('m01');
    assert.equal(r.ok, true);
    assert.equal(env.manager.getStatus('m01').helper.state, 'installed');
    assert.ok(existsSync(join(home, '.fleet-dash', 'fleet-helper')));
  });

  it('reports a failed reinstall without throwing', async (t) => {
    const home = makeHome(t);
    const env = await makeEnv(t, { helper: helperOf(t, { fail: { ok: false, reason: 'compile_failed', message: 'x', detail: '' } }), fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'failed');
    const r = await env.manager.reinstallHelper('m01');
    assert.equal(r.ok, false);
    assert.equal(r.helper.state, 'failed');
    await env.waitStatus('m01', 'online');
  });

  it('is refused for a device that is not a Mac, and for an unknown device', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'windows', collector: { ...base, kind: 'windows' } } } });
    await env.waitStatus('m01', 'online');
    assert.deepEqual(await env.manager.reinstallHelper('m01'), { ok: false, reason: 'not_needed', helper: { state: 'not_needed', reason: null, leftover: false } });
    assert.equal((await env.manager.reinstallHelper('nope')).reason, 'not_found');
  });

  it('answers when the device cannot be reached', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', connectError: 'timeout' } } });
    await env.waitStatus('m01', 'unreachable');
    const r = await env.manager.reinstallHelper('m01');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'unreachable');
  });
});

describe('the hub\'s own device (no ssh)', () => {
  it('installs the helper into the hub home with plain file operations', async (t) => {
    const home = makeHome(t, 'hubhome');
    const helper = helperOf(t);
    const env = await makeEnv(t, {
      self: 'm02',
      devices: ['m02'],
      helper,
      manager: { homeDir: home, platform: 'darwin' },
      local: { collector: base },
    });
    await waitFor(() => env.manager.getStatus('m02').helper.state === 'installed', { label: 'local install' });
    await env.waitStatus('m02', 'online');
    assert.ok(env.spawn.calls.length >= 1 && env.spawn.calls.every((c) => c.role === 'local'), 'only local spawns, never ssh');
    assert.equal(env.spawn.calls[0].command, '/bin/sh');
    assert.equal(env.spawn.calls[0].options.env.HOME, home, 'the collector looks for the helper in this home');
    assert.deepEqual(readdirSync(join(home, '.fleet-dash')).sort(), ['VERSION', 'fleet-helper']);
    assert.equal(readFileSync(join(home, '.fleet-dash', 'VERSION'), 'utf8'), `${V}\n`);
    assert.equal(env.config.getDevice('m02').local, true);
    assert.equal(env.config.getDevice('m02').kind, 'mac');
  });

  it('a local failure is isolated too', async (t) => {
    const home = makeHome(t, 'hubhome');
    const env = await makeEnv(t, {
      self: 'm02', devices: ['m02'],
      helper: helperOf(t, { fail: { ok: false, reason: 'no_compiler', message: 'x', detail: '' } }),
      manager: { homeDir: home, platform: 'darwin' },
      local: { collector: base },
    });
    await waitFor(() => env.manager.getStatus('m02').helper.state === 'failed');
    await env.waitStatus('m02', 'online');
  });

  it('on a machine that is neither a Mac nor Windows the local device is unsupported', async (t) => {
    const env = await makeEnv(t, { self: 'm02', devices: ['m02'], manager: { platform: 'linux' } });
    await env.waitStatus('m02', 'unsupported');
    assert.equal(env.spawn.calls.length, 0);
  });
});

describe('removal and clean-up (spec 3.4, 10.3)', () => {
  it('removing a reachable Mac stops its session and deletes ~/.fleet-dash/', async (t) => {
    const home = makeHome(t);
    const env = await makeEnv(t, { helper: helperOf(t), fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    await env.waitSamples('m01', 2);
    assert.ok(existsSync(join(home, '.fleet-dash')));
    const collectChild = env.calls('m01', 'collect')[0].child;
    env.config.removeDevice('m01');
    await waitFor(() => !existsSync(join(home, '.fleet-dash')), { label: 'folder deleted' });
    assert.equal(collectChild.killed, true, 'the session was stopped first');
    assert.equal(env.manager.getStatus('m01'), null, 'a removed device has no runtime status');
    const dev = env.config.getDevice('m01', { includeRemoved: true });
    assert.equal(dev.helper.leftover, false);
    const n = env.calls('m01', 'collect').length;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(env.calls('m01', 'collect').length, n, 'no reconnect after removal');
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1);
  });

  it('removing a Mac that cannot be reached records leftover: true', async (t) => {
    const home = makeHome(t);
    const env = await makeEnv(t, { helper: helperOf(t), fake: { m01: { kind: 'mac', home, collector: base } } });
    await waitFor(() => env.manager.getStatus('m01').helper.state === 'installed');
    await env.waitStatus('m01', 'online');
    env.spawn.config.devices.m01.connectError = 'timeout';
    env.config.removeDevice('m01');
    await waitFor(() => env.config.getDevice('m01', { includeRemoved: true }).helper.leftover === true, { label: 'leftover recorded' });
    assert.ok(existsSync(join(home, '.fleet-dash', 'fleet-helper')), 'nothing was deleted: the device was not reachable');
    assert.equal(env.config.getDevice('m01', { includeRemoved: true }).helper.state, 'installed');
  });

  it('removing a Windows device runs no command on it', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'windows', collector: { ...base, kind: 'windows' } } } });
    await env.waitStatus('m01', 'online');
    const before = env.spawn.calls.length;
    env.config.removeDevice('m01');
    await waitFor(() => env.manager.getStatus('m01') === null);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(env.spawn.calls.length, before, 'nothing else was spawned');
  });

  it('removeHelperEverywhere cleans every reachable Mac (removed ones included, the hub too) and names the rest', async (t) => {
    const hubHome = makeHome(t, 'hub');
    const a = makeHome(t, 'a');
    const b = makeHome(t, 'b');
    const c = makeHome(t, 'c');
    for (const h of [hubHome, a, b, c]) {
      mkdirSync(join(h, '.fleet-dash'));
      writeFileSync(join(h, '.fleet-dash', 'fleet-helper'), 'x');
      writeFileSync(join(h, '.fleet-dash', 'VERSION'), `${V}\n`);
    }
    const env = await makeEnv(t, {
      self: 'm02',
      devices: ['m02', 'm01', 'm03', 'win1'],
      autoStart: false,
      manager: { homeDir: hubHome, platform: 'darwin' },
      fake: {
        m01: { kind: 'mac', home: a },
        m03: { kind: 'mac', home: b, connectError: 'timeout' },
        'win1': { kind: 'mac', home: c },
      },
    });
    for (const id of ['m02', 'm01', 'm03', 'win1']) env.config.updateRuntime(id, { kind: 'mac' });
    env.config.removeDevice('win1'); // removed devices are cleaned as well
    const r = await env.manager.removeHelperEverywhere();
    assert.deepEqual([...r.cleaned].sort(), ['m01', 'm02', 'win1']);
    assert.deepEqual(r.failed.map((f) => f.deviceId), ['m03']);
    assert.match(r.failed[0].reason, /.+/);
    assert.ok(!existsSync(join(hubHome, '.fleet-dash')));
    assert.ok(!existsSync(join(a, '.fleet-dash')));
    assert.ok(!existsSync(join(c, '.fleet-dash')));
    assert.ok(existsSync(join(b, '.fleet-dash')), 'the unreachable one is left and reported');
    assert.equal(env.config.getDevice('m03').helper.leftover, true);
    assert.equal(env.spawn.calls.filter((x) => x.host === 'm01').length, 1, 'one ssh call per device');
  });
});
