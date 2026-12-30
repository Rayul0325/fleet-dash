// A hub for the screen check of web/panels: fake devices built to produce what the panels show.
// No real device and no ssh; everything lives in the folder given. Not part of the product.
//
//   cycle     Mac with a battery; its disk is above the 90 % warning threshold (a warning that can be
//             cleared and raised again by editing the rule); process lists with markup and a very long name
//   lost      Windows PC that is above two thresholds, answers four times and then never again:
//             its warnings become `unknown`
//   ssd1      Windows PC with SSD health 1 and 37 % worn; shown under a display name that is markup
//   plain     Mac without battery and without SSD values, spec with unknown fields; process lists WITH
//             per-process GPU values
//   readfail  Mac whose SSD values can be read twice and then fail (last value dimmed, 읽기 실패)
//   never     Windows PC that has never answered
//   ghost     a device that does not exist any more: only its warnings are left

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { derivedSeriesNames } from '../../../hub/contract.js';
import { openStore } from '../../../hub/store/index.js';
import { makeSource } from '../../../hub/store/synth.js';
import { defaultSeries } from '../../../test/fixtures/fake-device/core.js';
import { SSH_ERRORS } from '../../../test/fixtures/fake-device/index.js';
import { makeHub, FAST } from '../../../hub/server/testkit.js';

const GB = 1024 ** 3;

export const MARKUP = Object.freeze({
  displayName: '<img src=x onerror=window.__pwned=1>',
  proc: '<img src=x onerror=window.__pwned=7>',
  volume: '<i onmouseover=window.__pwned=8>vol',
});
export const LONG_NAME = `very-long-process-name-${'x'.repeat(140)}.exe`;

const macNoBattery = () => defaultSeries('mac').filter((n) => !n.startsWith('battery/'));

/** Series of each device. */
export const SERIES = Object.freeze({
  cycle: [...defaultSeries('mac'), 'ssd/disk0/health', 'ssd/disk0/wear'],
  lost: defaultSeries('windows'),
  ssd1: [...defaultSeries('windows'), 'ssd/disk1/wear', `disk/${MARKUP.volume}/used`, `disk/${MARKUP.volume}/total`],
  plain: macNoBattery(),
  readfail: [...defaultSeries('mac'), 'ssd/disk0/health', 'ssd/disk0/wear'],
});

/** Spec of the device `plain`: unknown fields are null. */
export const PLAIN_SPEC = Object.freeze({ model: null, chip: null, cores: null, ramTotal: null, gpus: [], osName: 'macOS', osVersion: null, hostname: null });

/** Seeded process snapshots: a list that depends on the minute, so two moments show two lists. */
export function seededProcs(deviceId, minuteIndex, withGpu) {
  const name = (i) => `job-${(minuteIndex * 3 + i) % 11}`;
  const rows = (key) => Array.from({ length: 5 }, (_, i) => ({
    name: name(key === 'cpu' ? i : key === 'ram' ? i + 1 : i + 2), pid: 1000 + i,
    cpu: 70 - i * 9 - (minuteIndex % 5), ram: (3 - i * 0.4) * GB, gpu: withGpu ? 40 - i * 7 : null,
  }));
  return { cpu: rows('cpu'), ram: rows('ram'), gpu: withGpu ? rows('gpu') : null };
}

/**
 * @param {string} dataDir an empty folder
 * @returns {Promise<{env:any, hub:any, port:number, stop():Promise<void>, procsTimer:any, base:string}>}
 */
