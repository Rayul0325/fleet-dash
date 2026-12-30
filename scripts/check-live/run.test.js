// runCheck against fake devices and stub probes: the order of events, the verdict, the exit code and
// the clean-up, without ssh and without a real machine. Nothing here uses a fixed port or a long sleep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeSpawn } from '../../test/fixtures/fake-device/index.js';
import { FAST, fakeHelperBinary, makeHome } from '../../hub/connect/testkit.js';
import { runCheck } from './run.js';
import { renderReport } from './render.js';

const FAST_COLLECTOR = { intervalMs: 25, procsIntervalMs: 80, slowEvery: 3 };
const IDS = ['m01', 'm02', 'm03', 'win1', 'win2', 'win3'];

/** Fake devices that look like the real ones closely enough for the expectations table. */
function fleet(t, { down = true } = {}) {
  const homes = { m01: makeHome(t, 'm01'), m02: makeHome(t, 'm02') };
  const devices = {
    m01: { kind: 'mac', home: homes.m01, collector: { ...FAST_COLLECTOR, kind: 'mac', seed: 1 } },
    m02: { kind: 'mac', home: homes.m02, collector: { ...FAST_COLLECTOR, kind: 'mac', seed: 2 } },
    win1: { kind: 'windows', collector: { ...FAST_COLLECTOR, kind: 'windows', seed: 3 } },
    win3: { kind: 'windows', collector: { ...FAST_COLLECTOR, kind: 'windows', seed: 4 } },
    win2: { kind: 'windows', connectError: down ? 'timeout' : null, collector: { ...FAST_COLLECTOR, kind: 'windows', seed: 5 } },
  };
  const spawn = createFakeSpawn({ devices, local: { collector: { ...FAST_COLLECTOR, seed: 6 } } });
  const helperDir = makeHome(t, 'build');
  const bin = fakeHelperBinary(helperDir, '9.9.9');
  return { homes, devices, spawn, helper: { version: '9.9.9', build: async () => ({ ok: true, binaryPath: bin, version: '9.9.9' }) } };
}

/** probes that answer from memory */
function stubProbes({ windowsChange = false, leftover = [], macHomeFiles = ['fleet-helper', 'VERSION'] } = {}) {
  const calls = [];
  const emptyWin = { now: 0, ownPid: 1, temp: { files: 5, newestMs: 1000, capped: false, recent: [] }, profile: [], psCache: [], procs: [] };
  return {
    calls,
    async windowsSnapshot(id, o) { calls.push(['windowsSnapshot', id, o?.sinceMs]); return { ok: true, snapshot: windowsChange && calls.filter((c) => c[1] === id).length > 1 ? { ...emptyWin, temp: { files: 6, newestMs: 2000, capped: false, recent: [] } } : emptyWin }; },
    async macFolder(id) { calls.push(['macFolder', id]); return { ok: true, listing: { present: macHomeFiles.length > 0, files: macHomeFiles.map((name) => ({ name, size: 1, mode: '-rwx------' })), version: '9.9.9', homeChanged: [] } }; },
    async macCostSample(id) { calls.push(['macCostSample', id]); return { ok: false, error: 'stub' }; },
    async macAlive(id) { calls.push(['macAlive', id]); return { ok: true, alive: [], suspects: leftover }; },
  };
}

const base = (t, extra = {}) => {
  const f = fleet(t, extra.fleet);
  const selfHome = makeHome(t, 'self'); // the hub's own device: its helper goes here, never into the real home folder
  return {
    seconds: 1.2, selfDeviceId: 'm03', settleMs: 0, costFirstAtMs: 300, costLastBeforeEndMs: 150, log: () => {}, listChildren: async () => [],
    limits: { onlineLimitMs: 5000, unreachableLimitMs: 5000 },
    startHubOptions: { spawn: f.spawn, helper: f.helper, hostNames: () => IDS, manager: { ...FAST, homeDir: selfHome } },
    probes: stubProbes(extra.probes),
    ...extra.options,
  };
};

