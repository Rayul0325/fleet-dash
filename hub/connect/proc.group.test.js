// startProcess with `killGroup`: ending a session of the hub's own collector (a shell that starts
// helpers) must end the whole process group, not only the shell. Real child trees are used (a shell
// that starts a long-lived grandchild); an ssh session (one process, no group kill) is checked to
// be handled exactly as before.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { startProcess } from './proc.js';
import { sleep, waitFor } from './testkit.js';

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * A shell that starts `sleep` in the background, prints its pid, and waits.
 * `leave`: the shell prints the pid and exits at once, leaving the sleeper behind.
 * Registers a clean-up of the sleeper before anything can fail.
 */
function startTree(t, { killGroup, detached, leave = false, killGraceMs = 300 }) {
  /** @type {number|null} */
  let grandchild = null;
  t.after(() => { if (grandchild !== null) { try { process.kill(grandchild, 'SIGKILL'); } catch { /* gone */ } } });
  const script = leave ? 'sleep 300 & echo $!' : 'sleep 300 & echo $!; wait';
  const p = startProcess({
    spawn: nodeSpawn,
    command: '/bin/sh',
    args: ['-c', script],
    spawnOptions: { detached, stdio: ['ignore', 'pipe', 'pipe'] },
    keepStdin: true,
    killGroup,
    killGraceMs,
    onLine: (line) => { grandchild = Number(line); },
  });
  return { p, grandchild: () => grandchild };
}

describe('killGroup (the hub\'s own collector)', () => {
  it('kill() ends the grandchild of the shell, not only the shell', async (t) => {
    const { p, grandchild } = startTree(t, { killGroup: true, detached: true });
    await waitFor(() => grandchild() !== null, { label: 'the grandchild pid' });
    assert.ok(alive(grandchild()), 'the grandchild runs before the kill');
    p.kill('abort');
    const res = await p.done;
    assert.equal(res.killed, true);
    await waitFor(() => !alive(grandchild()), { timeoutMs: 2000, label: 'the grandchild is gone' });
  });

  it('control: without killGroup the same kill leaves the grandchild behind (the defect this fixes)', async (t) => {
    const { p, grandchild } = startTree(t, { killGroup: false, detached: true });
    await waitFor(() => grandchild() !== null, { label: 'the grandchild pid' });
    p.kill('abort');
    await p.done;
    await sleep(300);
    assert.ok(alive(grandchild()), 'a plain SIGTERM to the shell orphans the grandchild');
  });

  it('a shell that exits by itself does not leave its helpers behind', async (t) => {
    const { p, grandchild } = startTree(t, { killGroup: true, detached: true, leave: true });
    await waitFor(() => grandchild() !== null, { label: 'the grandchild pid' });
    await p.done;
    await waitFor(() => !alive(grandchild()), { timeoutMs: 2000, label: 'the grandchild is gone after the shell ended' });
  });

  it('a member that ignores SIGTERM is killed after the grace time, even though the shell is already gone', async (t) => {
    /** @type {number|null} */
    let stubborn = null;
    t.after(() => { if (stubborn !== null) { try { process.kill(stubborn, 'SIGKILL'); } catch { /* gone */ } } });
    const p = startProcess({
      spawn: nodeSpawn,
      command: '/bin/sh',
      // a background shell of its own ignores SIGTERM and lets go of the pipes (so the session can finish
      // before the grace time is over); the leader shell dies from SIGTERM
      args: ['-c', `/bin/sh -c 'trap "" TERM; echo $$; exec >/dev/null 2>&1; while :; do sleep 1; done' & wait`],
      spawnOptions: { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      keepStdin: true,
      killGroup: true,
      killGraceMs: 400,
      onLine: (line) => { stubborn = Number(line); },
    });
    await waitFor(() => stubborn !== null, { label: 'the stubborn pid' });
    p.kill('abort');
    await p.done;
    await waitFor(() => !alive(stubborn), { timeoutMs: 3000, label: 'the stubborn member was killed after the grace time' });
  });
});

/** A ChildProcess stand-in that records the signals sent to it. */
function fakeChild(pid) {
  const child = new EventEmitter();
  Object.assign(child, { pid, signals: [] });
  child.kill = (sig) => { child.signals.push(sig); return true; };
  child.stdout = null; child.stderr = null; child.stdin = null;
  return child;
}

describe('which processes are signalled', () => {
  it('an ssh-style child (no killGroup) gets SIGTERM, then SIGKILL after the grace time, and no group is signalled', async (t) => {
    const child = fakeChild(424242);
    const groupCalls = [];
    t.mock.method(process, 'kill', (pid, sig) => { if (Math.abs(pid) === 424242) groupCalls.push([pid, sig]); return true; }); // other tests' late timers also pass here
    const p = startProcess({ spawn: () => child, command: 'ssh', args: [], killGraceMs: 30 });
    p.kill('kill');
    await sleep(120);
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(groupCalls, [], 'process.kill was never used');
    child.emit('close', null, 'SIGKILL');
    await p.done;
  });

  it('killGroup signals the negative pid: SIGTERM, then SIGKILL after the grace time; the child object is not signalled', async (t) => {
    const child = fakeChild(424242);
    const groupCalls = [];
    t.mock.method(process, 'kill', (pid, sig) => { if (Math.abs(pid) === 424242) groupCalls.push([pid, sig]); return true; }); // other tests' late timers also pass here
    const p = startProcess({ spawn: () => child, command: 'x', args: [], spawnOptions: { detached: true }, killGroup: true, killGraceMs: 30 });
    p.kill('kill');
    await sleep(120);
    assert.deepEqual(groupCalls, [[-424242, 'SIGTERM'], [-424242, 'SIGKILL']]);
    assert.deepEqual(child.signals, []);
    child.emit('close', null, 'SIGTERM');
    await p.done;
  });

  it('killGroup without detached is ignored: the hub never signals a group it did not create', async (t) => {
    const child = fakeChild(424242);
    const groupCalls = [];
    t.mock.method(process, 'kill', (pid, sig) => { if (Math.abs(pid) === 424242) groupCalls.push([pid, sig]); return true; }); // other tests' late timers also pass here
    const p = startProcess({ spawn: () => child, command: 'x', args: [], spawnOptions: {}, killGroup: true, killGraceMs: 30 });
    p.kill('kill');
    await sleep(120);
    assert.deepEqual(groupCalls, []);
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    child.emit('close', null, 'SIGKILL');
    await p.done;
  });

  it('a pid that is not a real group id (0, 1, negative, not an integer) is never turned into a group signal; the child itself is signalled', async (t) => {
    const groupCalls = [];
    // pid 0 would be the hub's own group, pid 1 (-1) every process of the user: nothing may reach the real kill
    t.mock.method(process, 'kill', (pid, sig) => { groupCalls.push([pid, sig]); return true; });
    for (const pid of [0, 1, -5, 1.5, undefined]) {
      const child = fakeChild(pid);
      const p = startProcess({ spawn: () => child, command: 'x', args: [], spawnOptions: { detached: true }, killGroup: true, killGraceMs: 20 });
      p.kill('kill');
      await sleep(80);
      assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'], `pid ${pid}: the child itself is signalled`);
      child.emit('close', null, 'SIGKILL');
      await p.done;
    }
    assert.deepEqual(groupCalls, [], 'process.kill was never called for those pids');
  });
});
