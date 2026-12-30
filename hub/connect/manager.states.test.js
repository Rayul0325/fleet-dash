// Spec 3.2: the five device states and every way between them, driven by the fake device.
// No real ssh runs: the manager gets an injected spawn function.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEVICE_STATUS, STATUS_REASONS } from '../contract.js';
import { remoteCommand as macRemoteCommand, readScript } from '../../collectors/mac/index.js';
import { remoteCommand as windowsRemoteCommand, stdinPayload } from '../../collectors/windows/index.js';
import { nextRetryDelay } from './runner.js';
import { makeEnv, waitFor } from './testkit.js';

describe('retry timing (spec 3.2)', () => {
  it('unreachable backs off from the minimum to the maximum and stays there', () => {
    const d = Array.from({ length: 8 }, (_, i) => nextRetryDelay('unreachable', i + 1, 5000, 60000));
    assert.deepEqual(d, [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000]);
  });
  it('auth_failed and unsupported always wait the maximum (60 s by default)', () => {
    for (const status of ['auth_failed', 'unsupported']) {
      for (const n of [1, 2, 9]) assert.equal(nextRetryDelay(status, n, 5000, 60000), 60000);
    }
  });
  it('uses the contract defaults when nothing is given', async () => {
    const { DEFAULTS } = await import('../contract.js');
    assert.equal(nextRetryDelay('unreachable', 1), DEFAULTS.retryMinMs);
    assert.equal(nextRetryDelay('unreachable', 99), DEFAULTS.retryMaxMs);
  });
});

describe('connecting -> online', () => {
  it('starts as connecting, becomes online on hello and keeps delivering samples', async (t) => {
    const env = await makeEnv(t);
    assert.equal(env.manager.getStatus('m01').status, 'connecting');
    await env.waitStatus('m01', 'online');
    await env.waitSamples('m01', 3);
    assert.deepEqual(env.statusPath('m01'), ['connecting', 'online']);
    const s = env.manager.getStatus('m01');
    assert.equal(s.statusReason, null);
    assert.ok(s.lastSeenAt > 0);
    assert.equal(env.config.getDevice('m01').kind, 'mac');
    assert.ok(Array.isArray(env.config.getDevice('m01').series));
  });

  it('every status is one of the five values and its label exists', async (t) => {
    const env = await makeEnv(t);
    await env.waitSamples('m01', 1);
    for (const e of env.events.status) assert.ok(Object.hasOwn(DEVICE_STATUS, e.status), e.status);
  });
});

describe('unreachable', () => {
  const ways = ['timeout', 'refused', 'resolve', 'network', 'closed'];
  for (const way of ways) {
    it(`${way} -> unreachable, keeps retrying, recovers by itself`, async (t) => {
      const env = await makeEnv(t, { fake: { m01: { kind: 'mac', connectError: way, collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } } });
      await env.waitStatus('m01', 'unreachable');
      assert.equal(env.manager.getStatus('m01').statusReason, null);
      const tries = env.calls('m01').length;
      await waitFor(() => env.calls('m01').length >= tries + 2, { label: 'retries continue' });
      assert.equal(env.manager.getStatus('m01').status, 'unreachable', 'no flicker to connecting between retries');
      env.spawn.config.devices.m01.connectError = null;
      await env.waitStatus('m01', 'online');
      assert.deepEqual(env.statusPath('m01'), ['connecting', 'unreachable', 'online']);
    });
  }

  it('a never-reached device has no series and no lastSeenAt', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', connectError: 'timeout' } } });
    await env.waitStatus('m01', 'unreachable');
    assert.equal(env.config.getDevice('m01').series, null);
    assert.equal(env.manager.getStatus('m01').lastSeenAt, null);
  });

  it('an online device whose session dies becomes unreachable, keeps lastSeenAt, and reconnects', async (t) => {
    const lost = { intervalMs: 20, procsIntervalMs: 0, die: { afterSamples: 3, code: 255, stderr: 'Timeout, server not responding.' } };
    const fine = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', collector: (n) => (n === 1 ? lost : fine) } } });
    await env.waitStatus('m01', 'online');
    await waitFor(() => env.statusPath('m01').includes('unreachable'), { label: 'drop noticed' });
    assert.ok(env.manager.getStatus('m01').lastSeenAt > 0, 'the last answer time is kept while the device is not answering');
    await waitFor(() => env.statusPath('m01').join() === 'connecting,online,unreachable,online', { label: 'back online' });
  });
});

