// The command-line tool against a real hub started in-process in development mode
// (six fake devices, loopback only, a temporary data folder, no ssh). Also runs the real executable.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHub } from '../hub/main.js';
import { EXIT } from './cli.js';
import { runFake, tempDir, writeScript } from './testkit.js';

const BIN_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = join(BIN_DIR, '..');

/** A hub in development mode on a free port with a temporary data folder. */
async function devHub(t) {
  const tmp = tempDir('fd-bin-hub-');
  const hub = await startHub({ dev: true, port: 0, dataDir: tmp.dir, out: () => {} });
  let stopped = false;
  t.after(async () => {
    if (!stopped) await hub.stop();
    tmp.cleanup();
  });
  const cli = (...argv) => runFake([...argv, '--port', String(hub.port)], { fetch: globalThis.fetch });
  const state = async () => (await fetch(`http://127.0.0.1:${hub.port}/api/state`)).json();
  return { hub, cli, state, stop: async () => { stopped = true; await hub.stop(); } };
}

/** A port nobody listens on. */
async function closedPort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

test('a real development hub: status, device list, remove and add back, remove self, settings', async (t) => {
  const { hub, cli, state } = await devHub(t);

  // status
  let r = await cli('status');
  assert.equal(r.status, EXIT.OK, r.err);
  assert.match(r.out, new RegExp(`본체: 실행 중 \\(http://127\\.0\\.0\\.1:${hub.port}/\\)`));
  for (const id of ['m01', 'm02', 'm03', 'win1', 'win2', 'win3']) assert.match(r.out, new RegExp(`\\s${id}\\s`), id);
  assert.match(r.out, /진행 중인 경고: \d+개/);

  // device list: in order, with kind and status
  r = await cli('device', 'list');
  assert.equal(r.status, EXIT.OK, r.err);
  const ids = r.out.trimEnd().split('\n').slice(1).map((l) => l.split(/\s+/)[0]);
  assert.deepEqual(ids, ['m01', 'm02', 'm03', 'win1', 'win2', 'win3']);

  // remove a device that is not the hub itself; the hub really drops it
  r = await cli('device', 'remove', 'm03');
  assert.equal(r.status, EXIT.OK, r.err);
  assert.match(r.out, /'m03' 기기를 목록에서 뺐습니다/);
  assert.ok(!(await state()).devices.some((d) => d.id === 'm03'));
  assert.ok(!(await cli('device', 'list')).out.includes('m03'));

  // the removed name is offered again by the hub, marked as removed
  r = await cli('device', 'add', 'no-such-host');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: unknown_host_name/);
  assert.match(r.err, /m03 {2}\(전에 뺀 기기/);

  // invalid name and duplicate come back unchanged from the hub
  r = await cli('device', 'add', '-bad-name');
  assert.equal(r.status, EXIT.USAGE); // an option-looking word never reaches the hub
  r = await cli('device', 'add', 'bad name');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: invalid_name/);
  r = await cli('device', 'add', 'm01');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: duplicate/);

  // add it back: it is listed again
  r = await cli('device', 'add', 'm03');
  assert.equal(r.status, EXIT.OK, r.err);
  assert.match(r.out, /'m03' 기기를 추가했습니다/);
  assert.ok((await state()).devices.some((d) => d.id === 'm03'));

  // the hub's own device cannot be removed
  r = await cli('device', 'remove', 'm02');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: cannot_remove_self/);
  assert.ok((await state()).devices.some((d) => d.id === 'm02' && d.local === true));

  // and a device that does not exist
  r = await cli('device', 'remove', 'ghost');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: not_found/);

  // settings get: every name
  r = await cli('settings', 'get');
  assert.equal(r.status, EXIT.OK, r.err);
  assert.equal(r.out.trimEnd().split('\n').length, 12);
  assert.match(r.out, /retentionDays\s+30 일/);
  assert.match(r.out, /rule\.gpu-temp\.threshold\s+85 °C/);

  // settings set: a rule threshold really changes in the hub
  r = await cli('settings', 'set', 'rule.gpu-temp.threshold', '81.5');
  assert.equal(r.status, EXIT.OK, r.err);
  let rule = (await state()).settings.warningRules.find((x) => x.id === 'gpu-temp');
  assert.equal(rule.threshold, 81.5);
  assert.equal(rule.sustainSec, 30);
  r = await cli('settings', 'set', 'rule.gpu-temp.sustainSec', '45');
  assert.equal(r.status, EXIT.OK, r.err);
  rule = (await state()).settings.warningRules.find((x) => x.id === 'gpu-temp');
  assert.deepEqual([rule.threshold, rule.sustainSec], [81.5, 45]);
  r = await cli('settings', 'get');
  assert.match(r.out, /rule\.gpu-temp\.threshold\s+81\.5 °C/);
  assert.match(r.out, /rule\.gpu-temp\.sustainSec\s+45 초/);

  // the hub's own value check shows through unchanged, and nothing changes
  r = await cli('settings', 'set', 'rule.gpu-temp.sustainSec', '1.5');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /지속 시간\(초\)은 0 이상의 정수여야 합니다/);
  assert.match(r.err, /오류 코드: bad_request/);
  rule = (await state()).settings.warningRules.find((x) => x.id === 'gpu-temp');
  assert.equal(rule.sustainSec, 45);
});

