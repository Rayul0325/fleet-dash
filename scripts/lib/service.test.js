import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXIT, LOG_NAME, LOG_ROTATE_BYTES, createService } from './service.js';
import { parsePlist } from './plist.js';
import { fakeFetch, fakeLaunchctl, makeInstallFolder, tempDir } from './testkit.js';

const LABEL = 'com.rayul.fleet-dash-unit-test';

/**
 * @param {import('node:test').TestContext} t
 * @param {{env?: Record<string, string>, failBootstrap?: string, fetchAnswer?: () => any}} [o]
 */
function setup(t, o = {}) {
  const root = tempDir(t);
  const repoRoot = join(root, 'my apps & more', 'fleet-dash');
  makeInstallFolder(repoRoot);
  const home = join(root, 'home');
  const fake = fakeLaunchctl(`gui/501/${LABEL}`, { failBootstrap: o.failBootstrap });
  /** @type {string[]} */ const outs = [];
  /** @type {string[]} */ const errs = [];
  const env = { FLEET_DASH_LABEL: LABEL, FLEET_DASH_HUB_ARGS: '--dev', ...o.env };
  let sleeps = 0;
  const make = (/** @type {Record<string, string>} */ extraEnv = {}) =>
    createService({
      env: { ...env, ...extraEnv },
      repoRoot,
      nodePath: '/opt/node 22/bin/node',
      home,
      uid: 501,
      run: fake.run,
      out: (s) => outs.push(s),
      err: (s) => errs.push(s),
      sleep: async () => { sleeps += 1; },
      fetch: fakeFetch(o.fetchAnswer ?? (() => ({ status: 200, body: { devices: [{ id: 'm01' }, { id: 'm02' }], urls: ['http://127.0.0.1:4780/', 'http://100.64.0.5:4780/'] } }))),
      pollMs: 1,
      settleMs: 30,
    });
  const plistPath = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  return { root, repoRoot, home, fake, make, outs, errs, plistPath, sleeps: () => sleeps, dataDev: join(repoRoot, 'data-dev') };
}

test('install: writes the property list from the real paths, registers once, and a second install changes nothing', async (t) => {
  const s = setup(t);
  const svc = s.make();
  assert.equal(await svc.install(), EXIT.OK);
  assert.deepEqual(s.fake.verbs().filter((v) => v === 'bootstrap'), ['bootstrap']);
  const parsed = parsePlist(readFileSync(s.plistPath, 'utf8'));
  assert.equal(parsed?.label, LABEL);
  assert.equal(parsed?.nodePath, '/opt/node 22/bin/node');
  assert.equal(parsed?.repoRoot, s.repoRoot);
  assert.equal(parsed?.mainJs, join(s.repoRoot, 'hub', 'main.js'));
  assert.equal(parsed?.port, 4780, 'default port');
  assert.deepEqual(parsed?.hubArgs, ['--dev']);
  assert.equal(parsed?.logFile, join(s.dataDev, LOG_NAME), 'the log lies in the data folder of this mode');
  assert.ok(existsSync(s.dataDev), 'the data folder exists before launchd opens the log in it');
  assert.equal(statSync(s.plistPath).mode & 0o777, 0o644);
  assert.ok(s.fake.state.loaded && s.fake.state.pid !== null);
  const pid = s.fake.state.pid;

  s.fake.state.calls.length = 0;
  assert.equal(await s.make().install(), EXIT.OK);
  assert.deepEqual(s.fake.verbs().filter((v) => v !== 'print'), [], 'nothing registered again, nothing restarted');
  assert.equal(s.fake.state.pid, pid);
  assert.match(s.outs.join(''), /이미 등록/);
});

test('install: a changed port or hub option registers the new property list', async (t) => {
  const s = setup(t);
  assert.equal(await s.make().install(), EXIT.OK);
  const before = s.fake.state.pid;
  assert.equal(await s.make({ FLEET_DASH_PORT: '4791' }).install(), EXIT.OK);
  assert.equal(parsePlist(readFileSync(s.plistPath, 'utf8'))?.port, 4791);
  assert.notEqual(s.fake.state.pid, before, 'a new process runs with the new list');
  assert.ok(s.fake.verbs().includes('bootout'));
});

