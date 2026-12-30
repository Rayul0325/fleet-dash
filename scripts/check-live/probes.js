// The read-only side checks of the live check, and the parsers behind them.
//
//  - Windows: a listing of the user's temp folder, profile root and PowerShell's own cache folder, and of
//    the powershell processes, taken before the hub starts and after it stops (win-snapshot.ps1, sent over
//    stdin through the collector's own encoded bootstrap; nothing is written on the device).
//  - Macs: a listing of ~/.fleet-dash/, the CPU cost of the collector's processes, and whether any of them
//    is left after the hub stopped (mac-probe.py over stdin; names only, no command lines).
//
// The parsers and the comparison functions are pure and unit-tested; `createProbes` is the part that runs
// real commands (ssh for remote devices, a local child for the hub's own device).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import { remoteCommand as winRemoteCommand, stdinPayload as winStdinPayload } from '../../collectors/windows/index.js';
import { runOnce } from '../../hub/connect/proc.js';
import { SSH_BINARY, buildSshArgs, sshEnvironment } from '../../hub/connect/ssh.js';

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

// ------------------------------------------------------------------ Windows snapshots

/**
 * @typedef {object} WinSnapshot
 * @property {number} now  the device's own clock, ms since 1970
 * @property {number} ownPid  the snapshot's own powershell process
 * @property {{files: number, newestMs: number|null, capped: boolean, recent: string[]}} temp
 * @property {Array<{n: string, d: boolean, m: number|null, c: number|null}>} profile  top level of the profile folder
 * @property {Array<{n: string, d: boolean, m: number|null, c: number|null}>} psCache  PowerShell's own cache folder
 * @property {Array<{id: number, start: number|null, name: string}>} procs
 */

/** @param {number} sinceMs @returns {string} the script text with the since-time filled in */
export function windowsSnapshotScript(sinceMs) {
  if (!Number.isSafeInteger(sinceMs) || sinceMs < 0) throw new Error('sinceMs must be a non-negative integer');
  return readFileSync(here('win-snapshot.ps1'), 'utf8').replaceAll('__SINCE_MS__', String(sinceMs));
}

/**
 * @param {string} text standard output of the snapshot script
 * @returns {WinSnapshot}
 * @throws when no JSON object is found
 */
export function parseWindowsSnapshot(text) {
  const line = String(text).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{') && l.endsWith('}')).pop();
  if (line === undefined) throw new Error('no snapshot line in the output');
  const o = JSON.parse(line);
  const asList = (x) => (Array.isArray(x) ? x : x && typeof x === 'object' && Object.keys(x).length > 0 ? [x] : []);
  return {
    now: o.now,
    ownPid: o.ownPid,
    temp: { files: o.temp?.files ?? 0, newestMs: o.temp?.newestMs ?? null, capped: o.temp?.capped === true, recent: asList(o.temp?.recent) },
    profile: asList(o.profile),
    psCache: asList(o.psCache),
    procs: asList(o.procs),
  };
}

/** Windows keeps these files of the logged-in user's registry hive up to date by itself. */
const WINDOWS_OWN_NOISE = /^ntuser\./i;

/**
 * Compare the listing of a folder's top level.
 * @param {WinSnapshot['profile']} before @param {WinSnapshot['profile']} after
 * @param {{ignore?: RegExp}} [o]
 */
export function diffEntries(before, after, o = {}) {
  const keep = (e) => !(o.ignore && o.ignore.test(e.n));
  const b = new Map(before.filter(keep).map((e) => [e.n, e]));
  const a = new Map(after.filter(keep).map((e) => [e.n, e]));
  const added = [...a.keys()].filter((n) => !b.has(n));
  const removed = [...b.keys()].filter((n) => !a.has(n));
  const modified = [...a.keys()].filter((n) => b.has(n) && !a.get(n).d && (a.get(n).m !== b.get(n).m));
  return { added, removed, modified, count: { before: b.size, after: a.size } };
}

/**
 * The comparison of a before/after pair of one Windows device.
 * @param {WinSnapshot} before @param {WinSnapshot} after
 * @returns {{tempFiles: {before: number, after: number}, tempNewestMs: {before: number|null, after: number|null}, tempChanged: boolean,
 *   tempRecent: string[], profile: ReturnType<typeof diffEntries>, psCache: ReturnType<typeof diffEntries>, leftoverProcesses: Array<{id: number, start: number|null, name: string}>}}
 */