test('a real development hub: shortening the retention is refused without --yes, done with --yes', async (t) => {
  const { cli, state } = await devHub(t);
  assert.equal((await state()).settings.retentionDays, 30);

  let r = await cli('settings', 'set', 'retentionDays', '10');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: confirm_required/);
  assert.match(r.err, /10일보다 오래된 기록/);
  assert.match(r.err, /해당하는 기기: \d+개/);
  assert.match(r.err, /--yes/);
  assert.equal((await state()).settings.retentionDays, 30, 'nothing changed without --yes');

  r = await cli('settings', 'set', 'retentionDays', '10', '--yes');
  assert.equal(r.status, EXIT.OK, r.err);
  assert.match(r.out, /retentionDays = 10 일/);
  assert.equal((await state()).settings.retentionDays, 10, 'changed with --yes');

  // raising needs no --yes
  r = await cli('settings', 'set', 'retentionDays', '20');
  assert.equal(r.status, EXIT.OK, r.err);
  assert.equal((await state()).settings.retentionDays, 20);

  // the hub's range error comes through unchanged
  r = await cli('settings', 'set', 'retentionDays', '9999');
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류 코드: bad_request/);
  assert.equal((await state()).settings.retentionDays, 20);
});

test('the hub is not running: a closed port gives exit 3 for every hub command', async () => {
  const port = await closedPort();
  for (const argv of [['status'], ['device', 'list'], ['device', 'add', 'm03'], ['device', 'remove', 'm03'], ['settings', 'get'], ['settings', 'set', 'retentionDays', '9']]) {
    const r = await runFake([...argv, '--port', String(port)], { fetch: globalThis.fetch });
    assert.equal(r.status, EXIT.HUB_DOWN, argv.join(' '));
    assert.match(r.err, /본체가 켜져 있지 않습니다/);
    assert.match(r.err, new RegExp(`127\\.0\\.0\\.1:${port}`));
  }
});

test('the hub stops while the tool is talking to it: exit 3, not a crash', async (t) => {
  const { cli, stop } = await devHub(t);
  assert.equal((await cli('status')).status, 0);
  await stop();
  assert.equal((await cli('status')).status, EXIT.HUB_DOWN);
});

// ---------------------------------------------------------------- the real executable

test('bin/fleet-dash is an executable Node script with a shebang (mode 755)', () => {
  const file = join(BIN_DIR, 'fleet-dash');
  assert.equal(statSync(file).mode & 0o777, 0o755);
  assert.equal(readFileSync(file, 'utf8').split('\n')[0], '#!/usr/bin/env node');
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.bin['fleet-dash'], 'bin/fleet-dash');
});

/** Copy the tool into a throw-away repository root so `scripts/` is under the test's control. */
function copyTool(dir) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  mkdirSync(join(dir, 'hub'), { recursive: true });
  for (const f of ['fleet-dash', 'cli.js', 'text.js']) copyFileSync(join(BIN_DIR, f), join(dir, 'bin', f));
  chmodSync(join(dir, 'bin', 'fleet-dash'), 0o755);
  copyFileSync(join(REPO, 'hub', 'contract.js'), join(dir, 'hub', 'contract.js'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
}

/** Run an executable as a child process; resolves with its exit status and output. */
function exec(file, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnChild(file, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, out, err }));
  });
}

