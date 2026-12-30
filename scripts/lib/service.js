// The login service of the hub on the Mac Studio (spec 10.3): a per-user LaunchAgent.
//
// `createService(deps)` holds the logic; every outside effect is injected (`run` = launchctl, `fetch`, `sleep`, the
// output functions), so tests drive it with a fake launchctl and real temporary folders. `service-cli.js` is the
// command line around it.
//
// Verbs: install | start | stop | restart | status | remove. All are idempotent, print one Korean line per result,
// and return the exit code (0 only on success). Modern launchctl verbs only: bootstrap, bootout, kickstart, print.
//   install  write the property list and register it (RunAtLoad: it starts now and at every login)
//   start    register again if stopped; no-op when running
//   stop     bootout: really stopped until the next `start` or the next login. Exit 0 when already stopped
//   restart  kickstart -k (or register when stopped)
//   remove   bootout and delete the property list (data and log stay)
//   status   exit 0 running and answering; 1 not registered; 3 registered, not running; 4 running, not answering;
//            5 registered on another port than the expected FLEET_DASH_PORT

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDirFor, parseHubArgs } from './hub-args.js';
import { DEFAULT_LABEL, DEFAULT_PORT, checkLabel, checkPort, parsePlist, renderPlist } from './plist.js';

/** 127 = no usable node (given by the sh entry files, which look for node). */
export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2, NOT_RUNNING: 3, NOT_ANSWERING: 4, PORT_MISMATCH: 5, NODE_MISSING: 127 });

/** The launchd stdout/stderr file is turned into `<name>.1` on start/restart when it is bigger than this. */
export const LOG_ROTATE_BYTES = 1024 * 1024;
export const LOG_NAME = 'launchd.log';

/**
 * @typedef {object} RunResult
 * @property {number} code @property {string} stdout @property {string} stderr
 *
 * @typedef {object} ServiceDeps
 * @property {Record<string, string|undefined>} env
 * @property {string} repoRoot  absolute install folder (the one that holds hub/main.js)
 * @property {string} nodePath  absolute node
 * @property {string} home  the user's home folder
 * @property {number} uid
 * @property {(file: string, args: string[]) => Promise<RunResult>} run  runs `/bin/launchctl`
 * @property {(text: string) => void} out @property {(text: string) => void} err
 * @property {(ms: number) => Promise<void>} sleep
 * @property {typeof fetch} fetch
 * @property {number} [pollMs]  how often to look again while waiting (default 250)
 * @property {number} [settleMs]  how long to wait for a stop or a start to show (default 15000)
 */