export function compareWindowsSnapshots(before, after) {
  const profile = diffEntries(before.profile, after.profile, { ignore: WINDOWS_OWN_NOISE });
  const psCache = diffEntries(before.psCache, after.psCache);
  const known = new Set(before.procs.map((p) => `${p.id}@${p.start}`));
  const leftoverProcesses = after.procs.filter((p) => p.id !== after.ownPid && !known.has(`${p.id}@${p.start}`));
  const tempChanged = before.temp.files !== after.temp.files || before.temp.newestMs !== after.temp.newestMs;
  return {
    tempFiles: { before: before.temp.files, after: after.temp.files },
    tempNewestMs: { before: before.temp.newestMs, after: after.temp.newestMs },
    tempChanged,
    tempRecent: after.temp.recent,
    profile,
    psCache,
    leftoverProcesses,
  };
}

/**
 * The side-check rows for one Windows device.
 * @param {string} id @param {ReturnType<typeof compareWindowsSnapshots>} cmp
 * @returns {Array<{ok: boolean, severity: 'fail'|'note', device: string, label: string, detail: string}>}
 */
export function windowsCheckRows(id, cmp) {
  const rows = [];
  rows.push({
    ok: !cmp.tempChanged, severity: 'fail', device: id, label: '임시 폴더(TEMP)가 그대로임',
    detail: cmp.tempChanged
      ? `파일 수 ${cmp.tempFiles.before} -> ${cmp.tempFiles.after}, 가장 최근 수정 시각 ${cmp.tempNewestMs.before} -> ${cmp.tempNewestMs.after}${cmp.tempRecent.length > 0 ? `; 점검 중 생기거나 바뀐 파일: ${cmp.tempRecent.slice(0, 8).join(', ')}` : ''}.`
      : `파일 ${cmp.tempFiles.after}개, 가장 최근 수정 시각도 같음.`,
  });
  const p = cmp.profile;
  const pChanged = p.added.length + p.removed.length + p.modified.length > 0;
  rows.push({
    ok: !pChanged, severity: 'fail', device: id, label: '사용자 폴더 첫 단계가 그대로임',
    detail: pChanged ? `추가 ${p.added.join(', ') || '-'} / 삭제 ${p.removed.join(', ') || '-'} / 수정 ${p.modified.join(', ') || '-'}.` : `항목 ${p.count.after}개, 바뀐 것 없음.`,
  });
  const c = cmp.psCache;
  const cChanged = c.added.length + c.removed.length + c.modified.length > 0;
  rows.push({
    ok: !cChanged, severity: 'note', device: id, label: 'PowerShell 자체 캐시 폴더',
    detail: cChanged ? `PowerShell이 스스로 남기는 파일이 바뀜 - 추가 ${c.added.join(', ') || '-'} / 수정 ${c.modified.join(', ') || '-'} / 삭제 ${c.removed.join(', ') || '-'}.` : `바뀐 것 없음 (항목 ${c.count.after}개).`,
  });
  const l = cmp.leftoverProcesses;
  rows.push({
    ok: l.length === 0, severity: 'fail', device: id, label: '본체를 끈 뒤에도 남은 powershell 프로세스 없음',
    detail: l.length === 0 ? '점검이 시작한 powershell 프로세스가 모두 끝남.' : `남은 프로세스: ${l.map((x) => `pid ${x.id} (시작 ${x.start})`).join(', ')}.`,
  });
  return rows;
}

// ------------------------------------------------------------------ Mac folder

/**
 * The listing script (run with /bin/sh -s). `recentMinutes` is only used for the informational
 * "changed in the home folder lately" list.
 * @param {number} recentMinutes
 */
export function macFolderScript(recentMinutes) {
  if (!Number.isSafeInteger(recentMinutes) || recentMinutes < 1 || recentMinutes > 100000) throw new Error('recentMinutes out of range');
  return [
    'd="$HOME/.fleet-dash"',
    'if [ -d "$d" ]; then',
    '  echo "DIR|present"',
    '  ls -A "$d" | while IFS= read -r n; do stat -f \'FILE|%N|%z|%Sp|%m\' "$d/$n"; done',
    '  if [ -f "$d/VERSION" ]; then printf "VERSION|"; head -c 200 "$d/VERSION" | tr "\\n" " "; echo; fi',
    'else',
    '  echo "DIR|absent"',
    'fi',
    `find "$HOME" -maxdepth 1 -mindepth 1 -mmin -${recentMinutes} 2>/dev/null | while IFS= read -r p; do echo "CHANGED|\${p##*/}"; done`,
    'exit 0',
    '',
  ].join('\n');
}

/**
 * @param {string} text output of `macFolderScript`
 * @returns {{present: boolean, files: Array<{name: string, size: number, mode: string, mtime: number}>, version: string|null, homeChanged: string[]}}
 */