test('real executable: help exits 0 with Korean usage; wrong usage exits 2', async () => {
  const exe = join(BIN_DIR, 'fleet-dash');
  let r = await exec(exe, []);
  assert.equal(r.status, 0);
  assert.match(r.out, /사용법: fleet-dash/);
  r = await exec(exe, ['--help']);
  assert.equal(r.status, 0);
  r = await exec(exe, ['device', 'add']);
  assert.equal(r.status, 2);
  assert.match(r.err, /기기 ID 하나를 적어 주세요/);
});

test('real executable: hub not running exits 3 and finishes promptly', async () => {
  const port = await closedPort();
  const t0 = Date.now();
  const r = await exec(join(BIN_DIR, 'fleet-dash'), ['status', '--port', String(port)]);
  assert.equal(r.status, 3);
  assert.match(r.err, /본체가 켜져 있지 않습니다/);
  assert.ok(Date.now() - t0 < 5000, 'no lingering sockets keep the process alive');
});

test('real executable against a real development hub: status and device list', async (t) => {
  const { hub } = await devHub(t);
  const exe = join(BIN_DIR, 'fleet-dash');
  let r = await exec(exe, ['status', '--port', String(hub.port)]);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /본체: 실행 중/);
  assert.match(r.out, /win2/);
  r = await exec(exe, ['device', 'list'], { FLEET_DASH_PORT: String(hub.port) });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /m02/);
  r = await exec(exe, ['device', 'remove', 'm02', '--port', String(hub.port)]);
  assert.equal(r.status, 1);
  assert.match(r.err, /cannot_remove_self/);
});

test('real executable: start/stop/restart/uninstall without scripts exit 4; with fake scripts the arguments and the status pass through', async () => {
  const t = tempDir('fd-bin-root-');
  try {
    copyTool(t.dir);
    const exe = join(t.dir, 'bin', 'fleet-dash');
    for (const argv of [['start'], ['stop'], ['restart'], ['uninstall'], ['uninstall', '--purge-data']]) {
      const r = await exec(exe, argv);
      assert.equal(r.status, EXIT.NOT_INSTALLED, argv.join(' '));
      assert.match(r.err, /^아직 설치되지 않았습니다\./);
    }
    const log = join(t.dir, 'calls.log');
    writeScript(t.dir, 'service', `echo "service $*" >> "${log}"\necho "from service: $1"\necho "service err" >&2\nexit \${FAKE_EXIT:-0}`);
    writeScript(t.dir, 'uninstall', `echo "uninstall $*" >> "${log}"\nexit 9`);
    let r = await exec(exe, ['restart'], { FAKE_EXIT: '5' });
    assert.equal(r.status, 5);
    assert.equal(r.out, 'from service: restart\n', 'output of the script is passed through');
    assert.equal(r.err, 'service err\n');
    r = await exec(exe, ['start'], { FAKE_EXIT: '0' });
    assert.equal(r.status, 0);
    r = await exec(exe, ['uninstall', '--purge-data']);
    assert.equal(r.status, 9);
    assert.equal(readFileSync(log, 'utf8'), 'service restart\nservice start\nuninstall --purge-data\n');
  } finally { t.cleanup(); }
});

test('real executable run through a symbolic link finds the repository scripts next to the real file', async () => {
  const t = tempDir('fd-bin-link-');
  try {
    copyTool(t.dir);
    writeScript(t.dir, 'service', 'echo linked-ok');
    const { symlinkSync } = await import('node:fs');
    const linkDir = join(t.dir, 'elsewhere');
    mkdirSync(linkDir);
    symlinkSync(join(t.dir, 'bin', 'fleet-dash'), join(linkDir, 'fleet-dash'));
    const r = await exec(join(linkDir, 'fleet-dash'), ['start']);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /linked-ok/);
  } finally { t.cleanup(); }
});