describe('auth_failed', () => {
  const table = [
    ['key_rejected', 'key_rejected'],
    ['host_key_unknown', 'host_key_unknown'],
    ['host_key_changed', 'host_key_changed'],
  ];
  for (const [error, reason] of table) {
    it(`${error} -> auth_failed with statusReason ${reason}, and it recovers`, async (t) => {
      const env = await makeEnv(t, { fake: { m01: { kind: 'mac', connectError: error, collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } } });
      await env.waitStatus('m01', 'auth_failed');
      assert.equal(env.manager.getStatus('m01').statusReason, reason);
      assert.ok(STATUS_REASONS.includes(reason));
      assert.equal(env.config.getDevice('m01').statusReason, reason, 'stored so a restart still shows it');
      const attempts = env.calls('m01').length;
      await waitFor(() => env.calls('m01').length > attempts, { label: 'auth_failed is retried' });
      env.spawn.config.devices.m01.connectError = null;
      await env.waitStatus('m01', 'online');
      assert.equal(env.manager.getStatus('m01').statusReason, null, 'the reason is cleared when it recovers');
      assert.equal(env.config.getDevice('m01').statusReason, null);
    });
  }

  it('the status event carries the reason', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', connectError: 'key_rejected' } } });
    await env.waitStatus('m01', 'auth_failed');
    const e = env.events.status.find((x) => x.status === 'auth_failed');
    assert.deepEqual(Object.keys(e).sort(), ['deviceId', 'helper', 'lastSeenAt', 'status', 'statusReason']);
    assert.equal(e.statusReason, 'key_rejected');
  });
});

describe('unsupported', () => {
  it('a Linux machine is unsupported, never collected, and retried; it recovers when the answer changes', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'linux', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } } });
    await env.waitStatus('m01', 'unsupported');
    assert.equal(env.config.getDevice('m01').kind, 'unsupported');
    assert.equal(env.calls('m01', 'collect').length, 0, 'no collector on an unsupported machine');
    assert.equal(env.manager.getStatus('m01').helper.state, 'not_needed');
    const probes = env.calls('m01', 'probe').length;
    await waitFor(() => env.calls('m01', 'probe').length > probes, { label: 'retried' });
    env.spawn.config.devices.m01.kind = 'mac';
    await env.waitStatus('m01', 'online');
    assert.equal(env.config.getDevice('m01').kind, 'mac');
    assert.deepEqual(env.statusPath('m01'), ['connecting', 'unsupported', 'online']);
  });

  it('a collector that announces kind "unsupported" ends the session and is retried', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'mac', collector: { kind: 'unsupported', series: ['cpu/total/usage'], intervalMs: 20 } } } });
    await env.waitStatus('m01', 'unsupported');
    const n = env.calls('m01', 'collect').length;
    await waitFor(() => env.calls('m01', 'collect').length > n, { label: 'retried' });
  });
});