test('runCheck: fake fleet with one device down -> every device judged, report renders, data folder removed', async (t) => {
  const before = readdirSync(tmpdir()).filter((n) => n.startsWith('fleet-dash-check-'));
  // the test must never write into the real ~/.fleet-dash of this computer (the helper of the hub's own device)
  const realFolder = join(homedir(), '.fleet-dash');
  const realStamp = () => (existsSync(realFolder) ? readdirSync(realFolder).map((n) => `${n}:${statSync(join(realFolder, n)).mtimeMs}`).sort().join('|') : 'absent');
  const realBefore = realStamp();
  // longer watch than the other tests: this one needs every fake Mac to finish its helper install and go online, even on a loaded machine
  const result = await runCheck(base(t, { options: { seconds: 4, costFirstAtMs: 1500, costLastBeforeEndMs: 300 } }));
  assert.equal(realStamp(), realBefore, 'the real ~/.fleet-dash was touched by the test');
  assert.equal(result.schema, 1);
  assert.deepEqual(result.devices.map((d) => d.id).sort(), [...IDS].sort());
  const byId = Object.fromEntries(result.devices.map((d) => [d.id, d]));
  assert.equal(byId['win2'].finalStatus, 'unreachable');
  assert.equal(byId['win2'].pass, true, JSON.stringify(byId['win2'].checks.filter((c) => !c.ok)));
  for (const id of ['m01', 'm02', 'win1', 'win3']) assert.equal(byId[id].finalStatus, 'online', id);
  assert.ok(byId.m01.samples.count >= 1, `samples: ${byId.m01.samples.count}`); // how many depends on machine load
  const text = renderReport(result);
  assert.match(text, /1\) 기기별 판정표/);
  assert.match(text, /win2/);
  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('fleet-dash-check-'));
  assert.deepEqual(after.filter((n) => !before.includes(n)), [], 'temporary data folder left behind');
});

test('runCheck: a device that should answer but is unreachable fails the whole check (exit code 1)', async (t) => {
  const o = base(t);
  const f = fleet(t);
  f.devices['win1'].connectError = 'timeout';
  const result = await runCheck({ ...o, startHubOptions: { ...o.startHubOptions, spawn: createFakeSpawn({ devices: f.devices, local: { collector: FAST_COLLECTOR } }), helper: f.helper } });
  const d4091 = result.devices.find((d) => d.id === 'win1');
  assert.equal(d4091.finalStatus, 'unreachable');
  assert.equal(d4091.pass, false);
  assert.equal(result.pass, false);
  assert.equal(result.exitCode, 1);
});

test('runCheck: a win2 that answers is judged like any online Windows PC, not by the unreachable rule', async (t) => {
  const result = await runCheck(base(t, { fleet: { down: false } }));
  const d = result.devices.find((x) => x.id === 'win2');
  assert.equal(d.finalStatus, 'online');
  // the fake's thin spec card fails the value-name rules, which is fine here: it proves the full set applies
  assert.ok(d.checks.some((c) => c.id === 'series-missing'), 'an online win2 is held to the full set of checks');
  assert.ok(!d.checks.some((c) => c.id === 'unreachable'), 'and not to the unreachable rule');
});

test('runCheck: a change on a Windows PC makes the check fail', async (t) => {
  const result = await runCheck(base(t, { probes: { windowsChange: true } }));
  assert.equal(result.pass, false);
  assert.equal(result.exitCode, 1);
  assert.ok(result.windowsChecks.some((c) => !c.ok && c.severity !== 'note'), JSON.stringify(result.windowsChecks));
});

test('runCheck: a leftover process on a Mac makes the check fail', async (t) => {
  const result = await runCheck(base(t, { probes: { leftover: [{ pid: 123, name: 'perl' }] } }));
  assert.equal(result.pass, false);
  assert.ok(result.macChecks.some((c) => !c.ok && c.severity !== 'note'), JSON.stringify(result.macChecks));
});

test('runCheck: an extra file in the helper folder of a Mac makes the check fail', async (t) => {
  const result = await runCheck(base(t, { probes: { macHomeFiles: ['fleet-helper', 'VERSION', 'extra.log'] } }));
  assert.equal(result.pass, false);
});

test('runCheck: a child process left behind by the hub fails the check', async (t) => {
  const result = await runCheck(base(t, { options: { listChildren: async () => [{ pid: 9, name: 'perl' }] } }));
  assert.equal(result.pass, false);
  assert.ok(result.stopChecks.some((c) => !c.ok && c.severity !== 'note'), JSON.stringify(result.stopChecks));
});

test('runCheck: the data folder is kept only when asked', async (t) => {
  const result = await runCheck(base(t, { options: { keepData: true } }));
  assert.ok(result.hub.dataDir && existsSync(join(result.hub.dataDir, 'settings.json')));
  assert.ok(readFileSync(join(result.hub.dataDir, 'hub.log'), 'utf8').length > 0);
  const { rmSync } = await import('node:fs');
  t.after(() => rmSync(result.hub.dataDir, { recursive: true, force: true }));
});
