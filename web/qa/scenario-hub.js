// Hubs for the screen check (no real device, no ssh, nothing outside the folders given):
//  - startDevHub():      the stock development hub (six fake devices, one silent, one never connected)
//  - startScenarioHub(): five fake devices built to produce states the dev hub does not: a failed
//    read, device names that contain markup, a device that stops answering, 50 hours of seeded
//    history with a three-hour hole.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startHub } from '../../hub/main.js';
import { derivedSeriesNames } from '../../hub/contract.js';
import { openStore } from '../../hub/store/index.js';
import { makeSource } from '../../hub/store/synth.js';
import { defaultSeries } from '../../test/fixtures/fake-device/core.js';
import { SSH_ERRORS } from '../../test/fixtures/fake-device/index.js';
import { makeHub, FAST } from '../../hub/server/testkit.js';

export const MARKUP = Object.freeze({
  displayName: '<img src=x onerror=window.__pwned=1>',
  volume: '<img src=x onerror=window.__pwned=2>',
  iface: '<u onclick=window.__pwned=3>x',
  sensor: '<svg onload=window.__pwned=4>',
  spec: '<img src=x onerror=window.__pwned=5>',
  host: '<script>window.__pwned=6</script>',
});

/** @param {string} dataDir */
export async function startDevHub(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  return startHub({ dev: true, port: 0, dataDir, out: () => {} });
}

const GB = 1024 ** 3;

/** Series of the markup device: the Mac defaults plus names that contain markup, fans and sensors. */
export function markupSeries() {
  return [
    ...defaultSeries('mac'),
    `disk/${MARKUP.volume}/used`, `disk/${MARKUP.volume}/total`,
    `net/${MARKUP.iface}/rxRate`, `net/${MARKUP.iface}/txRate`,
    `temp/${MARKUP.sensor}/celsius`, 'temp/CPU die/celsius', 'temp/SSD/celsius',
    'fan/0/rpm', 'fan/1/rpm', 'power/system/watts', 'power/cpu/watts', 'power/gpu/watts',
  ];
}

/**
 * @param {string} dataDir an empty folder
 * @returns {Promise<{env:any, hub:any, port:number, stop():Promise<void>, fake:Record<string,any>}>}
 */
