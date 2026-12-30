// stop() ends every session and leaves no child process (checked by pid with real processes).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeEnv, sleep, waitFor } from './testkit.js';

const base = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

describe('stop()', () => {
  it('leaves zero child processes: every collector pid is gone afterwards', async (t) => {
    const env = await makeEnv(t, {
      devices: ['m01', 'win1'],
      mode: 'process',
      fake: { m01: { kind: 'mac', collector: base }, 'win1': { kind: 'windows', collector: { ...base, kind: 'windows' } } },
    });
    await env.waitStatus('m01', 'online');
    await env.waitStatus('win1', 'online');
    await env.waitSamples('m01', 2);
    const pids = env.spawn.calls.filter((c) => c.role === 'collect').map((c) => c.child.pid);
    assert.equal(pids.length, 2);
    assert.ok(pids.every((p) => Number.isInteger(p) && p > 0), 'real processes');
    assert.ok(pids.every(alive), 'running before stop');
    await env.manager.stop();
    assert.deepEqual(pids.filter(alive), [], 'no collector process survives stop()');
    assert.equal(env.spawn.live.size, 0);
    const n = env.spawn.calls.length;
    await sleep(100);
    assert.equal(env.spawn.calls.length, n, 'nothing is started after stop()');
  });

  it('cuts a long wait short: a device waiting 60 s to retry does not delay stop()', async (t) => {
    const env = await makeEnv(t, { manager: { retryMinMs: 60_000, retryMaxMs: 60_000 }, fake: { m01: { kind: 'mac', connectError: 'timeout' } } });
    await env.waitStatus('m01', 'unreachable');
    const t0 = Date.now();
    await env.manager.stop();
    assert.ok(Date.now() - t0 < 1500, `stop took ${Date.now() - t0} ms`);
  });

  it('kills a process that ignores the polite signal (after the grace time)', async (t) => {
    const env = await makeEnv(t, { manager: { killGraceMs: 40 } });
    await env.waitStatus('m01', 'online');
    const child = env.calls('m01', 'collect')[0].child;
    const signals = [];
    const origKill = child.kill.bind(child);
    child.kill = (sig) => { signals.push(sig); return sig === 'SIGKILL' ? origKill(sig) : true; }; // ignores SIGTERM
    const finished = await Promise.race([env.manager.stop().then(() => true), sleep(2000).then(() => false)]);
    origKill('SIGKILL'); // clean up even when the assertion below is about to fail
    assert.equal(finished, true, 'stop() ended although the process ignored SIGTERM');
    assert.deepEqual(signals.slice(0, 2), ['SIGTERM', 'SIGKILL']);
  });

  it('is safe to call twice and before start()', async (t) => {
    const env = await makeEnv(t, { autoStart: false });
    await env.manager.stop();
    await env.manager.stop();
  });

  it('ends the manager\'s subscription to the config', async (t) => {
    const env = await makeEnv(t, { devices: ['m01'], fake: { m03: { kind: 'mac', collector: base } }, allowed: ['m01', 'm03'] });
    await env.waitStatus('m01', 'online');
    await env.manager.stop();
    env.config.addDevice('m03');
    await sleep(80);
    assert.equal(env.manager.getStatus('m03'), null);
    assert.equal(env.calls('m03').length, 0);
  });
});
