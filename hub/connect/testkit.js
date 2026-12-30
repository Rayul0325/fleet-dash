// Helpers shared by the hub/connect tests (not a test file itself, not used at run time).
// Everything lives in a temporary directory that is removed when the test ends; no real ssh
// runs, no fixed port is opened, no file outside the temporary directory is touched.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openConfig } from '../config/index.js';
import { createFakeSpawn } from '../../test/fixtures/fake-device/index.js';
import { createConnectionManager } from './index.js';

/** Poll until `fn()` is truthy. Rejects with a readable message after `timeoutMs`. */
export async function waitFor(fn, { timeoutMs = 6000, intervalMs = 4, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A store that only records what it is given. */
export function fakeStore() {
  const store = {
    ingests: /** @type {Array<{deviceId: string, ts: number, values: Record<string, number>, failed: string[]}>} */ ([]),
    procs: /** @type {Array<{deviceId: string, ts: number, snapshot: any}>} */ ([]),
    withHistory: new Set(),
    ingest(deviceId, ts, values, failed = []) {
      store.ingests.push({ deviceId, ts, values: { ...values }, failed: [...failed] });
      store.withHistory.add(deviceId);
      return { stored: Object.keys(values).length, rejected: 0 };
    },
    saveProcs(deviceId, ts, snapshot) {
      store.procs.push({ deviceId, ts, snapshot });
      return true;
    },
    hasHistory(deviceId) { return store.withHistory.has(deviceId); },
  };
  return store;
}

/** Fast timings for tests (all in ms); override per test. */
export const FAST = Object.freeze({
  silenceMs: 150,
  helloTimeoutMs: 500,
  retryMinMs: 20,
  retryMaxMs: 80,
  killGraceMs: 60,
  commandTimeoutMs: 3000,
  installTimeoutMs: 5000,
  purgeIntervalMs: 3_600_000,
});

/**
 * Build a manager around a real config in a temp directory.
 *
 * @param {import('node:test').TestContext} t
 * @param {object} [o]
 * @param {string[]} [o.devices]  devices that stay in the list (default ['m01']); the other seeded ones are removed
 * @param {string} [o.self]  selfDeviceId of the config (default 'zz-self': nobody is local)
 * @param {Record<string, any>} [o.fake]  FakeDeviceConfig by device id (defaults to an empty mac with fast values)
 * @param {any} [o.local]  FakeDeviceConfig of the hub's own device
 * @param {string[]} [o.allowed]  the SSH host names (default: the device ids)
 * @param {any} [o.store]  default fakeStore(); or a function (tempDir) => store
 * @param {{version: string, build: () => Promise<any>}} [o.helper]  the helper the hub would install (default: building fails)
 * @param {object} [o.manager]  extra createConnectionManager options
 * @param {'inproc'|'process'} [o.mode]
 * @param {boolean} [o.autoStart]  default true
 */
export async function makeEnv(t, o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-connect-'));
  const keep = o.devices ?? ['m01'];
  const allNames = ['m01', 'm02', 'm03', 'win1', 'win2', 'win3', ...keep];
  const config = openConfig({
    path: join(dir, 'settings.json'),
    selfDeviceId: o.self ?? 'zz-self',
    hostNames: () => allNames,
    onError: (e) => env.configErrors.push(e),
    flushIntervalMs: 3_600_000,
  });
  for (const d of config.listDevices()) if (!keep.includes(d.id) && !d.local) config.removeDevice(d.id);
  for (const id of keep) if (!config.getDevice(id)) config.addDevice(id);
  // The seeded devices that were removed again must not look like fresh removals to the manager.
  const allowed = { current: o.allowed ?? keep };
  const fastCollector = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
  const fakeDevices = {};
  for (const id of keep) fakeDevices[id] = { kind: 'mac', collector: fastCollector };
  Object.assign(fakeDevices, o.fake ?? {});
  const spawn = createFakeSpawn({ devices: fakeDevices, local: o.local ?? { collector: fastCollector }, mode: o.mode ?? 'inproc' });
  const store = typeof o.store === 'function' ? o.store(dir) : (o.store ?? fakeStore());
  const events = { status: [], sample: [], procs: [], devices: [] };
  const logs = [];
  const manager = createConnectionManager({
    config,
    store,
    hostNames: () => allowed.current,
    spawn,
    helper: o.helper ?? { version: '9.9.9', build: async () => ({ ok: false, reason: 'no_compiler', message: 'no compiler (test)', detail: '' }) },
    log: (entry) => logs.push(entry),
    onError: (e) => env.managerErrors.push(e),
    ...FAST,
    ...(o.manager ?? {}),
  });
  for (const name of Object.keys(events)) manager.on(name, (e) => events[name].push(e));
  const env = {
    dir, config, store, spawn, manager, events, logs, allowed, fakeDevices, fastCollector,
    configErrors: [], managerErrors: [],
    /** statuses a device went through, in order, without repeats */
    statusPath: (id) => events.status.filter((e) => e.deviceId === id).map((e) => e.status).filter((s, i, a) => i === 0 || a[i - 1] !== s),
    samples: (id) => events.sample.filter((e) => e.deviceId === id),
    calls: (id, role) => spawn.calls.filter((c) => (id === undefined || c.host === id) && (role === undefined || c.role === role)),
    waitStatus: (id, status, label) => waitFor(() => manager.getStatus(id)?.status === status, { label: label ?? `${id} -> ${status}` }),
    waitSamples: (id, n) => waitFor(() => env.samples(id).length >= n, { label: `${n} samples of ${id}` }),
  };
  t.after(async () => {
    await manager.stop();
    try { config.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  if (o.autoStart !== false) await manager.start();
  return env;
}

/**
 * A helper "binary" for the fake device: a tiny shell script that answers `--version`.
 * @param {string} dir
 * @param {string} version what `--version` prints
 * @param {string} [name]
 * @returns {string} the path of the file
 */
export function fakeHelperBinary(dir, version, name = 'fleet-helper') {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexit 0\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A device home directory (the place where ~/.fleet-dash would be). */
export function makeHome(t, name = 'home') {
  const dir = mkdtempSync(join(tmpdir(), `fd-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