export async function startPanelsHub(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const ids = ['cycle', 'lost', 'ssd1', 'plain', 'readfail', 'never'];

  // ---- seeded history: three hours of values and process snapshots, one a minute
  const store = openStore(join(dataDir, 'history.db'), { retentionDays: 30 });
  const src = makeSource(5);
  const now = Date.now();
  const MIN = 60_000;
  const t0 = Math.floor((now - 3 * 3_600_000) / MIN) * MIN;
  for (const id of ids.filter((x) => x !== 'never')) {
    const series = SERIES[id];
    const all = [...series, ...derivedSeriesNames(series)];
    for (let t = t0, i = 0; t < now - 40_000; t += MIN, i++) {
      store.ingest(id, t, src({ id }, all));
      if (id === 'cycle' || id === 'plain' || id === 'ssd1') store.saveProcs(id, t + 10_000, seededProcs(id, i, id === 'plain'));
    }
  }
  // ---- seeded warnings: two past ones (3 and 20 days ago: the second only after "older ones"), an open
  // one of a device that no longer exists (never counted) and a past one of it (shown as removed)
  const DAY = 86_400_000;
  store.addWarning({ deviceId: 'cycle', ruleId: 'ram-full', series: 'ram/main/usedPct', state: 'cleared', startedAt: now - 3 * DAY, endedAt: now - 3 * DAY + 25 * MIN, peak: 95.5 });
  store.addWarning({ deviceId: 'plain', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'cleared', startedAt: now - 20 * DAY, endedAt: now - 20 * DAY + 90 * MIN, peak: 88 });
  store.addWarning({ deviceId: 'ghost', ruleId: 'disk-full', series: 'disk/Old Disk/usedPct', state: 'active', startedAt: now - 2 * DAY, peak: 97 });
  store.addWarning({ deviceId: 'ghost', ruleId: 'sensor-temp', series: 'temp/CPU die/celsius', state: 'cleared', startedAt: now - 4 * DAY, endedAt: now - 4 * DAY + 10 * MIN, peak: 99 });
  store.flush();
  store.close();

  const base = { kind: 'mac', intervalMs: 1000, procsIntervalMs: 0, slowEvery: 1 };
  const fake = {
    cycle: {
      kind: 'mac',
      collector: {
        ...base, seed: 1, series: SERIES.cycle,
        // 90.5 .. 98.5 % of 1000 GB: above the 90 % threshold, with a peak that keeps growing
        values: { 'disk/Macintosh HD/used': { base: 945 * GB, amp: 40 * GB, periodMs: 12_000 }, 'ssd/disk0/health': 0, 'ssd/disk0/wear': 4, 'battery/main/percent': 87, 'battery/main/charging': 1, 'battery/main/health': 92 },
      },
    },
    // above two thresholds for four rounds, then the link dies and never comes back
    lost: {
      kind: 'windows',
      collector: (attempt) => (attempt === 1
        ? { ...base, kind: 'windows', seed: 2, hot: true, die: { afterSamples: 4, stderr: 'Connection closed' } }
        : { exit: { stderr: SSH_ERRORS.timeout.replace('%h', 'lost'), code: 255 } }),
    },
    ssd1: {
      kind: 'windows',
      collector: {
        ...base, kind: 'windows', seed: 3, series: SERIES.ssd1,
        values: { 'ssd/disk1/health': 1, 'ssd/disk1/wear': 37 },
        spec: { model: 'Fake Tower', chip: 'Fake CPU 24-core', cores: 24, ramTotal: 64 * GB, gpus: [{ name: 'Fake GPU 16GB', memory: 16 * GB }], osName: 'Microsoft Windows 11 Home', osVersion: '10.0.26200', hostname: 'ssd1-pc' },
      },
    },
    plain: { kind: 'mac', collector: { ...base, seed: 4, series: SERIES.plain, spec: { ...PLAIN_SPEC } } },
    readfail: {
      kind: 'mac',
      collector: {
        ...base, seed: 5, series: SERIES.readfail, values: { 'ssd/disk0/health': 0, 'ssd/disk0/wear': 61 },
        failedRounds: Array.from({ length: 5000 }, (_, i) => ({ round: i + 3, names: ['ssd/disk0/health', 'ssd/disk0/wear'] })),
      },
    },
    never: { kind: 'windows', connectError: 'timeout', collector: { ...base, kind: 'windows', seed: 6 } },
  };

  const env = await makeHub({ after() {} }, {
    dir: dataDir, devices: ids, fake, autoStop: false,
    start: { manager: { ...FAST, silenceMs: 8000 }, storeFlushMs: 60_000 },
  });
  const origin = `http://127.0.0.1:${env.hub.port}`;
  const res = await fetch(`${origin}/api/devices/ssd1`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ displayName: MARKUP.displayName }),
  });
  if (!res.ok) throw new Error(`could not rename the markup device: ${res.status} ${await res.text()}`);

  // live process lists, through the hub's own event path (the fake device sends none: procsIntervalMs 0)
  const lists = {
    cycle: () => {
      const rows = [
        { name: MARKUP.proc, pid: 11, cpu: 71.4, ram: 2.1 * GB, gpu: null },
        { name: LONG_NAME, pid: 12, cpu: 55.0, ram: 3.3 * GB, gpu: null },
        { name: 'Safari', pid: 13, cpu: 21.5, ram: 1.4 * GB, gpu: null },
        { name: 'node', pid: 14, cpu: 9.2, ram: 0.8 * GB, gpu: null },
        { name: 'Finder', pid: 15, cpu: 0.4, ram: 0.2 * GB, gpu: null },
      ];
      return { cpu: rows, ram: [...rows].sort((a, b) => b.ram - a.ram), gpu: null };
    },
    plain: () => {
      const rows = [
        { name: 'Blender', pid: 21, cpu: 64.2, ram: 5.2 * GB, gpu: 93.1 },
        { name: 'Chrome', pid: 22, cpu: 31.7, ram: 2.4 * GB, gpu: 12.5 },
        { name: '렌더러', pid: 23, cpu: 12.0, ram: 6.1 * GB, gpu: 47.0 },
        { name: 'Terminal', pid: 24, cpu: 3.3, ram: 0.3 * GB, gpu: null },
        { name: 'Finder', pid: 25, cpu: 0.2, ram: 0.2 * GB, gpu: 0 },
      ];
      return { cpu: rows, ram: [...rows].sort((a, b) => b.ram - a.ram), gpu: [...rows].filter((r) => r.gpu !== null).sort((a, b) => b.gpu - a.gpu) };
    },
    ssd1: () => {
      const rows = [
        { name: '크롬', pid: 31, cpu: 40.1, ram: 1.2 * GB, gpu: null },
        { name: '유튜브 재생기', pid: 32, cpu: 22.2, ram: 0.7 * GB, gpu: null },
        { name: 'Terminal', pid: 33, cpu: 5.5, ram: 0.2 * GB, gpu: null },
      ];
      return { cpu: rows, ram: [...rows], gpu: null };
    },
  };
  const send = () => {
    for (const [deviceId, make] of Object.entries(lists)) env.hub.manager.emit('procs', { deviceId, ts: Date.now(), ...make() });
  };
  send();
  const procsTimer = setInterval(send, 1000);

  return {
    env, hub: env.hub, port: env.hub.port, base: origin, procsTimer,
    async stop() {
      clearInterval(procsTimer);
      await env.hub.stop();
    },
  };
}
