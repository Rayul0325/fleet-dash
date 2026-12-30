import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openConfig } from '../../hub/config/index.js';
import { createFakeSpawn } from '../../test/fixtures/fake-device/index.js';
import { EXIT } from './service.js';
import { tempDir } from './testkit.js';
import { dataDirRefusal, runUninstall } from './uninstall.js';

const IDS = ['m01', 'm02', 'm03', 'win1', 'win2', 'win3'];
const hostNames = () => [...IDS];

/**
 * A data folder with a settings file (m02 = the hub itself, m01, m03, win1 are Macs for this test, win1 is removed),
 * four fake homes that each hold a `~/.fleet-dash`, and a fake ssh.
 * @param {import('node:test').TestContext} t
 * @param {{unreachable?: boolean, serviceExit?: number}} [o]
 */
function setup(t, o = {}) {
  const root = tempDir(t);
  const repoRoot = join(root, 'repo');
  const dataDir = join(repoRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  const config = openConfig({ path: join(dataDir, 'settings.json'), hostNames, selfDeviceId: 'm02' });
  for (const id of ['m02', 'm01', 'm03', 'win1']) config.updateRuntime(id, { kind: 'mac' });
  config.removeDevice('win1');
  config.close();
  writeFileSync(join(dataDir, 'history.db'), 'x'.repeat(2048));
  writeFileSync(join(dataDir, 'hub.log'), '{"event":"start"}\n');
  const homes = { m02: join(root, 'h-hub'), m01: join(root, 'h-a'), m03: join(root, 'h-b'), 'win1': join(root, 'h-c') };
  for (const h of Object.values(homes)) {
    mkdirSync(join(h, '.fleet-dash'), { recursive: true });
    writeFileSync(join(h, '.fleet-dash', 'fleet-helper'), 'x');
  }
  const spawn = createFakeSpawn({
    devices: {
      m01: { kind: 'mac', home: homes.m01 },
      m03: { kind: 'mac', home: homes.m03, ...(o.unreachable === false ? {} : { connectError: 'timeout' }) },
      'win1': { kind: 'mac', home: homes['win1'] },
    },
    local: { collector: { kind: 'mac', seed: 1 } },
    mode: 'inproc',
  });
  /** @type {string[]} */ const outs = [];
  /** @type {string[]} */ const errs = [];
  let removeCalls = 0;
  /** @param {string[]} argv @param {Record<string, any>} [extra] */
  const run = (argv, extra = {}) => runUninstall({
    argv,
    env: { FLEET_DASH_HUB_ARGS: '' },
    repoRoot,
    out: (s) => outs.push(s),
    err: (s) => errs.push(s),
    interactive: false,
    home: join(root, 'some-home'),
    makeService: () => ({ remove: async () => { removeCalls += 1; return o.serviceExit ?? EXIT.OK; } }),
    environment: { hostNames, spawn, homeDir: homes.m02 },
    ...extra,
  });
  return { root, repoRoot, dataDir, homes, spawn, run, outs, errs, text: () => outs.join(''), errText: () => errs.join(''), removeCalls: () => removeCalls, has: (/** @type {keyof typeof homes} */ id) => existsSync(join(homes[id], '.fleet-dash')) };
}

test('uninstall: cleans the reachable Macs (removed device and the hub itself included) and names the one it could not reach', async (t) => {
  const s = setup(t);
  assert.equal(await s.run([]), EXIT.FAIL, 'a Mac was left, so the run is not a clean success');
  assert.ok(!s.has('m02') && !s.has('m01') && !s.has('win1'), 'cleaned');
  assert.ok(s.has('m03'), 'the unreachable Mac still has its folder');
  assert.match(s.text(), /지운 기기: .*m01/);
  assert.match(s.text(), /m02/);
  assert.match(s.text(), /win1/);
  assert.match(s.text(), /지우지 못한 기기: m03 — 접속되지 않음/);
  assert.equal(s.removeCalls(), 1, 'the service was removed first');
});

test('uninstall: without --purge-data the data folder is kept; the program folder is not deleted, its removal command is printed', async (t) => {
  const s = setup(t, { unreachable: false });
  assert.equal(await s.run([]), EXIT.OK);
  assert.ok(existsSync(join(s.dataDir, 'settings.json')) && existsSync(join(s.dataDir, 'history.db')), 'data kept');
  assert.match(s.text(), /그대로 둡니다/);
  assert.ok(existsSync(s.repoRoot), 'the program folder is still there');
  assert.ok(s.text().includes(`rm -rf '${s.repoRoot}'`), 'the one command is printed');
  assert.match(s.text(), /기록·설정 폴더(\(data\))?도 그 폴더 안에 있어/, 'warns that the kept data lies inside the program folder');
  assert.ok(!s.has('m03'));
});

test('uninstall --purge-data --yes: deletes the data folder and lists exactly what went', async (t) => {
  const s = setup(t, { unreachable: false });
  assert.equal(await s.run(['--purge-data', '--yes']), EXIT.OK);
  assert.ok(!existsSync(s.dataDir), 'data folder gone');
  assert.match(s.text(), /기록·설정 폴더를 지웠습니다/);
  for (const name of ['settings.json', 'history.db', 'hub.log']) assert.ok(s.text().includes(`- ${name} (`), `${name} listed`);
  assert.ok(existsSync(s.repoRoot), 'only the data folder, not the program folder');
});

test('uninstall --purge-data: a Mac that could not be cleaned keeps the data folder (its device list is the record for a retry)', async (t) => {
  const s = setup(t);
  assert.equal(await s.run(['--purge-data', '--yes']), EXIT.FAIL);
  assert.ok(existsSync(join(s.dataDir, 'settings.json')), 'kept');
  assert.match(s.errText(), /지우지 않았습니다/);
  assert.match(s.errText(), /m03|다시 실행/);
});

test('uninstall --purge-data without --yes and without a terminal is refused before anything changes', async (t) => {
  const s = setup(t, { unreachable: false });
  assert.equal(await s.run(['--purge-data']), EXIT.USAGE);
  assert.match(s.errText(), /--yes/);
  assert.equal(s.removeCalls(), 0, 'the service was not touched');
  assert.equal(s.spawn.calls.length, 0, 'no device was contacted');
  assert.ok(s.has('m01') && s.has('m02'));
  assert.ok(existsSync(s.dataDir));
});

test('uninstall --purge-data on a terminal asks first: no changes nothing, yes goes on', async (t) => {
  const s = setup(t, { unreachable: false });
  /** @type {string[]} */ const asked = [];
  assert.equal(await s.run(['--purge-data'], { interactive: true, confirm: async (q) => { asked.push(q); return false; } }), EXIT.FAIL);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes(s.dataDir), 'the question names the folder');
  assert.equal(s.removeCalls(), 0);
  assert.ok(existsSync(s.dataDir) && s.has('m01'));
  assert.equal(await s.run(['--purge-data'], { interactive: true, confirm: async () => true }), EXIT.OK);
  assert.ok(!existsSync(s.dataDir));
});

