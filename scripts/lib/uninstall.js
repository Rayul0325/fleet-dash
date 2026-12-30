// `fleet-dash uninstall` (spec 10.3): take the hub off the Mac Studio.
//
//   1. stop and remove the login service (nothing may reconnect and reinstall helpers while we clean)
//   2. delete `~/.fleet-dash/` on every reachable Mac in the device list, removed devices included, with the hub's own
//      `removeHelperEverywhere()` on a connection manager that is NOT started; say which ones could not be reached
//   3. delete the data folder only with --purge-data (and only if every Mac was cleaned: the device list in the data
//      folder is the record needed to retry), listing exactly what goes
// The program folder itself is not deleted: the one command to do it is printed.
//
// In development mode (`--dev` in FLEET_DASH_HUB_ARGS) the fake devices of hub/server/devmode.js are used, as in the
// hub: nothing ever runs ssh and no real `~/.fleet-dash/` is touched.

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { dataDirFor, parseHubArgs } from './hub-args.js';
import { EXIT } from './service.js';

export const USAGE = [
  '사용법: fleet-dash uninstall [--purge-data] [--yes]',
  '  상시 실행 등록을 풀고, 접속되는 모든 맥의 ~/.fleet-dash/ 폴더를 지웁니다.',
  '  --purge-data   기록·설정 폴더(data)도 지웁니다. 지워지는 것을 먼저 보여 주고 물어봅니다.',
  '  --yes          물어보지 않고 진행합니다 (--purge-data 를 터미널 없이 실행할 때 필요)',
].join('\n');

/** Plain Korean for the ssh failure reasons of hub/connect. @type {Record<string, string>} */
const REASON_TEXT = {
  unreachable: '접속되지 않음 (꺼져 있거나 네트워크가 끊김)',
  timeout: '응답 시간이 지남',
  auth_failed: '접속이 거부됨',
  key_rejected: '접속 열쇠가 거부됨',
  host_key_unknown: '처음 접속하는 기기라 확인이 필요함 (맥 스튜디오에서 한 번 직접 ssh 접속)',
  host_key_changed: '기기의 접속 지문이 바뀜',
  not_in_ssh_config: '본체의 SSH 설정에 이름이 없어 접속하지 않음',
  spawn_error: 'ssh 를 실행하지 못함',
  aborted: '중간에 멈춤',
};

/** @param {string} reason */
export const reasonText = (reason) => REASON_TEXT[reason] ?? `이유 코드: ${reason}`;

/**
 * @param {string[]} argv
 * @returns {{purge: boolean, yes: boolean, help: boolean}|{error: string}}
 */
export function parseCommand(argv) {
  const o = { purge: false, yes: false, help: false };
  for (const a of argv) {
    if (a === '--purge-data') o.purge = true;
    else if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else return { error: `알 수 없는 옵션입니다: ${a.slice(0, 40)}` };
  }
  return o;
}

/** The names that make a folder "a fleet-dash data folder". Anything else there is not ours to delete wholesale. */
const DATA_MARKERS = ['settings.json', 'history.db', 'hub.log'];

/**
 * What is in the data folder, for the "exactly what was deleted" list.
 * @param {string} dir
 * @returns {{name: string, kind: 'file'|'folder', bytes: number}[]}
 */
export function listData(dir) {
  /** @param {string} p @returns {number} */
  const size = (p) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return 0;
    }
    if (!st.isDirectory()) return st.size;
    let sum = 0;
    for (const n of readdirSync(p)) sum += size(join(p, n));
    return sum;
  };
  return readdirSync(dir).sort().map((name) => {
    const p = join(dir, name);
    const isDir = statSync(p).isDirectory();
    return { name, kind: isDir ? 'folder' : 'file', bytes: size(p) };
  });
}

/** @param {number} n */
const bytesText = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);

/**
 * May this folder be deleted as a data folder? Not the root, not a home folder, not something shallow, and it has to
 * look like one: empty, or holding at least one of the files the hub writes.
 * @param {string} dir absolute @param {string} home
 * @returns {string|null} why not (Korean), or null
 */