test('install: default label, bad environment values and a folder without the hub are refused with exit 1', async (t) => {
  const s = setup(t);
  assert.equal(createService({ env: {}, repoRoot: s.repoRoot, nodePath: '/n', home: s.home, uid: 501, run: s.fake.run, out() {}, err() {}, sleep: async () => {}, fetch: globalThis.fetch }).label, 'com.rayul.fleet-dash');
  assert.throws(() => s.make({ FLEET_DASH_LABEL: 'no good' }), /서비스 이름/);
  assert.equal(await s.make({ FLEET_DASH_PORT: '99999' }).install(), EXIT.FAIL);
  assert.equal(await s.make({ FLEET_DASH_HUB_ARGS: '--port 5' }).install(), EXIT.FAIL);
  assert.equal(await s.make({ FLEET_DASH_HUB_ARGS: '--bogus' }).install(), EXIT.FAIL);
  assert.ok(!existsSync(s.plistPath), 'nothing was written');
  assert.match(s.errs.join(''), /FLEET_DASH_PORT|포트/);
});

test('install: without a login session (bootstrap error 125) it says so and exits 1', async (t) => {
  const s = setup(t, { failBootstrap: 'Bootstrap failed: 125: Domain does not support specified action' });
  assert.equal(await s.make().install(), EXIT.FAIL);
  assert.match(s.errs.join(''), /로그인/);
});

test('stop: boots the job out and it stays out; stopping a stopped service is exit 0 and does nothing', async (t) => {
  const s = setup(t);
  const svc = s.make();
  await svc.install();
  assert.equal(await svc.stop(), EXIT.OK);
  assert.equal(s.fake.state.loaded, false, 'not registered with launchd any more, so nothing restarts it');
  assert.ok(existsSync(s.plistPath), 'the property list stays for the next start');
  s.fake.state.calls.length = 0;
  assert.equal(await svc.stop(), EXIT.OK);
  assert.deepEqual(s.fake.verbs().filter((v) => v !== 'print'), []);
  assert.match(s.outs.join(''), /이미 멈춰/);
});

test('start: registers again after a stop; does nothing when it is running; refuses when never installed', async (t) => {
  const s = setup(t);
  assert.equal(await s.make().start(), EXIT.FAIL, 'no property list yet');
  assert.match(s.errs.join(''), /install/);
  const svc = s.make();
  await svc.install();
  await svc.stop();
  assert.equal(await svc.start(), EXIT.OK);
  assert.ok(s.fake.state.loaded && s.fake.state.pid !== null);
  const pid = s.fake.state.pid;
  s.fake.state.calls.length = 0;
  assert.equal(await svc.start(), EXIT.OK);
  assert.deepEqual(s.fake.verbs().filter((v) => v !== 'print'), [], 'running: no bootstrap, no kickstart');
  assert.equal(s.fake.state.pid, pid);
});

test('start: a job that is registered but not running is kicked', async (t) => {
  const s = setup(t);
  const svc = s.make();
  await svc.install();
  s.fake.state.pid = null; // launchd keeps the job but no process runs (for example between throttled restarts)
  assert.equal(await svc.start(), EXIT.OK);
  assert.ok(s.fake.verbs().includes('kickstart'));
  assert.notEqual(s.fake.state.pid, null);
});

test('restart: kickstart -k gives a new process; when stopped it registers; without install it fails', async (t) => {
  const s = setup(t);
  assert.equal(await s.make().restart(), EXIT.FAIL);
  const svc = s.make();
  await svc.install();
  const pid = s.fake.state.pid;
  assert.equal(await svc.restart(), EXIT.OK);
  assert.deepEqual(s.fake.state.calls.filter((c) => c[0] === 'kickstart'), [['kickstart', '-k', `gui/501/${LABEL}`]]);
  assert.notEqual(s.fake.state.pid, pid);
  await svc.stop();
  assert.equal(await svc.restart(), EXIT.OK);
  assert.ok(s.fake.state.loaded);
});

test('restart with a new FLEET_DASH_PORT (fleet-dash --port N restart) re-registers with that port', async (t) => {
  const s = setup(t);
  await s.make().install();
  assert.equal(await s.make({ FLEET_DASH_PORT: '4802' }).restart(), EXIT.OK);
  assert.equal(parsePlist(readFileSync(s.plistPath, 'utf8'))?.port, 4802);
  assert.deepEqual(parsePlist(readFileSync(s.plistPath, 'utf8'))?.hubArgs, ['--dev'], 'the other options are kept');
  assert.equal(s.fake.state.loaded, true);
});

test('remove: boots out and deletes the property list; running it again is exit 0', async (t) => {
  const s = setup(t);
  const svc = s.make();
  await svc.install();
  assert.equal(await svc.remove(), EXIT.OK);
  assert.equal(s.fake.state.loaded, false);
  assert.ok(!existsSync(s.plistPath));
  assert.ok(existsSync(s.dataDev), 'the data folder is not touched');
  s.outs.length = 0;
  assert.equal(await svc.remove(), EXIT.OK);
  assert.match(s.outs.join(''), /등록된 서비스가 없습니다/);
});