test('uninstall: when the service cannot be removed nothing on the devices is touched', async (t) => {
  const s = setup(t, { unreachable: false, serviceExit: EXIT.FAIL });
  assert.equal(await s.run([]), EXIT.FAIL);
  assert.equal(s.spawn.calls.length, 0);
  assert.ok(s.has('m01') && s.has('m02'));
});

test('uninstall: works with no settings file (nothing to clean, no device contacted)', async (t) => {
  const s = setup(t);
  const { rmSync } = await import('node:fs');
  rmSync(join(s.dataDir, 'settings.json'));
  assert.equal(await s.run([]), EXIT.OK);
  assert.match(s.text(), /설정 파일이 없어서/);
  assert.equal(s.spawn.calls.length, 0);
  assert.ok(!existsSync(join(s.dataDir, 'settings.json')), 'no settings file was created');
  assert.equal(s.removeCalls(), 1);
});

test('uninstall: an unreadable settings file stops the device cleaning and keeps the data even with --purge-data --yes', async (t) => {
  const s = setup(t, { unreachable: false });
  writeFileSync(join(s.dataDir, 'settings.json'), '{ not json');
  assert.equal(await s.run(['--purge-data', '--yes']), EXIT.FAIL);
  assert.equal(readFileSync(join(s.dataDir, 'settings.json'), 'utf8'), '{ not json', 'not overwritten');
  assert.ok(existsSync(join(s.dataDir, 'history.db')));
  assert.match(s.errText(), /기기 목록을 읽지 못해/);
  assert.ok(s.has('m01'));
});