export function parseMacFolder(text) {
  const out = { present: false, files: [], version: null, homeChanged: [] };
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('DIR|')) out.present = line === 'DIR|present';
    else if (line.startsWith('FILE|')) {
      const [, path, size, mode, mtime] = line.split('|');
      out.files.push({ name: path.slice(path.lastIndexOf('/') + 1), size: Number(size), mode, mtime: Number(mtime) });
    } else if (line.startsWith('VERSION|')) out.version = line.slice(8).trim();
    else if (line.startsWith('CHANGED|')) out.homeChanged.push(line.slice(8));
  }
  return out;
}

/**
 * Side-check rows for the helper folder of one Mac.
 * @param {string} id
 * @param {ReturnType<typeof parseMacFolder>} listing
 * @param {string|null} hubVersion the helper version of the hub
 * @param {{expectInstalled: boolean}} o
 */
export function macFolderRows(id, listing, hubVersion, o) {
  const rows = [];
  const names = listing.files.map((f) => f.name).sort();
  const only = names.length === 2 && names[0] === 'VERSION' && names[1] === 'fleet-helper';
  if (!listing.present) {
    rows.push({ ok: !o.expectInstalled, severity: 'fail', device: id, label: '~/.fleet-dash/ 폴더', detail: o.expectInstalled ? '폴더가 없습니다 (보조 프로그램이 설치돼 있어야 함).' : '폴더가 없음.' });
  } else {
    rows.push({
      ok: only, severity: 'fail', device: id, label: '~/.fleet-dash/ 안에 fleet-helper와 VERSION만 있음',
      detail: `${listing.files.map((f) => `${f.name} (${f.size}바이트, ${f.mode})`).join(', ') || '(비어 있음)'}${only ? '' : ' - 기대와 다름'}.`,
    });
    rows.push({
      ok: hubVersion !== null && listing.version === hubVersion, severity: 'fail', device: id, label: 'VERSION 내용이 본체의 보조 프로그램 버전과 같음',
      detail: `VERSION = '${listing.version}', 본체 = '${hubVersion}'.`,
    });
  }
  const others = listing.homeChanged.filter((n) => n !== '.fleet-dash');
  rows.push({
    ok: false, severity: 'note', device: id, label: '홈 폴더 바로 아래에서 최근 바뀐 항목 (참고)',
    detail: others.length === 0 ? '없음.' : `${others.slice(0, 12).join(', ')}${others.length > 12 ? ' ...' : ''} (맥이 스스로 바꾸는 것도 섞여 있을 수 있음).`,
  });
  return rows;
}

// ------------------------------------------------------------------ Mac collector cost

/**
 * @typedef {{pid: number, ppid: number, name: string, own: number, child: number, start: number, age: number}} CostProc
 * @typedef {{now: number, tree: CostProc[]}} CostSample
 */

/** @param {string} text output of `mac-probe.py cost` @returns {CostSample} */
export function parseCostSample(text) {
  const line = String(text).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
  if (line === undefined) throw new Error('no cost line in the output');
  const o = JSON.parse(line);
  if (typeof o.now !== 'number' || !Array.isArray(o.tree)) throw new Error('unexpected cost output');
  return o;
}

const cpuOf = (p) => p.own + p.child;

/**
 * CPU cost of the collector's processes as a percentage of ONE core.
 *   steadyPct  CPU used by the processes between two samples / time between them
 *   sincePct   all CPU the processes used since they started / their age (includes start-up)
 * @param {CostSample} a  earlier sample @param {CostSample} b  later sample
 * @returns {{steadyPct: number|null, sincePct: number|null, windowSec: number, processes: string[], lostProcesses: string[], byProcessPct: Record<string, number>}}
 */
export function costBetween(a, b) {
  const windowSec = b.now - a.now;
  const before = new Map(a.tree.map((p) => [`${p.pid}@${p.start}`, p]));
  let used = 0;
  /** @type {Record<string, number>} */
  const byName = {};
  const lost = [];
  const seen = new Set();
  for (const p of b.tree) {
    const key = `${p.pid}@${p.start}`;
    seen.add(key);
    const prev = before.get(key);
    const own = prev ? p.own - prev.own : p.own;
    const child = prev ? p.child - prev.child : p.child;
    used += own + child;
    // `own` is the process itself; `child` is what its already-finished children used (short commands it ran)
    byName[p.name] = (byName[p.name] ?? 0) + own;
    if (child > 0) byName[`${p.name} (끝난 자식들)`] = (byName[`${p.name} (끝난 자식들)`] ?? 0) + child;
  }
  for (const [key, p] of before) if (!seen.has(key)) lost.push(p.name);
  const age = Math.max(0, ...b.tree.map((p) => p.age));
  const total = b.tree.reduce((s, p) => s + cpuOf(p), 0);
  return {
    steadyPct: windowSec > 0 ? (used / windowSec) * 100 : null,
    sincePct: age > 0 ? (total / age) * 100 : null,
    windowSec,
    processes: [...new Set(b.tree.map((p) => p.name))].sort(),
    lostProcesses: lost,
    /** each process's share, as a percentage of one core, over the window */
    byProcessPct: Object.fromEntries(Object.entries(byName).map(([k, v]) => [k, windowSec > 0 ? (v / windowSec) * 100 : 0])),
  };
}