describe('dead sessions are replaced (spec 3.2, 11)', () => {
  it('silence for silenceMs kills the session and reconnects', async (t) => {
    const quiet = { intervalMs: 20, procsIntervalMs: 0, silentAfterSamples: 2 };
    const fine = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
    // the hello timeout is far away, so only the silence timer can end the first session
    const env = await makeEnv(t, { manager: { helloTimeoutMs: 60_000 }, fake: { m01: { kind: 'mac', collector: (n) => (n === 1 ? quiet : fine) } } });
    await waitFor(() => env.calls('m01', 'collect').length >= 2, { label: 'reconnected' });
    const first = env.calls('m01', 'collect')[0].child;
    assert.equal(first.killed, true, 'the silent session was killed, not abandoned');
    await env.waitStatus('m01', 'online');
    await env.waitSamples('m01', 4);
    assert.ok(env.statusPath('m01').includes('unreachable'), `silence shows as unreachable: ${env.statusPath('m01')}`);
    assert.equal(env.spawn.maxConcurrent.get('m01'), 1, 'never two processes of one device at once');
  });

  it('a healthy session is never cut: it outlives both silenceMs and helloTimeoutMs', async (t) => {
    const env = await makeEnv(t, { manager: { silenceMs: 100, helloTimeoutMs: 150 }, fake: { m01: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 0 } } } });
    await env.waitStatus('m01', 'online');
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(env.calls('m01', 'collect').length, 1, 'no reconnect while lines keep arriving');
    assert.equal(env.manager.getStatus('m01').status, 'online');
    assert.deepEqual(env.statusPath('m01'), ['connecting', 'online']);
  });

  it('no hello within helloTimeoutMs kills the session and retries (a slow Windows start is not mistaken for silence)', async (t) => {
    const env = await makeEnv(t, {
      manager: { helloTimeoutMs: 200, silenceMs: 60 },
      fake: { m01: { kind: 'mac', collector: (n) => (n === 1 ? { noHello: true } : { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 }) } },
    });
    await waitFor(() => env.calls('m01', 'collect').length >= 2, { label: 'second start after the hello timeout' });
    await env.waitStatus('m01', 'online');
  });

  it('a hello that arrives later than silenceMs but within helloTimeoutMs is accepted', async (t) => {
    const env = await makeEnv(t, {
      manager: { helloTimeoutMs: 1500, silenceMs: 60 },
      fake: { m01: { kind: 'mac', collector: { helloDelayMs: 250, intervalMs: 20, procsIntervalMs: 0 } } },
    });
    await env.waitStatus('m01', 'online');
    assert.equal(env.calls('m01', 'collect').length, 1, 'no reconnect while waiting for the first hello');
  });
});

describe('a different kind on a later connection (spec 11)', () => {
  it('follows the new hello and leaves history alone', async (t) => {
    const env = await makeEnv(t, {
      fake: {
        m01: {
          kind: 'mac',
          collector: (n) => (n === 1
            ? { kind: 'mac', intervalMs: 20, procsIntervalMs: 0, die: { afterSamples: 2 } }
            : { kind: 'windows', intervalMs: 20, procsIntervalMs: 0 }),
        },
      },
    });
    await waitFor(() => env.config.getDevice('m01').kind === 'mac' && env.samples('m01').length >= 1);
    await waitFor(() => env.config.getDevice('m01').kind === 'windows', { label: 'kind follows the new hello' });
    await env.waitStatus('m01', 'online');
    assert.ok(env.events.devices.length >= 1, 'a devices event announced the change');
    assert.ok(env.store.ingests.length > 0, 'history ingest continues, nothing was deleted');
    assert.equal(env.manager.getStatus('m01').helper.state, 'not_needed', 'Windows needs no helper');
  });
});

describe('what goes to the device on standard input', () => {
  it('Windows: the script plus its end marker, once, and standard input stays open', async (t) => {
    const env = await makeEnv(t, { fake: { m01: { kind: 'windows', collector: { kind: 'windows', intervalMs: 20, procsIntervalMs: 0 } } } });
    await env.waitStatus('m01', 'online');
    await env.waitSamples('m01', 3);
    const call = env.calls('m01', 'collect')[0];
    assert.equal(call.child.stdin.writableEnded, false, 'stdin stays open for the life of the session');
    assert.equal(call.child.stdinText(), stdinPayload());
    assert.equal(call.args.filter((a) => a === 'm01').length, 1);
    assert.deepEqual(call.args.slice(call.args.indexOf('m01') + 1), [...windowsRemoteCommand]);
  });

  it('macOS: the collector script on the shell\'s standard input', async (t) => {
    const env = await makeEnv(t);
    await env.waitStatus('m01', 'online');
    const call = env.calls('m01', 'collect')[0];
    assert.equal(call.child.stdinText(), readScript());
    assert.deepEqual(call.args.slice(call.args.indexOf('m01') + 1), [...macRemoteCommand]);
  });
});