test('remove also works when only the property list is left (the job is not registered)', async (t) => {
  const s = setup(t);
  const svc = s.make();
  await svc.install();
  await svc.stop();
  assert.equal(await svc.remove(), EXIT.OK);
  assert.ok(!existsSync(s.plistPath));
});

test('log: a launchd output file over the limit becomes <name>.1 on start, replacing an older copy; a small one stays', async (t) => {
  const s = setup(t);
  const svc = s.make();
  await svc.install();
  await svc.stop();
  const log = join(s.dataDev, LOG_NAME);
  writeFileSync(log, 'x'.repeat(LOG_ROTATE_BYTES + 1));
  writeFileSync(`${log}.1`, 'older');
  assert.equal(await svc.start(), EXIT.OK);
  assert.ok(!existsSync(log), 'a fresh file is made by launchd on spawn, not by us');
  assert.equal(statSync(`${log}.1`).size, LOG_ROTATE_BYTES + 1, 'the big one is the kept copy');
  await svc.stop();
  writeFileSync(log, 'small');
  assert.equal(await svc.start(), EXIT.OK);
  assert.equal(readFileSync(log, 'utf8'), 'small', 'under the limit: left alone');
});

test('log: restart rotates too', async (t) => {
  const s = setup(t);
  const svc = s.make();
  await svc.install();
  const log = join(s.dataDev, LOG_NAME);
  writeFileSync(log, 'y'.repeat(LOG_ROTATE_BYTES + 5));
  assert.equal(await svc.restart(), EXIT.OK);
  assert.ok(existsSync(`${log}.1`));
  assert.ok(!existsSync(log));
});

test('log file follows --data-dir (a relative one is relative to the install folder) and the mode', async (t) => {
  const s = setup(t, { env: { FLEET_DASH_HUB_ARGS: '--data-dir "my data"' } });
  await s.make().install();
  assert.equal(parsePlist(readFileSync(s.plistPath, 'utf8'))?.logFile, join(s.repoRoot, 'my data', LOG_NAME));
  const p = setup(t, { env: { FLEET_DASH_HUB_ARGS: '' } });
  await p.make().install();
  assert.equal(parsePlist(readFileSync(p.plistPath, 'utf8'))?.logFile, join(p.repoRoot, 'data', LOG_NAME), 'production: <install>/data');
});

test('status: exit codes tell not registered (1), stopped (3), not answering (4), wrong port (5) and fine (0)', async (t) => {
  /** @type {any} */ let answer = { status: 200, body: { devices: [{ id: 'm01' }], urls: ['http://127.0.0.1:4780/'] } };
  const s = setup(t, { fetchAnswer: () => answer });
  const svc = s.make();
  assert.equal(await svc.status(), EXIT.FAIL, 'not registered');
  await svc.install();
  assert.equal(await svc.status(), EXIT.OK);
  assert.match(s.outs.join(''), /기기 1대: m01/);
  assert.match(s.outs.join(''), /http:\/\/127\.0\.0\.1:4780\//);
  answer = null;
  assert.equal(await svc.status(), EXIT.NOT_ANSWERING);
  answer = { status: 503, body: {} };
  assert.equal(await svc.status(), EXIT.NOT_ANSWERING);
  answer = { status: 200, body: { devices: [] } };
  assert.equal(await svc.status(), EXIT.OK, 'an empty device list is still an answer');
  assert.equal(await s.make({ FLEET_DASH_PORT: '4999' }).status(), EXIT.PORT_MISMATCH);
  assert.equal(await s.make({ FLEET_DASH_PORT: '4780' }).status(), EXIT.OK);
  await svc.stop();
  assert.equal(await svc.status(), EXIT.NOT_RUNNING, 'property list present, job down');
});

test('status: a stopped service with a property list is exit 3, and --wait polls until the answer comes', async (t) => {
  let calls = 0;
  const s = setup(t, { fetchAnswer: () => { calls += 1; return calls < 3 ? null : { status: 200, body: { devices: [{ id: 'm01' }] } }; } });
  const svc = s.make();
  await svc.install();
  await svc.stop();
  s.outs.length = 0;
  assert.equal(await svc.status(), EXIT.NOT_RUNNING);
  await svc.start();
  calls = 0;
  assert.equal(await svc.status({ wait: 1 }), EXIT.OK, 'answered on the third try');
  assert.ok(calls >= 3);
});