export function dataDirRefusal(dir, home) {
  const parts = dir.split('/').filter(Boolean);
  if (dir === '/' || dir === resolve(home) || parts.length < 3) return `지우면 안 되는 위치입니다: ${dir}`;
  const names = readdirSync(dir);
  if (names.length > 0 && !names.some((n) => DATA_MARKERS.includes(n))) {
    return `${dir} 은(는) fleet-dash 기록 폴더로 보이지 않아 지우지 않았습니다 (settings.json, history.db, hub.log 가 없음).`;
  }
  return null;
}

/**
 * @typedef {object} UninstallDeps
 * @property {string[]} argv
 * @property {Record<string, string|undefined>} env
 * @property {string} repoRoot
 * @property {(text: string) => void} out @property {(text: string) => void} err
 * @property {() => {remove: () => Promise<number>}} makeService  builds the service object (the real one or a fake)
 * @property {boolean} interactive  is there a person to ask
 * @property {(question: string) => Promise<boolean>} [confirm]
 * @property {string} [home]
 * @property {{hostNames?: () => string[], spawn?: Function, helper?: any, homeDir?: string}} [environment]
 *   replaces how devices are reached (tests); default: the real ssh, or the fake devices in development mode
 */

/**
 * @param {UninstallDeps} deps
 * @returns {Promise<number>} exit code
 */
