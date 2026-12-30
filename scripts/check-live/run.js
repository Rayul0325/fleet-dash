// The live check as a function: start a hub on a temporary folder, watch it for a fixed time through its
// own stream and API, stop it, and judge every device. `scripts/check-live.js` calls it with the real
// ssh; the tests call it with fake devices and stub probes.
//
// Order of events (spec 12 item 2, plan T14):
//   1. read-only "before" snapshots of the Windows PCs and the helper folders of the Macs
//   2. start the hub (loopback only), watch `seconds`
//   3. two CPU-cost samples of the collectors on every online Mac (mid-watch and just before the end)
//   4. stop the hub, wait `settleMs`, take the "after" snapshots, look for processes left behind
//   5. judge

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startHub } from '../../hub/main.js';
import { OWNER_DEVICES, COLLECTOR_COST_TARGET_PCT } from './expectations.js';
import { watchHub } from './observer.js';
import { compareWindowsSnapshots, costBetween, macFolderRows, windowsCheckRows } from './probes.js';
import { judgeDevice, overallPass } from './verdict.js';

const execFileAsync = promisify(execFile);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const COST_METHOD = '수집기 프로세스(sh, perl, iostat, osascript, 보조 프로그램)의 CPU 시간 증가분 / 경과 시간. 끝난 짧은 자식 프로세스의 CPU 시간까지 담긴 커널의 프로세스별 CPU 시간을 두 번 읽어 잼 (이 컴퓨터는 이 프로세스의 자식, 다른 맥은 짧은 읽기 전용 SSH 한 번씩)';

/**
 * The processes below this one (children, grandchildren ...), by name. After the hub stopped there must be none.
 * @param {number} rootPid
 * @returns {Promise<Array<{pid: number, name: string}>>}
 */
export async function listDescendants(rootPid) {
  const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,ppid=,comm=']);
  const procs = stdout.split('\n').map((l) => l.trim().split(/\s+/, 3)).filter((p) => p.length >= 3).map((p) => ({ pid: Number(p[0]), ppid: Number(p[1]), name: p[2].slice(p[2].lastIndexOf('/') + 1) }));
  const found = [];
  const stack = [rootPid];
  while (stack.length > 0) {
    const parent = stack.pop();
    for (const p of procs) {
      if (p.ppid === parent) { found.push({ pid: p.pid, name: p.name }); stack.push(p.pid); }
    }
  }
  // the `ps` that just listed them is ours too
  return found.filter((p) => p.name !== 'ps');
}

/**
 * @typedef {object} CheckOptions
 * @property {number} [seconds]  how long to watch (default 90)
 * @property {string} [selfDeviceId]  the hub's own device (default m03)
 * @property {Record<string, any>} [startHubOptions]  merged into startHub: spawn, hostNames, helper, manager, ... (tests)
 * @property {ReturnType<import('./probes.js').createProbes>|null} [probes]  the read-only side checks; null skips them
 * @property {number} [settleMs]  wait between stopping the hub and the "after" snapshots (default 15 s)
 * @property {number} [costFirstAtMs]  when the first CPU-cost sample is taken (default 35 % of the watch, at most 35 s)
 * @property {number} [costLastBeforeEndMs]  how long before the end the last sample is taken (default 3 s)
 * @property {{onlineLimitMs?: number, unreachableLimitMs?: number, intervalMaxAvgMs?: number}} [limits]
 * @property {(line: string) => void} [log]  progress lines (Korean)
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => Promise<Array<{pid: number, name: string}>>} [listChildren]  processes below this one after the stop
 * @property {boolean} [keepData]  keep the temporary data folder (default: remove it)
 */

/**
 * Run the whole check.
 * @param {CheckOptions} [options]
 */
export async function runCheck(options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'fleet-dash-check-'));
  try {
    return await runCheckIn(dataDir, options);
  } finally {
    if (options.keepData !== true) rmSync(dataDir, { recursive: true, force: true });
  }
}