export async function startScenarioHub(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const names = {
    m01: defaultSeries('mac'),
    m03: markupSeries(),
    'win1': defaultSeries('windows'),
    'win3': [...defaultSeries('windows'), ...Array.from({ length: 6 }, (_, i) => `cpu/core${i + 2}/usage`)],
  };
  // 50 hours of history (one point a minute, the last half hour every 10 s), ending 40 s ago; win1 has a 3 hour hole at -31h..-28h.
  const store = openStore(join(dataDir, 'history.db'), { retentionDays: 30 });
  const src = makeSource(3);
  const now = Date.now();
  for (const [id, series] of Object.entries(names)) {
    const all = [...series, ...derivedSeriesNames(series)];
    for (let t = now - 50 * 3_600_000; t < now - 40_000; t += t < now - 30 * 60_000 ? 60_000 : 10_000) {
      if (id === 'win1' && t > now - 31 * 3_600_000 && t < now - 28 * 3_600_000) continue;
      store.ingest(id, t, src({ id }, all));
    }
  }
  store.flush();
  store.close();

  const base = { intervalMs: 1000, procsIntervalMs: 0, slowEvery: 4 };
  const fake = {
    // a Mac whose GPU load cannot be read from the third round on, and whose uptime (a slow-group value, so from the
    // fifth round on) cannot either: 읽기 실패 with the last good value
    m01: { kind: 'mac', collector: { ...base, kind: 'mac', seed: 1, failedRounds: Array.from({ length: 4000 }, (_, i) => ({ round: i + 3, names: ['gpu/0/usage', 'uptime/main/seconds'] })) } },
    // names that contain markup, plus fans and sensors
    m03: {
      kind: 'mac',
      collector: {
        ...base, kind: 'mac', seed: 3, series: names.m03,
        spec: { model: MARKUP.spec, chip: MARKUP.spec, cores: 12, ramTotal: 32 * GB, gpus: [{ name: '<b>x</b>', memory: null }], osName: 'macOS', osVersion: '27', hostname: MARKUP.host },
      },
    },
    // answers for a few seconds, then never again (응답 없음 with its history)
    'win1': {
      kind: 'windows',
      collector: (attempt) => (attempt === 1
        ? { ...base, kind: 'windows', seed: 4, die: { afterSamples: 5, stderr: 'Connection closed' } }
        : { exit: { stderr: SSH_ERRORS.timeout.replace('%h', 'win1'), code: 255 } }),
    },
    'win2': { kind: 'windows', connectError: 'timeout', collector: { ...base, kind: 'windows', seed: 5 } },
    'win3': { kind: 'windows', collector: { ...base, kind: 'windows', seed: 6, korean: true, series: names['win3'] } },
  };
  const env = await makeHub({ after() {} }, {
    dir: dataDir,
    devices: ['m01', 'm03', 'win1', 'win2', 'win3'],
    fake,
    autoStop: false,
    start: { manager: { ...FAST, silenceMs: 8000 }, storeFlushMs: 60_000 },
  });
  // The device name is a person-made text: give one a name that is markup (changing needs the hub's own address).
  const res = await fetch(`http://127.0.0.1:${env.hub.port}/api/devices/m03`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${env.hub.port}` },
    body: JSON.stringify({ displayName: MARKUP.displayName }),
  });
  if (!res.ok) throw new Error(`could not rename the markup device: ${res.status} ${await res.text()}`);
  return {
    env,
    hub: env.hub,
    port: env.hub.port,
    fake,
    async stop() { await env.hub.stop(); },
  };
}

/**
 * A development hub (real fake-device cadence: samples every 2 s, slow values every 60 s) whose history
 * already holds slow values the way the real collectors deliver them, one reading a minute:
 *  - m01 `battery/main/percent`: a reading every 60 s for the last hour, except a 20 minute outage
 *    (-35 min .. -15 min), so a real outage must still break the line
 *  - m02 `battery/main/percent`: one lone reading 30 minutes ago (nothing around it)
 * @param {string} dataDir an empty folder
 */
export async function startValuesHub(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const MIN = 60_000;
  const name = 'battery/main/percent';
  const store = openStore(join(dataDir, 'history.db'), { retentionDays: 30 });
  const now = Date.now();
  let k = 0;
  for (let t = now - 55 * MIN; t <= now; t += MIN, k++) {
    if (t > now - 35 * MIN && t < now - 15 * MIN) continue;
    store.ingest('m01', t, { [name]: 80 - (k % 7) });
  }
  store.ingest('m02', now - 30 * MIN, { [name]: 64 });
  store.flush();
  store.close();
  return startHub({ dev: true, port: 0, dataDir, out: () => {} });
}

/**
 * A hub with one Mac ("duo") whose second temperature sensor can never be read (`temp/b/celsius` fails
 * every round, so it has no point in any window) while the first one reads fine. The line "hottest
 * sensor" (a max of both) must then be empty, not the first sensor drawn as if it were the maximum.
 * @param {string} dataDir an empty folder
 */
export async function startFailingPartHub(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const series = [...defaultSeries('mac'), 'temp/a/celsius', 'temp/b/celsius'];
  const fake = {
    duo: {
      kind: 'mac',
      collector: {
        intervalMs: 1000, procsIntervalMs: 0, slowEvery: 4, kind: 'mac', seed: 7, series,
        failedRounds: Array.from({ length: 4000 }, (_, i) => ({ round: i + 1, names: ['temp/b/celsius'] })),
      },
    },
  };
  const env = await makeHub({ after() {} }, {
    dir: dataDir, devices: ['duo'], fake, autoStop: false, start: { manager: { ...FAST, silenceMs: 8000 }, storeFlushMs: 60_000 },
  });
  return { env, hub: env.hub, port: env.hub.port, async stop() { await env.hub.stop(); } };
}