export async function runUninstall(deps) {
  const out = (/** @type {string} */ s) => deps.out(`${s}\n`);
  const err = (/** @type {string} */ s) => deps.err(`${s}\n`);
  const cmd = parseCommand(deps.argv);
  if ('error' in cmd) {
    err(`${cmd.error}\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (cmd.help) {
    out(USAGE);
    return EXIT.OK;
  }
  let hub;
  try {
    hub = parseHubArgs(deps.env.FLEET_DASH_HUB_ARGS ?? '');
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return EXIT.USAGE;
  }
  const home = deps.home ?? deps.env.HOME ?? homedir();
  const dataDir = dataDirFor(hub, deps.repoRoot);

  // The gate comes first: a refused --purge-data changes nothing at all.
  if (cmd.purge && !cmd.yes) {
    if (!deps.interactive || !deps.confirm) {
      err('--purge-data 는 기록·설정을 되돌릴 수 없게 지웁니다. 터미널에서 직접 실행해 확인하거나, --yes 를 함께 주세요.');
      return EXIT.USAGE;
    }
    const ok = await deps.confirm(`기록·설정 폴더 ${dataDir} 도 지웁니다. 계속할까요? [y/N] `);
    if (!ok) {
      err('취소했습니다. 아무것도 바꾸지 않았습니다.');
      return EXIT.FAIL;
    }
  }

  // 1. the service
  /** @type {{remove: () => Promise<number>}} */
  let service;
  try {
    service = deps.makeService();
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return EXIT.USAGE;
  }
  const removed = await service.remove();
  if (removed !== EXIT.OK) {
    err('상시 실행 등록을 풀지 못해 여기서 멈췄습니다. 기기에서 아무것도 지우지 않았습니다.');
    return EXIT.FAIL;
  }

  // 2. the helper folders on the Macs
  /** @type {{cleaned: string[], failed: {deviceId: string, reason: string}[]}|null} */
  let result = null;
  const settingsFile = join(dataDir, 'settings.json');
  if (!existsSync(settingsFile)) {
    out(`설정 파일이 없어서(${settingsFile}) 기기에서 지울 것이 없습니다.`);
  } else {
    try {
      result = await cleanDevices(deps, hub, dataDir);
    } catch (e) {
      err(`기기 목록을 읽지 못해 기기 정리를 건너뛰었습니다: ${e instanceof Error ? e.message : String(e)}`);
      err('기록·설정 폴더는 그대로 두었습니다. 문제를 해결한 뒤 uninstall 을 다시 실행하세요.');
      return EXIT.FAIL;
    }
    out(result.cleaned.length > 0 ? `보조 프로그램 폴더(~/.fleet-dash)를 지운 기기: ${result.cleaned.join(', ')}` : '보조 프로그램 폴더를 지운 기기가 없습니다 (맥이 없거나 모두 접속되지 않음).');
    for (const f of result.failed) out(`  지우지 못한 기기: ${f.deviceId} — ${reasonText(f.reason)}`);
  }
  const failedAny = result !== null && result.failed.length > 0;

  // 3. the data folder
  if (cmd.purge) {
    if (failedAny) {
      err('접속이 안 돼 못 지운 기기가 있어 기록·설정 폴더는 지우지 않았습니다 (이 폴더의 기기 목록이 있어야 다시 시도할 수 있습니다).');
      err(`그 기기를 켜거나 연결한 뒤 'fleet-dash uninstall --purge-data' 를 다시 실행하세요. 못 지운 채로 폴더만 지우려면 직접: rm -rf ${shellQuote(dataDir)}`);
    } else if (!existsSync(dataDir)) {
      out(`기록·설정 폴더가 이미 없습니다: ${dataDir}`);
    } else {
      const refusal = dataDirRefusal(dataDir, home);
      if (refusal !== null) {
        err(refusal);
        return EXIT.FAIL;
      }
      const items = listData(dataDir);
      rmSync(dataDir, { recursive: true, force: true });
      out(`기록·설정 폴더를 지웠습니다: ${dataDir}`);
      for (const it of items) out(`  - ${it.name}${it.kind === 'folder' ? '/' : ''} (${bytesText(it.bytes)})`);
      if (items.length === 0) out('  (비어 있었습니다)');
    }
  } else if (existsSync(dataDir)) {
    out(`기록·설정 폴더는 그대로 둡니다: ${dataDir} (지우려면 --purge-data)`);
  }

  out('');
  if (failedAny) {
    out(`일부 기기(${result?.failed.map((f) => f.deviceId).join(', ')})는 지우지 못했습니다. 그 기기가 켜진 뒤 uninstall 을 다시 실행하세요.`);
  }
  out(`프로그램 폴더는 지우지 않았습니다. 완전히 없애려면 아래 한 줄을 직접 실행하세요:\n  rm -rf ${shellQuote(deps.repoRoot)}`);
  if (existsSync(dataDir) && dataDir.startsWith(`${deps.repoRoot}/`)) out('  (남겨 둔 기록·설정 폴더도 그 폴더 안에 있어 함께 지워집니다.)');
  return failedAny ? EXIT.FAIL : EXIT.OK;
}

/** @param {string} s */
const shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Open the settings and a connection manager that is never started, and delete the helper folder everywhere.
 * @param {UninstallDeps} deps @param {import('./hub-args.js').HubArgs} hub @param {string} dataDir
 */
async function cleanDevices(deps, hub, dataDir) {
  const { openConfig } = await import('../../hub/config/index.js');
  const { createConnectionManager, makeHostNames } = await import('../../hub/connect/index.js');
  /** @type {{hostNames?: () => string[], spawn?: Function, helper?: any, homeDir?: string}} */
  let env = deps.environment ?? {};
  if (deps.environment === undefined && hub.dev) {
    const { createDevEnvironment } = await import('../../hub/server/devmode.js');
    env = await createDevEnvironment({ dataDir, selfDeviceId: hub.self ?? 'm02' });
  }
  const hostNames = env.hostNames ?? makeHostNames();
  /** @type {unknown[]} */
  const problems = [];
  const config = openConfig({ path: join(dataDir, 'settings.json'), hostNames, ...(hub.self ? { selfDeviceId: hub.self } : {}), onError: (e) => problems.push(e) });
  // The manager insists on a store; uninstall never reads or writes history, so a store that does nothing is enough.
  const store = { ingest() {}, saveProcs() {}, hasHistory: () => false };
  const manager = createConnectionManager({
    config,
    store,
    hostNames,
    ...(env.spawn ? { spawn: env.spawn } : {}),
    ...(env.helper ? { helper: env.helper } : {}),
    ...(env.homeDir ? { homeDir: env.homeDir } : {}),
    onError: (e) => problems.push(e),
  });
  try {
    return await manager.removeHelperEverywhere();
  } finally {
    await manager.stop();
    config.close();
  }
}