/** @param {ServiceDeps} deps */
export function createService(deps) {
  const { env, repoRoot, nodePath, home, uid, run, sleep } = deps;
  const out = (/** @type {string} */ s) => deps.out(`${s}\n`);
  const err = (/** @type {string} */ s) => deps.err(`${s}\n`);
  const pollMs = deps.pollMs ?? 250;
  const settleMs = deps.settleMs ?? 15_000;
  const label = checkLabel(env.FLEET_DASH_LABEL && env.FLEET_DASH_LABEL !== '' ? env.FLEET_DASH_LABEL : DEFAULT_LABEL);
  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  const plistDir = join(home, 'Library', 'LaunchAgents');
  const plistPath = join(plistDir, `${label}.plist`);
  const launchctl = (/** @type {string[]} */ ...args) => run('/bin/launchctl', args);

  /** @returns {{label: string, nodePath: string, mainJs: string, port: number|null, hubArgs: string[], repoRoot: string, logFile: string}|null} */
  function readPlist() {
    try {
      return parsePlist(readFileSync(plistPath, 'utf8'));
    } catch {
      return null;
    }
  }

  /** What launchd knows about the job. @returns {Promise<{loaded: boolean, running: boolean, pid: number|null}>} */
  async function inspect() {
    const r = await launchctl('print', target);
    if (r.code !== 0) return { loaded: false, running: false, pid: null };
    const pid = /^\s*pid = (\d+)\s*$/m.exec(r.stdout);
    const state = /^\s*state = ([^\n]+?)\s*$/m.exec(r.stdout);
    const running = pid !== null || state?.[1] === 'running';
    return { loaded: true, running, pid: pid ? Number(pid[1]) : null };
  }

  /** @param {() => Promise<boolean>} done @param {number} [ms] */
  async function waitUntil(done, ms = settleMs) {
    const end = Date.now() + ms;
    for (;;) {
      if (await done()) return true;
      if (Date.now() >= end) return false;
      await sleep(pollMs);
    }
  }

  /**
   * The property list text for the current environment: the port and hub arguments come from the environment when
   * it names them (FLEET_DASH_PORT, FLEET_DASH_HUB_ARGS), else from the list already on disk, else the defaults.
   */
  function desired() {
    const existing = readPlist();
    const port = env.FLEET_DASH_PORT !== undefined && env.FLEET_DASH_PORT !== ''
      ? checkPort(env.FLEET_DASH_PORT)
      : existing?.port ?? DEFAULT_PORT;
    const hubArgs = env.FLEET_DASH_HUB_ARGS !== undefined ? parseHubArgs(env.FLEET_DASH_HUB_ARGS) : parseHubArgs(existing?.hubArgs ?? []);
    const dataDir = dataDirFor(hubArgs, repoRoot);
    const nodeDir = dirname(nodePath);
    const base = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    const pathValue = [...(base.includes(nodeDir) ? [] : [nodeDir]), ...base].join(':');
    const text = renderPlist({ label, nodePath, repoRoot, port, hubArgs: hubArgs.args, logFile: join(dataDir, LOG_NAME), path: pathValue });
    return { text, port, dataDir };
  }

  /** Write the property list when it differs. @returns {{changed: boolean, port: number, dataDir: string}} */
  function syncPlist() {
    const d = desired();
    mkdirSync(d.dataDir, { recursive: true });
    mkdirSync(plistDir, { recursive: true });
    let current = null;
    try {
      current = readFileSync(plistPath, 'utf8');
    } catch {
      current = null;
    }
    if (current === d.text) return { changed: false, port: d.port, dataDir: d.dataDir };
    const tmp = `${plistPath}.tmp.${process.pid}`;
    writeFileSync(tmp, d.text, { mode: 0o644 });
    renameSync(tmp, plistPath);
    return { changed: true, port: d.port, dataDir: d.dataDir };
  }

  /** Keep the launchd stdout/stderr file bounded: one old copy. Only when nothing holds it open is it exact. */
  function rotateLog(/** @type {string} */ dataDir) {
    const file = join(dataDir, LOG_NAME);
    try {
      if (statSync(file).size > LOG_ROTATE_BYTES) renameSync(file, `${file}.1`);
    } catch {
      // no file yet: nothing to rotate
    }
  }

  /** @param {RunResult} r @returns {string} */
  function bootstrapHint(r) {
    const text = `${r.stderr}${r.stdout}`.trim();
    if (/Domain does not support|125:/.test(text)) {
      return '이 맥에 로그인한 화면 세션이 없어 로그인 서비스를 등록할 수 없습니다. 맥 스튜디오에 로그인한 뒤 다시 실행하세요. (자동 로그인이 꺼져 있습니다)';
    }
    return text === '' ? `launchctl 종료 코드 ${r.code}` : text.split('\n').slice(-3).join(' / ');
  }

  async function bootout() {
    const r = await launchctl('bootout', target);
    const gone = await waitUntil(async () => !(await inspect()).loaded);
    return { ok: gone, detail: `${r.stderr}${r.stdout}`.trim() };
  }

  /** Register and wait for a process. @param {string} dataDir */
  async function bootstrap(dataDir) {
    rotateLog(dataDir);
    const r = await launchctl('bootstrap', domain, plistPath);
    if (r.code !== 0) return { ok: false, pid: null, message: `서비스를 등록하지 못했습니다: ${bootstrapHint(r)}` };
    /** @type {number|null} */
    let pid = null;
    const up = await waitUntil(async () => {
      const s = await inspect();
      pid = s.pid;
      return s.running;
    }, Math.min(settleMs, 8000));
    if (!up) {
      return { ok: false, pid: null, message: `서비스는 등록됐지만 실행 중이 아닙니다. 로그를 확인하세요: ${join(dataDir, LOG_NAME)}` };
    }
    return { ok: true, pid, message: '' };
  }

  /** Apply a changed property list to a loaded job: it must be registered again to be read. */
  async function reload(/** @type {string} */ dataDir) {
    const b = await bootout();
    if (!b.ok) return { ok: false, pid: null, message: `기존 서비스를 내리지 못했습니다. ${b.detail}` };
    return bootstrap(dataDir);
  }

  const pidText = (/** @type {number|null} */ pid) => (pid === null ? '' : ` (pid ${pid})`);

  async function install() {
    let sync;
    try {
      if (!existsSync(join(repoRoot, 'hub', 'main.js'))) throw new Error(`본체 파일을 찾을 수 없습니다: ${join(repoRoot, 'hub', 'main.js')}`);
      sync = syncPlist();
    } catch (e) {
      err(`설치하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
      return EXIT.FAIL;
    }
    const s = await inspect();
    if (s.loaded && !sync.changed) {
      out(`이미 등록되어 있습니다: ${label}${s.running ? `, 실행 중${pidText(s.pid)}` : ', 지금은 실행 중이 아닙니다 (start 로 시작)'} · 포트 ${sync.port}`);
      return EXIT.OK;
    }
    const r = s.loaded ? await reload(sync.dataDir) : await bootstrap(sync.dataDir);
    if (!r.ok) {
      err(r.message);
      return EXIT.FAIL;
    }
    out(`서비스를 ${s.loaded ? '새 설정으로 다시 ' : ''}등록하고 시작했습니다: ${label}${pidText(r.pid)} · 포트 ${sync.port} · 설정 파일 ${plistPath}`);
    return EXIT.OK;
  }

  async function start() {
    if (!existsSync(plistPath)) {
      err(`등록되어 있지 않습니다: ${plistPath} 이(가) 없습니다. 먼저 install 을 실행하세요.`);
      return EXIT.FAIL;
    }
    let sync;
    try {
      sync = syncPlist();
    } catch (e) {
      err(`시작하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
      return EXIT.FAIL;
    }
    const s = await inspect();
    if (s.loaded && !sync.changed) {
      if (s.running) {
        out(`이미 실행 중입니다: ${label}${pidText(s.pid)}`);
        return EXIT.OK;
      }
      rotateLog(sync.dataDir);
      const k = await launchctl('kickstart', target);
      const up = k.code === 0 && await waitUntil(async () => (await inspect()).running, 8000);
      if (!up) {
        err(`시작하지 못했습니다: ${`${k.stderr}${k.stdout}`.trim() || '실행 중으로 바뀌지 않았습니다'}`);
        return EXIT.FAIL;
      }
      out(`서비스를 시작했습니다: ${label}`);
      return EXIT.OK;
    }
    const r = s.loaded ? await reload(sync.dataDir) : await bootstrap(sync.dataDir);
    if (!r.ok) {
      err(r.message);
      return EXIT.FAIL;
    }
    out(`서비스를 시작했습니다: ${label}${pidText(r.pid)}`);
    return EXIT.OK;
  }

  async function stop() {
    const s = await inspect();
    if (!s.loaded) {
      out(`이미 멈춰 있습니다: ${label}`);
      return EXIT.OK;
    }
    const b = await bootout();
    if (!b.ok) {
      err(`서비스를 멈추지 못했습니다. ${b.detail}`);
      return EXIT.FAIL;
    }
    out(`서비스를 멈췄습니다: ${label} (start 로 다시 시작합니다. 다음 로그인 때도 자동으로 다시 시작됩니다)`);
    return EXIT.OK;
  }

  async function restart() {
    if (!existsSync(plistPath)) {
      err(`등록되어 있지 않습니다: ${plistPath} 이(가) 없습니다. 먼저 install 을 실행하세요.`);
      return EXIT.FAIL;
    }
    let sync;
    try {
      sync = syncPlist();
    } catch (e) {
      err(`다시 시작하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
      return EXIT.FAIL;
    }
    const s = await inspect();
    if (s.loaded && !sync.changed) {
      rotateLog(sync.dataDir);
      const k = await launchctl('kickstart', '-k', target);
      if (k.code !== 0) {
        err(`다시 시작하지 못했습니다: ${`${k.stderr}${k.stdout}`.trim() || `launchctl 종료 코드 ${k.code}`}`);
        return EXIT.FAIL;
      }
      /** @type {number|null} */
      let pid = null;
      const up = await waitUntil(async () => {
        const n = await inspect();
        pid = n.pid;
        return n.running && (s.pid === null || n.pid !== s.pid);
      }, 10_000);
      if (!up) {
        err(`다시 시작했지만 새 프로세스를 확인하지 못했습니다. 로그를 확인하세요: ${join(sync.dataDir, LOG_NAME)}`);
        return EXIT.FAIL;
      }
      out(`서비스를 다시 시작했습니다: ${label}${pidText(pid)}`);
      return EXIT.OK;
    }
    const r = s.loaded ? await reload(sync.dataDir) : await bootstrap(sync.dataDir);
    if (!r.ok) {
      err(r.message);
      return EXIT.FAIL;
    }
    out(`서비스를 다시 시작했습니다: ${label}${pidText(r.pid)}`);
    return EXIT.OK;
  }

  async function remove() {
    const s = await inspect();
    if (s.loaded) {
      const b = await bootout();
      if (!b.ok) {
        err(`서비스를 내리지 못했습니다. ${b.detail}`);
        return EXIT.FAIL;
      }
    }
    let deleted = false;
    try {
      unlinkSync(plistPath);
      deleted = true;
    } catch (e) {
      if (!(e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')) {
        err(`설정 파일을 지우지 못했습니다: ${plistPath} (${e instanceof Error ? e.message : String(e)})`);
        return EXIT.FAIL;
      }
    }
    out(s.loaded || deleted ? `서비스 등록을 풀었습니다: ${label}${deleted ? ` (설정 파일 ${plistPath} 삭제)` : ''}` : `등록된 서비스가 없습니다: ${label}`);
    return EXIT.OK;
  }

  /** @param {number} port @returns {Promise<{status: number, devices: string[]|null, urls: string[]}|null>} */
  async function probe(port) {
    try {
      const res = await deps.fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(3000) });
      let devices = null;
      /** @type {string[]} */
      let urls = [];
      if (res.status === 200) {
        const body = await res.json();
        if (Array.isArray(body?.devices)) devices = body.devices.map((/** @type {any} */ d) => String(d?.id));
        if (Array.isArray(body?.urls)) urls = body.urls.filter((/** @type {unknown} */ u) => typeof u === 'string');
      }
      return { status: res.status, devices, urls };
    } catch {
      return null;
    }
  }

  /** @param {{wait?: number}} [opts] */
  async function status(opts = {}) {
    const p = readPlist();
    const s = await inspect();
    out(`서비스 이름: ${label}`);
    if (!s.loaded && p === null) {
      out(`등록: 아니오 (${plistPath} 없음). install 로 등록하세요.`);
      return EXIT.FAIL;
    }
    out(`등록: ${s.loaded ? '예' : '설정 파일만 있음 (지금은 내려가 있음)'} (${plistPath})`);
    const port = p?.port ?? null;
    out(`포트: ${port ?? '알 수 없음'}`);
    const expected = env.FLEET_DASH_PORT;
    if (expected !== undefined && expected !== '' && port !== Number(expected)) {
      err(`등록된 포트(${port ?? '알 수 없음'})가 기대한 포트(${expected})와 다릅니다.`);
      return EXIT.PORT_MISMATCH;
    }
    out(`실행: ${s.running ? `실행 중${pidText(s.pid)}` : '멈춰 있음 (start 로 시작)'}`);
    if (p !== null) out(`로그: ${join(dirname(p.logFile), 'hub.log')} (서비스 출력: ${p.logFile})`);
    if (!s.running) return EXIT.NOT_RUNNING;
    if (port === null) return EXIT.NOT_ANSWERING;
    const wait = opts.wait ?? 0;
    /** @type {Awaited<ReturnType<typeof probe>>} */
    let r = null;
    await waitUntil(async () => {
      r = await probe(port);
      return r !== null && r.status === 200 && r.devices !== null;
    }, wait * 1000);
    if (r === null || /** @type {any} */ (r).status !== 200 || /** @type {any} */ (r).devices === null) {
      const got = /** @type {any} */ (r);
      out(`응답: 없음${got === null ? '' : ` (HTTP ${got.status})`} — 본체가 아직 시작 중이거나 문제가 있습니다.`);
      return EXIT.NOT_ANSWERING;
    }
    const ok = /** @type {{status: number, devices: string[], urls: string[]}} */ (r);
    out(`응답: 정상 (HTTP 200, 기기 ${ok.devices.length}대: ${ok.devices.join(', ')})`);
    if (ok.urls.length > 0) out(`열린 주소: ${ok.urls.join('  ')}`);
    return EXIT.OK;
  }

  return { install, start, stop, restart, remove, status, label, plistPath, target };
}