test('uninstall --purge-data: a folder that does not look like ours is not deleted', async (t) => {
  const s = setup(t);
  const { rmSync } = await import('node:fs');
  rmSync(join(s.dataDir, 'settings.json'));
  rmSync(join(s.dataDir, 'history.db'));
  rmSync(join(s.dataDir, 'hub.log'));
  writeFileSync(join(s.dataDir, 'my-notes.txt'), 'private');
  assert.equal(await s.run(['--purge-data', '--yes']), EXIT.FAIL);
  assert.ok(existsSync(join(s.dataDir, 'my-notes.txt')));
  assert.match(s.errText(), /fleet-dash 기록 폴더로 보이지 않아/);
});

test('dataDirRefusal: never the root, a home folder or a shallow path', (t) => {
  const root = tempDir(t);
  assert.match(dataDirRefusal('/', root) ?? '', /지우면 안 되는/);
  assert.match(dataDirRefusal(root, root) ?? '', /지우면 안 되는/);
  assert.match(dataDirRefusal('/Users', root) ?? '', /지우면 안 되는/);
  const ok = join(root, 'a', 'data');
  mkdirSync(ok, { recursive: true });
  assert.equal(dataDirRefusal(ok, root), null, 'empty is fine');
});

test('uninstall: argument errors are exit 2 with the usage; --help is exit 0; a bad hub option is exit 2', async (t) => {
  const s = setup(t);
  assert.equal(await s.run(['--nope']), EXIT.USAGE);
  assert.match(s.errText(), /사용법: fleet-dash uninstall/);
  assert.equal(await s.run(['extra']), EXIT.USAGE);
  assert.equal(await s.run(['--help']), EXIT.OK);
  assert.match(s.text(), /--purge-data/);
  assert.equal(await s.run([], { env: { FLEET_DASH_HUB_ARGS: '--port 9' } }), EXIT.USAGE);
  assert.equal(s.removeCalls(), 0);
  assert.equal(s.spawn.calls.length, 0);
});

test('uninstall --dev: uses the fake devices of development mode (no real ssh) on the folder given by --data-dir', async (t) => {
  const root = tempDir(t);
  const dataDir = join(root, 'dev data');
  mkdirSync(dataDir, { recursive: true });
  const config = openConfig({ path: join(dataDir, 'settings.json'), hostNames, selfDeviceId: 'm02' });
  for (const id of ['m02', 'm01', 'm03']) config.updateRuntime(id, { kind: 'mac' });
  config.close();
  const fakeHome = join(dataDir, 'dev-homes', 'm01', '.fleet-dash');
  mkdirSync(fakeHome, { recursive: true });
  /** @type {string[]} */ const outs = [];
  const code = await runUninstall({
    argv: [],
    env: { FLEET_DASH_HUB_ARGS: `--dev --data-dir "${dataDir}"` },
    repoRoot: join(root, 'repo'),
    out: (x) => outs.push(x),
    err: (x) => outs.push(x),
    interactive: false,
    makeService: () => ({ remove: async () => EXIT.OK }),
  });
  assert.equal(code, EXIT.OK, outs.join(''));
  assert.match(outs.join(''), /지운 기기: m01, m02, m03|지운 기기: .*m01/);
  assert.ok(!existsSync(fakeHome), 'the fake device folder was cleaned');
  assert.ok(existsSync(join(dataDir, 'settings.json')), 'data kept');
});