/** @param {string} dataDir @param {CheckOptions} options */
async function runCheckIn(dataDir, options) {
  const seconds = options.seconds ?? 90;
  const selfDeviceId = options.selfDeviceId ?? 'm03';
  const probes = options.probes ?? null;
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const settleMs = options.settleMs ?? 15_000;
  const watchMs = seconds * 1000;
  const costFirstAtMs = options.costFirstAtMs ?? Math.min(35_000, Math.round(watchMs * 0.35));
  const costLastBeforeEndMs = options.costLastBeforeEndMs ?? 3_000;
  const listChildren = options.listChildren ?? (() => listDescendants(process.pid));

  const startedAt = now();
  /** @type {Record<string, any>} */
  const windows = {};
  /** @type {Record<string, any>} */
  const macs = {};
  /** @type {Array<any>} */ const windowsChecks = [];
  /** @type {Array<any>} */ const macChecks = [];
  /** @type {Array<any>} */ const stopChecks = [];

  // ------------------------------------------------------------ 1. before
  const idsToProbe = Object.entries(OWNER_DEVICES).filter(([, d]) => d.mayBeDown !== true).map(([id, d]) => [id, d.kind]);
  if (probes) {
    for (const [id, kind] of idsToProbe) {
      if (id === selfDeviceId && kind !== 'mac') continue;
      if (kind === 'windows') {
        log(`  ${id}: 점검 전 읽기 전용 목록을 읽는 중...`);
        const r = await probes.windowsSnapshot(id, { sinceMs: 0 });
        windows[id] = r.ok ? { before: r.snapshot } : { beforeError: r.error };
      } else if (kind === 'mac') {
        log(`  ${id}: 점검 전 보조 프로그램 폴더를 읽는 중...`);
        const r = await probes.macFolder(id);
        macs[id] = r.ok ? { before: r.listing } : { beforeError: r.error };
      }
    }
  }

  // ------------------------------------------------------------ 2. the hub
  /** @type {any} */ let hub = null;
  /** @type {any} */ let watcher = null;
  const costSamples = new Map();
  let finalState = null;
  let diag = [];
  let hubVersion = null;
  let hubStartMs = 0;
  let stopped = false;
  try {
    log('점검용 본체를 시작합니다 (이 컴퓨터 안에서만 열림)...');
    hubStartMs = now();
    hub = await startHub({
      port: 0,
      dataDir,
      selfDeviceId,
      interfaces: () => ({}),
      out: () => {},
      ...(options.startHubOptions ?? {}),
    });
    hubVersion = hub.manager.helperVersion;
    watcher = watchHub({ port: hub.port, now: now, origin: hubStartMs });
    await watcher.ready;
    log(`관찰을 시작합니다: ${seconds}초 (주소 ${hub.urls[0]})`);

    const sampleCosts = async (slot) => {
      if (!probes) return;
      let state;
      try { state = await watcher.getState(); } catch { return; }
      for (const d of state.devices) {
        if (d.kind !== 'mac' || d.status !== 'online') continue;
        const r = await probes.macCostSample(d.id);
        const entry = costSamples.get(d.id) ?? {};
        entry[slot] = r.ok ? r.sample : null;
        if (!r.ok) entry[`${slot}Error`] = r.error;
        costSamples.set(d.id, entry);
      }
    };

    const elapsed = () => now() - hubStartMs;
    await sleep(Math.max(0, costFirstAtMs - elapsed()));
    log('  맥 수집기의 부담을 재는 중 (1/2)...');
    await sampleCosts('a');
    await sleep(Math.max(0, watchMs - costLastBeforeEndMs - elapsed()));
    log('  맥 수집기의 부담을 재는 중 (2/2)...');
    await sampleCosts('b');
    await sleep(Math.max(0, watchMs - elapsed()));

    finalState = await watcher.getState();
    diag = hub.manager.snapshot();
  } finally {
    watcher?.close();
    if (hub) {
      log('점검용 본체를 끕니다...');
      await hub.stop().catch(() => {});
      stopped = true;
    }
  }
  const stoppedAtMs = now();

  // ------------------------------------------------------------ 4. after
  try {
    const left = await listChildren();
    stopChecks.push({
      ok: left.length === 0, severity: 'fail', device: '이 컴퓨터', label: '본체를 끈 뒤 이 프로세스의 자식 프로세스가 남지 않음',
      detail: left.length === 0 ? '남은 자식 프로세스 없음.' : `남은 프로세스: ${left.map((p) => `${p.name}(${p.pid})`).join(', ')}.`,
    });
  } catch (error) {
    stopChecks.push({ ok: true, severity: 'note', device: '이 컴퓨터', label: '남은 자식 프로세스 확인', detail: `확인하지 못함: ${error instanceof Error ? error.message : error}` });
  }
  if (settleMs > 0) {
    log(`본체를 끈 뒤 ${Math.round(settleMs / 1000)}초 기다립니다 (남은 프로세스 확인)...`);
    await sleep(settleMs);
  }

  const devices = finalState?.devices ?? [];
  if (probes) {
    for (const d of devices) {
      if (d.kind === 'windows' && Object.hasOwn(windows, d.id)) {
        const w = windows[d.id];
        if (w.before) {
          log(`  ${d.id}: 점검 후 읽기 전용 목록을 읽는 중...`);
          const r = await probes.windowsSnapshot(d.id, { sinceMs: Math.max(0, w.before.now - 2000) });
          if (r.ok) {
            w.after = r.snapshot;
            w.comparison = compareWindowsSnapshots(w.before, r.snapshot);
            windowsChecks.push(...windowsCheckRows(d.id, w.comparison));
          } else {
            w.afterError = r.error;
            windowsChecks.push({ ok: false, severity: 'fail', device: d.id, label: '점검 후 읽기 전용 목록', detail: `읽지 못함: ${r.error}` });
          }
        } else {
          windowsChecks.push({ ok: false, severity: 'note', device: d.id, label: '점검 전 읽기 전용 목록', detail: `점검 전에 읽지 못해 비교할 수 없음: ${w.beforeError}` });
        }
      } else if (d.kind === 'windows') {
        windowsChecks.push({ ok: false, severity: 'note', device: d.id, label: '쓰기 점검', detail: '점검 전에 목록을 읽지 않은 기기라서 비교하지 않음 (응답하지 않던 기기).' });
      }
      if (d.kind === 'mac') {
        const m = macs[d.id] ?? (macs[d.id] = {});
        log(`  ${d.id}: 점검 후 보조 프로그램 폴더와 남은 프로세스를 읽는 중...`);
        const folder = await probes.macFolder(d.id);
        if (folder.ok) {
          m.after = folder.listing;
          macChecks.push(...macFolderRows(d.id, folder.listing, hubVersion, { expectInstalled: d.helper?.state === 'installed' }));
        } else {
          m.afterError = folder.error;
          macChecks.push({ ok: false, severity: 'fail', device: d.id, label: '점검 후 ~/.fleet-dash/ 목록', detail: `읽지 못함: ${folder.error}` });
        }
        const cs = costSamples.get(d.id);
        const tree = (cs?.b ?? cs?.a)?.tree ?? [];
        const alive = await probes.macAlive(d.id, tree);
        if (alive.ok) {
          m.alive = { alive: alive.alive, suspects: alive.suspects };
          const stray = alive.suspects.filter((s) => s.name === 'iostat' || s.name === 'fleet-helper' || s.name === 'perl');
          macChecks.push({
            ok: alive.alive.length === 0 && stray.length === 0, severity: 'fail', device: d.id,
            label: `${Math.round(settleMs / 1000)}초 뒤 수집기·perl·iostat·보조 프로그램 프로세스가 남지 않음`,
            detail: alive.alive.length === 0 && stray.length === 0
              ? `점검 중 돌던 프로세스 ${tree.length}개(${[...new Set(tree.map((p) => p.name))].join(', ') || '-'}) 모두 끝났고, 같은 이름으로 남은 것 없음.`
              : `남은 프로세스: ${[...alive.alive, ...stray].map((p) => `${p.name}(${p.pid})`).join(', ')}.`,
          });
        } else {
          macChecks.push({ ok: false, severity: 'fail', device: d.id, label: '남은 프로세스 확인', detail: `확인하지 못함: ${alive.error}` });
        }
      }
    }
  }

  // ------------------------------------------------------------ 5. judge
  const verdicts = devices.map((d) => {
    const obs = watcher?.observations.get(d.id);
    const diagEntry = diag.find((x) => x.deviceId === d.id) ?? null;
    let cost = null;
    if (d.kind === 'mac' && probes) {
      const cs = costSamples.get(d.id);
      if (cs?.b) {
        const c = cs.a ? costBetween(cs.a, cs.b) : costBetween({ now: cs.b.now, tree: [] }, cs.b);
        cost = { method: COST_METHOD, steadyPct: cs.a ? c.steadyPct : null, sincePct: c.sincePct, windowSec: cs.a ? c.windowSec : null, processes: c.processes, lostProcesses: c.lostProcesses, byProcessPct: cs.a ? c.byProcessPct : null, targetPct: COLLECTOR_COST_TARGET_PCT };
      } else {
        cost = { method: COST_METHOD, steadyPct: null, sincePct: null, error: cs?.bError ?? cs?.aError ?? '두 번 모두 읽지 못함' };
      }
    }
    return judgeDevice({ id: d.id, obs, state: d, diag: diagEntry, cost, limits: options.limits });
  });
  const sideChecks = [...windowsChecks, ...macChecks, ...stopChecks];
  const pass = hub !== null && stopped && overallPass(verdicts, sideChecks);

  const startedDate = new Date(startedAt);
  return {
    schema: 1,
    startedAt: startedDate.toISOString(),
    startedAtText: startedDate.toLocaleString('ko-KR'),
    watchSeconds: seconds,
    selfDeviceId,
    node: process.version,
    helperVersion: hubVersion,
    hub: { urls: hub?.urls ?? [], dataDir: options.keepData === true ? dataDir : null, stoppedAfterMs: stoppedAtMs - hubStartMs },
    devices: verdicts,
    windows,
    macs,
    windowsChecks,
    macChecks,
    stopChecks,
    pass,
    exitCode: pass ? 0 : 1,
  };
}