// ------------------------------------------------------------------ the real runner

/**
 * @typedef {object} ProbeOptions
 * @property {string} selfDeviceId  the hub's own device: probed with local children, no ssh
 * @property {Function} [spawn]  default child_process.spawn
 * @property {number} [connectTimeoutSec]  ssh connect timeout (default 8)
 * @property {number} [timeoutMs]  per-command limit (default 60 s)
 * @property {number} [selfPid]  the process whose children are the local collector (default this process)
 */

/**
 * @param {ProbeOptions} o
 */
export function createProbes(o) {
  const spawn = o.spawn ?? nodeSpawn;
  const timeoutMs = o.timeoutMs ?? 60_000;
  const selfPid = o.selfPid ?? process.pid;
  const isLocal = (id) => id === o.selfDeviceId;

  /**
   * Run a command on a device (locally for the hub's own device, else through ssh) and capture it.
   * @param {string} id @param {string[]} remote  the command, one element per argument
   * @param {string|undefined} stdin
   */
  async function run(id, remote, stdin) {
    if (isLocal(id)) {
      return runOnce({ spawn, command: remote[0], args: remote.slice(1), stdin, timeoutMs, spawnOptions: { env: { ...process.env, LC_ALL: 'C' } } });
    }
    return runOnce({
      spawn,
      command: SSH_BINARY,
      args: buildSshArgs(id, remote, { connectTimeoutSec: o.connectTimeoutSec ?? 8 }),
      stdin,
      timeoutMs,
      spawnOptions: { env: sshEnvironment() },
    });
  }

  const failure = (r) => r.error?.message ?? (r.killReason === 'timeout' ? 'timeout' : `exit ${r.code}: ${String(r.stderr).trim().slice(-160)}`);

  return {
    /**
     * @param {string} id @param {{sinceMs?: number}} [opt]
     * @returns {Promise<{ok: true, snapshot: WinSnapshot}|{ok: false, error: string}>}
     */
    async windowsSnapshot(id, opt = {}) {
      const r = await run(id, [...winRemoteCommand], winStdinPayload(windowsSnapshotScript(opt.sinceMs ?? 0)));
      if (r.code !== 0) return { ok: false, error: failure(r) };
      try {
        return { ok: true, snapshot: parseWindowsSnapshot(r.stdout) };
      } catch (e) {
        return { ok: false, error: `${e instanceof Error ? e.message : e}: ${r.stdout.slice(0, 120)}` };
      }
    },

    /** @param {string} id @param {number} [recentMinutes] */
    async macFolder(id, recentMinutes = 60) {
      const r = await run(id, ['/bin/sh', '-s'], macFolderScript(recentMinutes));
      if (r.code !== 0) return { ok: false, error: failure(r) };
      return { ok: true, listing: parseMacFolder(r.stdout) };
    },

    /** @param {string} id @returns {Promise<{ok: true, sample: CostSample}|{ok: false, error: string}>} */
    async macCostSample(id) {
      const script = readFileSync(here('mac-probe.py'), 'utf8');
      const args = isLocal(id) ? ['/usr/bin/python3', '-', 'cost', '--under', String(selfPid)] : ['/usr/bin/python3', '-', 'cost'];
      const r = await run(id, args, script);
      if (r.code !== 0) return { ok: false, error: failure(r) };
      try {
        return { ok: true, sample: parseCostSample(r.stdout) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },

    /** @param {string} id @param {CostProc[]} tree */
    async macAlive(id, tree) {
      const script = readFileSync(here('mac-probe.py'), 'utf8');
      const r = await run(id, ['/usr/bin/python3', '-', 'alive', ...tree.map((p) => `${p.pid}:${p.start}`)], script);
      if (r.code !== 0) return { ok: false, error: failure(r) };
      try {
        const line = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
        return { ok: true, ...JSON.parse(line ?? '{}') };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
