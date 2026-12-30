// The hub's own collector is started in a process group of its own and ended as a group; an ssh
// session is a single process and is ended as before (hub/connect/proc.js `killGroup`).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeEnv } from './testkit.js';

const base = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

describe('stop() and the hub\'s own collector', () => {
  it('signals the local collector as a process group and an ssh session as a single process; nothing survives', async (t) => {
    const env = await makeEnv(t, {
      self: 'm02',
      devices: ['m02', 'm01'],
      mode: 'process',
      manager: { platform: 'darwin' },
      local: { collector: base },
      fake: { m01: { kind: 'mac', collector: base } },
    });
    await env.waitStatus('m02', 'online');
    await env.waitStatus('m01', 'online');
    const local = env.calls(undefined, 'local')[0];
    const remote = env.calls('m01', 'collect')[0];
    assert.ok(local && remote, 'one local collector and one ssh session were started');
    assert.equal(local.options.detached, true, 'the local collector gets a process group of its own');
    assert.notEqual(remote.options.detached, true, 'an ssh session does not');
    const localPid = local.child.pid;
    const remotePid = remote.child.pid;
    assert.ok(Number.isInteger(localPid) && Number.isInteger(remotePid));

    const sent = [];
    const realKill = process.kill.bind(process);
    t.mock.method(process, 'kill', (pid, sig) => {
      if (sig !== 0 && sig !== undefined) sent.push([pid, sig]);
      return realKill(pid, sig);
    });
    await env.manager.stop();
    const forGroup = sent.filter(([pid]) => pid === -localPid).map(([, sig]) => sig);
    assert.ok(forGroup.includes('SIGTERM'), `the local collector's group got SIGTERM (saw ${JSON.stringify(sent)})`);
    assert.deepEqual(sent.filter(([pid]) => pid === -remotePid || pid === remotePid), [], 'the ssh session is stopped through its child object, as before');
    assert.ok(!alive(localPid) && !alive(remotePid), 'no collector process survives stop()');
  });
});
