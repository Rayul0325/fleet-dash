// Development mode (`--dev`, spec 9): fake devices instead of real ones, nothing ever runs `ssh`.
//
// Builds the pieces the connection manager needs to play a handful of fake devices of both kinds
// whose values move plausibly: the `spawn` function (test/fixtures/fake-device), the list of
// connection names (the six default ids, so the screen looks like the real thing), and a helper that
// "builds" a tiny shell script. Everything it writes (the fake devices' home folders and the fake
// helper) lies inside the development data folder.

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_DEVICE_IDS } from '../contract.js';

/** What every fake device plays, by device id. `connectError` makes the device not answer. */
export const DEV_DEVICES = Object.freeze({
  m01: { kind: 'mac', collector: { kind: 'mac', seed: 1 } },
  m02: { kind: 'mac', collector: { kind: 'mac', seed: 2 } },
  m03: { kind: 'mac', collector: { kind: 'mac', seed: 3 } },
  // The GPU temperature swings around the warning threshold (85 for 30 s), so a warning starts and
  // ends now and then.
  'win1': { kind: 'windows', collector: { kind: 'windows', seed: 4, values: { 'gpu/0/temp': { base: 80, amp: 12, periodMs: 150_000 } } } },
  // Not answering: shows the "응답 없음" state.
  'win2': { kind: 'windows', connectError: 'timeout', connectDelayMs: 1500, collector: { kind: 'windows', seed: 5 } },
  // Korean volume and process names.
  'win3': { kind: 'windows', collector: { kind: 'windows', seed: 6, korean: true } },
});

export const DEV_HELPER_VERSION = 'dev-1';

/**
 * @param {{dataDir: string, selfDeviceId: string}} options
 * @returns {Promise<{
 *   spawn: Function, hostNames: () => string[], helper: {version: string, build: () => Promise<any>},
 *   homeDir: string, deviceIds: string[]
 * }>}
 */
export async function createDevEnvironment({ dataDir, selfDeviceId }) {
  // Loaded only now: production never touches the test fixtures.
  const { createFakeSpawn } = await import('../../test/fixtures/fake-device/index.js');
  const homesRoot = join(dataDir, 'dev-homes');
  const helperDir = join(dataDir, 'dev-helper');
  mkdirSync(helperDir, { recursive: true });
  const helperFile = join(helperDir, 'fleet-helper');
  writeFileSync(helperFile, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${DEV_HELPER_VERSION}"; exit 0; fi\nexit 0\n`);
  chmodSync(helperFile, 0o755);

  /** @type {Record<string, any>} */
  const devices = {};
  for (const id of DEFAULT_DEVICE_IDS) {
    const base = DEV_DEVICES[id] ?? { kind: 'mac', collector: { kind: 'mac', seed: 7 } };
    const home = join(homesRoot, id);
    mkdirSync(home, { recursive: true });
    devices[id] = { ...base, home, collector: { ...base.collector } };
  }
  const selfHome = join(homesRoot, selfDeviceId);
  mkdirSync(selfHome, { recursive: true });
  const spawn = createFakeSpawn({
    devices,
    local: { collector: { kind: 'mac', seed: 2 } },
    mode: 'inproc',
  });
  const deviceIds = [...DEFAULT_DEVICE_IDS];
  return {
    spawn,
    hostNames: () => [...deviceIds],
    helper: { version: DEV_HELPER_VERSION, build: async () => ({ ok: true, binaryPath: helperFile, version: DEV_HELPER_VERSION }) },
    homeDir: selfHome,
    deviceIds,
  };
}
