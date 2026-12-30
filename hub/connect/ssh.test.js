import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SSH_ERRORS } from '../../test/fixtures/fake-device/index.js';
import {
  PROBE_COMMAND,
  buildSshArgs,
  classifySshFailure,
  installCommand,
  parseProbeOutput,
  removeCommand,
  sshEnvironment,
  versionCommand,
} from './ssh.js';

describe('buildSshArgs (spec 3.2, 4.1)', () => {
  const args = buildSshArgs('m01', ['/bin/sh', '-s']);

  it('forces key-only, strict, non-interactive operation on the command line', () => {
    const opts = new Set();
    for (let i = 0; i < args.length - 1; i += 1) if (args[i] === '-o') opts.add(args[i + 1]);
    assert.ok(opts.has('BatchMode=yes'));
    assert.ok(opts.has('PasswordAuthentication=no'));
    assert.ok(opts.has('KbdInteractiveAuthentication=no'));
    assert.ok([...opts].some((o) => /^ConnectTimeout=\d+$/.test(o)));
    assert.ok(opts.has('ControlPath=none'), 'a shared connection from the user config would break one-session-per-device');
  });

  it('notices a silently dead link within about 15 seconds', () => {
    const get = (k) => Number(args.find((a) => a.startsWith(`${k}=`)).split('=')[1]);
    const interval = get('ServerAliveInterval');
    const count = get('ServerAliveCountMax');
    assert.ok(interval * count <= 15 && interval * count >= 5, `interval ${interval} x count ${count}`);
  });

  it('passes the device id as exactly one element, then the remote command as separate elements', () => {
    assert.equal(args.filter((a) => a === 'm01').length, 1);
    const at = args.indexOf('m01');
    assert.deepEqual(args.slice(at + 1), ['/bin/sh', '-s']);
    assert.equal(args[at - 1], '--', 'the id can never be read as an option');
    assert.ok(args.every((a) => a === 'm01' || !a.includes('m01')), 'no other element embeds the id');
  });

  it('keeps a hostile-looking id as one untouched element (no shell string is ever built)', () => {
    const evil = 'a;rm -rf ~';
    const a = buildSshArgs(evil, ['x']);
    assert.equal(a.filter((e) => e === evil).length, 1);
    assert.ok(a.every((e) => e === evil || !e.includes('rm -rf')));
  });

  it('forces StrictHostKeyChecking=yes: unknown host keys are never accepted automatically', () => {
    // `ssh -G` prints the effective configuration without connecting; a hostile user config is simulated
    // by a file that says `no`, which the command line must override.
    const dir = mkdtempSync(join(tmpdir(), 'fd-sshg-'));
    try {
      const cfg = join(dir, 'config');
      writeFileSync(cfg, 'Host *\n  StrictHostKeyChecking no\n');
      const out = spawnSync('/usr/bin/ssh', ['-F', cfg, '-G', ...buildSshArgs('probe-host', [])], { encoding: 'utf8' });
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, /^stricthostkeychecking true$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every option value is a plain token that ssh really accepts', () => {
    // `ssh -G` prints the configuration without connecting; -F /dev/null keeps the user's own file out of it.
    const check = spawnSync('/usr/bin/ssh', ['-F', '/dev/null', '-G', ...buildSshArgs('probe-host', [])], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /^batchmode yes$/m);
    assert.match(check.stdout, /^hostname probe-host$/m);
  });
});

describe('sshEnvironment', () => {
  it('forces the C locale so the error text is predictable', () => {
    const env = sshEnvironment({ PATH: '/bin', LANG: 'ko_KR.UTF-8', LC_ALL: 'ko_KR.UTF-8' });
    assert.equal(env.LC_ALL, 'C');
    assert.equal(env.LANG, 'C');
    assert.equal(env.PATH, '/bin');
  });
});

describe('classifySshFailure (spec 3.2)', () => {
  const cases = [
    ['permission denied', 'm01: Permission denied (publickey,password).', { status: 'auth_failed', reason: 'key_rejected' }],
    ['too many auth failures', 'Received disconnect from 1.2.3.4 port 22:2: Too many authentication failures', { status: 'auth_failed', reason: 'key_rejected' }],
    ['unknown host key', SSH_ERRORS.host_key_unknown.replaceAll('%h', 'm01'), { status: 'auth_failed', reason: 'host_key_unknown' }],
    ['changed host key', SSH_ERRORS.host_key_changed.replaceAll('%h', 'm01'), { status: 'auth_failed', reason: 'host_key_changed' }],
    ['bare verification failure', 'Host key verification failed.', { status: 'auth_failed', reason: 'host_key_unknown' }],
    ['timeout', SSH_ERRORS.timeout.replaceAll('%h', 'x'), { status: 'unreachable', reason: null }],
    ['refused', SSH_ERRORS.refused.replaceAll('%h', 'x'), { status: 'unreachable', reason: null }],
    ['name resolution', SSH_ERRORS.resolve.replaceAll('%h', 'x'), { status: 'unreachable', reason: null }],
    ['unreachable network', SSH_ERRORS.network.replaceAll('%h', 'x'), { status: 'unreachable', reason: null }],
    ['no route', 'ssh: connect to host x port 22: No route to host', { status: 'unreachable', reason: null }],
    ['banner timeout', 'Connection timed out during banner exchange', { status: 'unreachable', reason: null }],
    ['link died', 'Timeout, server not responding.', { status: 'unreachable', reason: null }],
    ['closed by peer', SSH_ERRORS.closed, { status: 'unreachable', reason: null }],
    ['nothing recognisable', 'something odd', { status: 'unreachable', reason: null }],
    ['empty', '', { status: 'unreachable', reason: null }],
  ];
  for (const [name, text, want] of cases) {
    it(name, () => {
      const got = classifySshFailure(text);
      assert.equal(got.status, want.status);
      assert.equal(got.reason, want.reason);
    });
  }

  it('a changed key wins over the generic verification failure that follows it', () => {
    const text = 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.';
    assert.equal(classifySshFailure(text).reason, 'host_key_changed');
  });
});

describe('parseProbeOutput (kind detection)', () => {
  it('maps the answers of the probe command', () => {
    assert.equal(parseProbeOutput('Darwin\n'), 'mac');
    assert.equal(parseProbeOutput('\r\nMicrosoft Windows [Version 10.0.26200.1000]\r\n'), 'windows');
    assert.equal(parseProbeOutput('Linux\n'), 'unsupported');
    assert.equal(parseProbeOutput('FreeBSD\n'), 'unsupported');
    assert.equal(parseProbeOutput(''), 'unsupported');
  });

  it('the probe command has no operator that Windows PowerShell 5.1 cannot parse (it would answer nothing)', () => {
    assert.doesNotMatch(PROBE_COMMAND, /\|\||&&/);
  });

  it('the probe command really prints Darwin under a POSIX shell on this Mac', { skip: process.platform !== 'darwin' }, () => {
    const r = spawnSync('/bin/sh', ['-c', PROBE_COMMAND], { encoding: 'utf8' });
    assert.equal(parseProbeOutput(r.stdout), 'mac');
  });
});

describe('device-side commands', () => {
  it('are single arguments that never contain a device id and name only the fixed folder', () => {
    for (const c of [versionCommand(), installCommand('0.1.0'), removeCommand()]) {
      assert.equal(typeof c, 'string');
      assert.match(c, /^\/bin\/sh -c '[^']*'$/, 'one POSIX shell with one quoted script');
      assert.match(c, /\$HOME\/\.fleet-dash/);
    }
  });

  it('refuse a version string that could carry shell syntax', () => {
    assert.throws(() => installCommand("1.0'; rm -rf ~; '"), /version/);
    assert.throws(() => installCommand(''), /version/);
    assert.throws(() => installCommand('a b'), /version/);
    assert.doesNotThrow(() => installCommand('1.2.3-rc.1+x'));
  });
});
