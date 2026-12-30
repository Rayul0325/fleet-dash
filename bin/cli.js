// The command logic of `fleet-dash` (spec 10.2). `run(argv, deps)` returns an exit status and never
// calls process.exit; `bin/fleet-dash` is a thin wrapper around it, tests call it with fakes.
//
// Device and settings commands talk to the hub on http://127.0.0.1:<port> only. start/stop/restart/
// uninstall hand over to the scripts of the repository.

import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RULES, DEFAULTS, DEVICE_STATUS, VALUE_LABELS, settingNames, unitOf } from '../hub/contract.js';
import { clean, formatAgo, formatLocalTime, table } from './text.js';

/**
 * Exit statuses. Stable: install scripts and the README rely on them.
 * `start|stop|restart|uninstall` exit with the status of the script they ran instead
 * (a script's own status can be any number, including the ones below).
 */
export const EXIT = Object.freeze({
  OK: 0, // done
  HUB_ERROR: 1, // the hub answered with an error (or with something that is not a hub answer)
  USAGE: 2, // wrong command line; nothing was sent
  HUB_DOWN: 3, // the hub is not running (connection refused, or no answer in time)
  NOT_INSTALLED: 4, // scripts/service or scripts/uninstall is missing or not executable
});

/** Request timeout for one call to the hub. */
export const DEFAULT_TIMEOUT_MS = 10_000;

const SERVICE_COMMANDS = ['start', 'stop', 'restart'];

const KIND_LABEL = Object.freeze({
  mac: '맥',
  windows: '윈도우',
  unsupported: '지원하지 않는 종류',
  unknown: '아직 모름',
});

const HELPER_LABEL = Object.freeze({
  pending: '보조 프로그램 설치 대기',
  installed: '보조 프로그램 설치됨',
  failed: '보조 프로그램 설치 실패',
});

const RULE_LABEL = Object.freeze({
  'gpu-temp': 'GPU 온도',
  'sensor-temp': '센서 온도',
  'disk-full': '저장장치 사용률',
  'ram-full': 'RAM 사용률',
  'ssd-health': 'SSD 상태',
});

const USAGE = [
  'fleet-dash - 기기 상태 대시보드 명령',
  '',
  '사용법: fleet-dash <명령> [옵션]',
  '',
  '  status                              본체가 켜져 있는지, 기기별 상태, 진행 중인 경고 수',
  '  device list                         등록된 기기 목록',
  '  device add <기기 ID>                기기 추가 (ID = 이 컴퓨터의 SSH 접속 이름)',
  '  device remove <기기 ID>             기기 빼기 (기록은 보관 기간이 지날 때까지 남음)',
  '  settings get                        현재 설정 보기',
  '  settings set <이름> <값> [--yes]    설정 바꾸기 (보관 기간을 줄일 때는 --yes 필요)',
  '  start | stop | restart              본체 켜기 | 끄기 | 다시 켜기',
  '  uninstall [--purge-data]            전부 지우기 (--purge-data: 기록·설정도 지움)',
  '  help                                이 안내',
  '',
  '옵션:',
  '  --port N    본체 포트 (기본 4780, 환경 변수 FLEET_DASH_PORT로도 정할 수 있음)',
  '',
  '설정 이름: ' + settingNames().join(', '),
  '',
  '종료 코드: 0 성공 | 1 본체가 오류로 답함 | 2 명령을 잘못 씀 | 3 본체가 꺼져 있음 | 4 아직 설치되지 않음',
];

/**
 * @typedef {object} Deps
 * @property {typeof fetch} fetch
 * @property {{write(s: string): unknown}} stdout
 * @property {{write(s: string): unknown}} stderr
 * @property {Record<string, string|undefined>} env
 * @property {typeof import('node:child_process').spawn} spawn
 * @property {string} repoRoot folder that holds `scripts/`
 * @property {number} [timeoutMs] per request, default DEFAULT_TIMEOUT_MS
 */

/**
 * @typedef {object} Ctx
 * @property {Deps} deps
 * @property {(s: string) => void} out
 * @property {(s: string) => void} err
 * @property {string} base e.g. http://127.0.0.1:4780
 * @property {number} port
 */

/** The hub could not be reached (not running, or it did not answer in time). */
class HubDown extends Error {
  /** @param {boolean} timedOut */
  constructor(timedOut) {
    super(timedOut ? 'timeout' : 'refused');
    this.timedOut = timedOut;
  }
}

/** Something answered, but it was not an error body of the hub. */
class NotAHub extends Error {}

/** The hub answered with `{error:{code,message,detail}}`. */
class HubError extends Error {
  /** @param {number} status @param {{code:string,message:string,detail:unknown}} error */
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.code = error.code;
    this.detail = error.detail;
  }
}

// ---------------------------------------------------------------- argument parsing

/**
 * @typedef {{kind:'help'}
 *   | {kind:'usage-error', message:string}
 *   | {kind:'script', script:'service'|'uninstall', args:string[], port:string|null}
 *   | {kind:'command', command:string, args:string[], yes:boolean, port:string|null}} Parsed
 */

/**
 * Turn the command line into a command. Pure: nothing is sent, nothing is printed.
 * `start|stop|restart|uninstall` keep everything after the command word exactly as typed.
 * @param {string[]} argv
 * @returns {Parsed}
 */
export function parseArgs(argv) {
  let i = 0;
  /** @type {string|null} */
  let port = null;
  // Options before the command word.
  for (; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') {
      if (i + 1 >= argv.length) return { kind: 'usage-error', message: '--port 뒤에 포트 번호를 적어 주세요.' };
      port = argv[i + 1];
      i += 1;
    } else if (a.startsWith('--port=')) {
      port = a.slice('--port='.length);
    } else if (a === '--help' || a === '-h') {
      return { kind: 'help' };
    } else {
      break;
    }
  }
  if (i >= argv.length) return { kind: 'help' };
  const command = argv[i];
  const rest = argv.slice(i + 1);

  if (command === 'help') return { kind: 'help' };
  if (SERVICE_COMMANDS.includes(command)) return { kind: 'script', script: 'service', args: [command, ...rest], port };
  if (command === 'uninstall') return { kind: 'script', script: 'uninstall', args: rest, port };

  // Remaining commands: `--port`, `--yes` and `--help` may stand anywhere after the command word.
  const args = [];
  let yes = false;
  for (let j = 0; j < rest.length; j += 1) {
    const a = rest[j];
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (a === '--yes') yes = true;
    else if (a === '--port') {
      if (j + 1 >= rest.length) return { kind: 'usage-error', message: '--port 뒤에 포트 번호를 적어 주세요.' };
      port = rest[j + 1];
      j += 1;
    } else if (a.startsWith('--port=')) port = a.slice('--port='.length);
    else if (/^-[A-Za-z-]/.test(a)) return { kind: 'usage-error', message: `알 수 없는 옵션입니다: ${clean(a)}` };
    else args.push(a); // includes negative numbers such as -5
  }

  const sub = args[0];
  const bad = (/** @type {string} */ message) => /** @type {Parsed} */ ({ kind: 'usage-error', message });
  /** @param {number} n */
  const exactly = (n) => args.length === n;
  /** @param {string} name */
  const noYes = (name) => (yes ? bad(`--yes는 'settings set' 에서만 쓸 수 있습니다. (${name})`) : null);

  switch (command) {
    case 'status':
      if (!exactly(0)) return bad("'status' 뒤에는 아무것도 붙이지 않습니다.");
      return noYes('status') ?? { kind: 'command', command: 'status', args: [], yes, port };
    case 'device':
      if (sub === 'list') {
        if (!exactly(1)) return bad("'device list' 뒤에는 아무것도 붙이지 않습니다.");
        return noYes('device list') ?? { kind: 'command', command: 'device-list', args: [], yes, port };
      }
      if (sub === 'add' || sub === 'remove') {
        if (!exactly(2)) return bad(`'device ${sub}' 뒤에는 기기 ID 하나를 적어 주세요. 예: fleet-dash device ${sub} m03`);
        return noYes(`device ${sub}`) ?? { kind: 'command', command: `device-${sub}`, args: [args[1]], yes, port };
      }
      return bad("'device' 뒤에는 list, add <기기 ID>, remove <기기 ID> 중 하나를 적어 주세요.");
    case 'settings':
      if (sub === 'get') {
        if (!exactly(1)) return bad("'settings get' 뒤에는 아무것도 붙이지 않습니다.");
        return noYes('settings get') ?? { kind: 'command', command: 'settings-get', args: [], yes, port };
      }
      if (sub === 'set') {
        if (!exactly(3)) return bad("'settings set' 뒤에는 이름과 값을 적어 주세요. 예: fleet-dash settings set retentionDays 60");
        return { kind: 'command', command: 'settings-set', args: [args[1], args[2]], yes, port };
      }
      return bad("'settings' 뒤에는 get 또는 set <이름> <값> 을 적어 주세요.");
    default:
      return bad(`알 수 없는 명령입니다: ${clean(command)}`);
  }
}

/**
 * Resolve the hub port: `--port`, else FLEET_DASH_PORT, else the default.
 * @param {string|null} flag @param {Record<string,string|undefined>} env
 * @returns {{port:number}|{error:string}}
 */
export function resolvePort(flag, env) {
  const fromFlag = flag !== null;
  const raw = fromFlag ? flag : env.FLEET_DASH_PORT !== undefined && env.FLEET_DASH_PORT !== '' ? env.FLEET_DASH_PORT : null;
  if (raw === null) return { port: DEFAULTS.port };
  if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    return { error: `${fromFlag ? '--port' : 'FLEET_DASH_PORT'} 값 "${clean(raw).slice(0, 20)}" 은(는) 1부터 65535 사이의 포트 번호가 아닙니다.` };
  }
  return { port: Number(raw) };
}

// ---------------------------------------------------------------- talking to the hub

/**
 * One request to the hub. Resolves with the parsed JSON body of a 2xx answer.
 * @param {Ctx} ctx
 * @param {'GET'|'POST'|'PUT'|'DELETE'} method
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<any>}
 * @throws {HubDown | HubError | NotAHub}
 */
async function call(ctx, method, path, body) {
  const hasBody = body !== undefined;
  /** @type {Response} */
  let res;
  let text;
  try {
    res = await ctx.deps.fetch(`${ctx.base}${path}`, {
      method,
      headers: hasBody ? { 'content-type': 'application/json' } : {},
      body: hasBody ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(ctx.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    const name = e && typeof e === 'object' && 'name' in e ? String(e.name) : '';
    throw new HubDown(name === 'TimeoutError' || name === 'AbortError');
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (res.ok) {
    if (json === undefined) throw new NotAHub(`HTTP ${res.status}`);
    return json;
  }
  const e = json && typeof json === 'object' ? json.error : null;
  if (e && typeof e === 'object' && typeof e.code === 'string' && typeof e.message === 'string') {
    throw new HubError(res.status, { code: e.code, message: e.message, detail: e.detail ?? null });
  }
  throw new NotAHub(`HTTP ${res.status}`);
}

/**
 * Print what went wrong in plain Korean and return the exit status.
 * @param {Ctx} ctx @param {unknown} e
 * @returns {number}
 */
function failure(ctx, e) {
  if (e instanceof HubDown) {
    ctx.err(
      e.timedOut
        ? `본체가 제때 응답하지 않습니다. (${ctx.base} 에서 ${(ctx.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000}초 안에 답이 없었습니다.)\n`
        : `본체가 켜져 있지 않습니다. (${ctx.base} 에 연결할 수 없었습니다.)\n`,
    );
    ctx.err("맥 스튜디오에서는 'fleet-dash start' 로 켤 수 있고, 개발용 본체는 'npm run dev' 로 켭니다.\n");
    ctx.err("다른 포트로 켜 두었다면 'fleet-dash --port 포트번호 ...' 로 알려 주세요.\n");
    return EXIT.HUB_DOWN;
  }
  if (e instanceof HubError) {
    ctx.err(`오류: ${clean(e.message)}\n`);
    ctx.err(`오류 코드: ${clean(e.code)}\n`);
    return EXIT.HUB_ERROR;
  }
  if (e instanceof NotAHub) {
    ctx.err(`${ctx.base} 에서 fleet-dash 본체가 아닌 것이 응답했습니다. (${clean(e.message)}) 포트 번호를 확인해 주세요.\n`);
    return EXIT.HUB_ERROR;
  }
  ctx.err(`예상하지 못한 오류가 났습니다: ${clean(e instanceof Error ? e.message : e)}\n`);
  return EXIT.HUB_ERROR;
}

/** @param {unknown} state @returns {{devices:any[],settings:any,warnings:any[],now:number|null}} */
function checkState(state) {
  const s = /** @type {any} */ (state);
  if (!s || typeof s !== 'object' || !Array.isArray(s.devices) || !s.settings || typeof s.settings !== 'object') {
    throw new NotAHub('상태 응답의 모양이 다릅니다');
  }
  return { devices: s.devices, settings: s.settings, warnings: Array.isArray(s.warnings) ? s.warnings : [], urls: Array.isArray(s.urls) ? s.urls : [], now: typeof s.now === 'number' ? s.now : null };
}

// ---------------------------------------------------------------- commands

/** @param {any} d */
const statusLabel = (d) => clean(DEVICE_STATUS[/** @type {keyof typeof DEVICE_STATUS} */ (d.status)] ?? d.status ?? '알 수 없음');

/** @param {any} d */
const kindLabel = (d) => clean(KIND_LABEL[/** @type {keyof typeof KIND_LABEL} */ (d.kind)] ?? d.kind ?? '알 수 없음');

/** @param {any[]} devices */
const sortedByOrder = (devices) => [...devices].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

/** @param {string} reason */
function authReason(reason) {
  switch (reason) {
    case 'key_rejected': return '접속 열쇠가 거부됨';
    case 'host_key_unknown': return '처음 보는 기기라 확인이 필요함';
    case 'host_key_changed': return '기기의 신원 정보가 이전과 달라짐';
    default: return reason ? clean(reason) : '';
  }
}

/**
 * Notes for one device in the status table.
 * @param {any} d @param {number} now
 * @returns {string[]}
 */
function deviceNotes(d, now) {
  const notes = [];
  if (d.local === true) notes.push('본체가 있는 컴퓨터');
  if (d.status === 'unreachable' && typeof d.lastSeenAt === 'number') {
    notes.push(`마지막 응답 ${formatAgo(now - d.lastSeenAt)}`);
  }
  if (d.series === null && d.lastSeenAt == null) notes.push(VALUE_LABELS.neverConnected);
  if (d.status === 'auth_failed') {
    const r = authReason(d.statusReason);
    if (r) notes.push(r);
  }
  if (d.kind === 'mac' && d.helper && typeof d.helper === 'object') {
    const label = HELPER_LABEL[/** @type {keyof typeof HELPER_LABEL} */ (d.helper.state)];
    if (label) {
      let t = label;
      if (d.helper.state === 'failed' && d.helper.reason) t += ` (${clean(d.helper.reason)})`;
      notes.push(t);
    }
    if (d.helper.leftover === true) notes.push('기기에 보조 프로그램 파일이 남아 있음');
  }
  return notes;
}

/** @param {Ctx} ctx */
async function cmdStatus(ctx) {
  const st = checkState(await call(ctx, 'GET', '/api/state'));
  const now = st.now ?? Date.now();
  ctx.out(`본체: 실행 중 (${ctx.base}/)\n`);
  const urls = Array.isArray(st.urls) ? st.urls.filter((u) => typeof u === 'string').map((u) => clean(u)) : [];
  if (urls.length > 0) {
    ctx.out('  화면을 여는 주소:\n');
    for (const u of urls) ctx.out(`    ${u}${/\/\/127\./.test(u) ? '  (이 컴퓨터에서만)' : '  (테일스케일로 연결된 다른 기기에서)'}\n`);
    if (urls.length === 1) ctx.out('  테일스케일 주소가 없어 이 컴퓨터에서만 열립니다.\n');
  }
  ctx.out('\n');
  const devices = sortedByOrder(st.devices);
  if (devices.length === 0) {
    ctx.out('등록된 기기가 없습니다.\n');
  } else {
    ctx.out(`기기 ${devices.length}대\n`);
    const rows = devices.map((d) => [d.displayName, d.id, statusLabel(d), deviceNotes(d, now).join(' · ')]);
    for (const line of table(['이름', 'ID', '상태', '참고'], rows)) ctx.out(`${line}\n`);
    for (const d of devices.filter((x) => x.statusReason === 'host_key_unknown' && typeof x.id === 'string')) {
      ctx.out(`\n'${clean(d.id)}' 은(는) 맥 스튜디오에서 한 번 직접 접속해 확인해 주세요: ssh ${clean(d.id)}\n`);
    }
  }
  const unknown = st.warnings.filter((w) => w && w.state === 'unknown').length;
  ctx.out(`\n진행 중인 경고: ${st.warnings.length}개`);
  if (unknown > 0) ctx.out(` (그중 ${unknown}개는 기기가 응답하지 않아 지금 확인할 수 없음)`);
  ctx.out('\n');
  return EXIT.OK;
}

/** @param {Ctx} ctx */
async function cmdDeviceList(ctx) {
  const st = checkState(await call(ctx, 'GET', '/api/state'));
  const devices = sortedByOrder(st.devices);
  if (devices.length === 0) {
    ctx.out('등록된 기기가 없습니다.\n');
    return EXIT.OK;
  }
  const rows = devices.map((d) => [d.id, d.displayName, kindLabel(d), statusLabel(d)]);
  for (const line of table(['ID', '이름', '종류', '상태'], rows)) ctx.out(`${line}\n`);
  return EXIT.OK;
}

/** @param {Ctx} ctx @param {string} id */
async function cmdDeviceAdd(ctx, id) {
  try {
    await call(ctx, 'POST', '/api/devices', { id });
  } catch (e) {
    if (e instanceof HubError && e.code === 'unknown_host_name') {
      const status = failure(ctx, e);
      await listAddableNames(ctx);
      return status;
    }
    throw e;
  }
  ctx.out(`'${clean(id)}' 기기를 추가했습니다. 본체가 곧 연결을 시작하며, 연결되지 않는 기기도 목록에 남아 '응답 없음'으로 표시됩니다.\n`);
  return EXIT.OK;
}

/** After `unknown_host_name`: show which names can be added. Never fails the command by itself. @param {Ctx} ctx */
async function listAddableNames(ctx) {
  let names;
  try {
    names = await call(ctx, 'GET', '/api/host-names');
  } catch {
    return;
  }
  if (!Array.isArray(names)) return;
  if (names.length === 0) {
    ctx.err('지금 추가할 수 있는 이름이 없습니다.\n');
    return;
  }
  ctx.err('추가할 수 있는 이름:\n');
  for (const n of names) {
    if (!n || typeof n.name !== 'string') continue;
    ctx.err(`  ${clean(n.name)}${n.removed === true ? '  (전에 뺀 기기 - 다시 추가하면 기록이 이어집니다)' : ''}\n`);
  }
}

/** @param {Ctx} ctx @param {string} id */
async function cmdDeviceRemove(ctx, id) {
  await call(ctx, 'DELETE', `/api/devices/${encodeURIComponent(id)}`);
  ctx.out(`'${clean(id)}' 기기를 목록에서 뺐습니다. 지금까지의 기록은 보관 기간이 지날 때까지 남고, 같은 이름으로 다시 추가하면 이어집니다.\n`);
  return EXIT.OK;
}

/** @param {string} name */
function settingUnit(name) {
  if (name === 'retentionDays') return '일';
  const m = /^rule\.(.+)\.(threshold|sustainSec)$/.exec(name);
  if (!m) return '';
  if (m[2] === 'sustainSec') return '초';
  const rule = DEFAULT_RULES.find((r) => r.id === m[1]);
  return rule ? unitOf(rule.target) : '';
}

/** @param {string} name */
function settingLabel(name) {
  if (name === 'retentionDays') return '기록 보관 기간';
  const m = /^rule\.(.+)\.(threshold|sustainSec)$/.exec(name);
  if (!m) return '';
  const what = RULE_LABEL[/** @type {keyof typeof RULE_LABEL} */ (m[1])] ?? m[1];
  return m[2] === 'threshold' ? `${what} 경고 기준` : `${what} 경고 지속 시간`;
}

/**
 * Current value of a setting name from the hub's settings object.
 * @param {any} settings @param {string} name
 * @returns {number|null}
 */
function settingValue(settings, name) {
  if (name === 'retentionDays') return typeof settings.retentionDays === 'number' ? settings.retentionDays : null;
  const m = /^rule\.(.+)\.(threshold|sustainSec)$/.exec(name);
  if (!m || !Array.isArray(settings.warningRules)) return null;
  const rule = settings.warningRules.find((/** @type {any} */ r) => r && r.id === m[1]);
  const v = rule?.[m[2]];
  return typeof v === 'number' ? v : null;
}

/** @param {Ctx} ctx */
async function cmdSettingsGet(ctx) {
  const st = checkState(await call(ctx, 'GET', '/api/state'));
  const rows = settingNames().map((name) => {
    const v = settingValue(st.settings, name);
    const unit = settingUnit(name);
    return [name, v === null ? '알 수 없음' : `${v}${unit ? ` ${unit}` : ''}`, settingLabel(name)];
  });
  for (const line of table(['이름', '값', '뜻'], rows)) ctx.out(`${line}\n`);
  return EXIT.OK;
}

/**
 * @param {Ctx} ctx @param {string} name @param {string} rawValue @param {boolean} yes
 */
async function cmdSettingsSet(ctx, name, rawValue, yes) {
  if (!settingNames().includes(name)) {
    ctx.err(`알 수 없는 설정 이름입니다: ${clean(name)}\n바꿀 수 있는 이름: ${settingNames().join(', ')}\n`);
    return EXIT.USAGE;
  }
  if (!/^-?\d+(\.\d+)?$/.test(rawValue)) {
    ctx.err(`값은 숫자여야 합니다: ${clean(rawValue)}\n`);
    return EXIT.USAGE;
  }
  const value = Number(rawValue);
  /** @param {boolean} confirm */
  const body = (confirm) => {
    /** @type {Record<string, unknown>} */
    let b;
    if (name === 'retentionDays') b = { retentionDays: value };
    else {
      const m = /** @type {RegExpExecArray} */ (/^rule\.(.+)\.(threshold|sustainSec)$/.exec(name));
      b = { warningRules: [{ id: m[1], [m[2]]: value }] };
    }
    if (confirm) b.confirmErase = true;
    return b;
  };
  let after;
  try {
    after = await call(ctx, 'PUT', '/api/settings', body(false));
  } catch (e) {
    if (!(e instanceof HubError) || e.code !== 'confirm_required') throw e;
    const d = /** @type {any} */ (e.detail);
    ctx.err(`${clean(e.message)}\n`);
    ctx.err(`  - ${d && Number.isFinite(d.olderThanDays) ? `${d.olderThanDays}일보다 오래된 기록` : '오래된 기록'}\n`);
    ctx.err(`  - 해당하는 기기: ${d && Number.isFinite(d.deviceCount) ? `${d.deviceCount}개` : '알 수 없음'}\n`);
    ctx.err(`  - 가장 오래된 기록: ${d && Number.isFinite(d.oldestTs) ? `${formatLocalTime(d.oldestTs)} (이 컴퓨터의 시간)` : '없음'}\n`);
    if (!yes) {
      ctx.err('아무것도 바꾸지 않았습니다. 정말 줄이려면 같은 명령 끝에 --yes 를 붙여 다시 실행해 주세요.\n');
      ctx.err(`오류 코드: ${clean(e.code)}\n`);
      return EXIT.HUB_ERROR;
    }
    ctx.out('--yes 가 붙어 있어 위 기록을 지우고 설정을 바꿉니다.\n');
    after = await call(ctx, 'PUT', '/api/settings', body(true));
  }
  const v = settingValue(after && typeof after === 'object' ? after : {}, name);
  const unit = settingUnit(name);
  ctx.out(`설정을 바꿨습니다: ${name} = ${v === null ? value : v}${unit ? ` ${unit}` : ''}\n`);
  return EXIT.OK;
}

// ---------------------------------------------------------------- start / stop / restart / uninstall

/**
 * Run `scripts/<script>` with the given arguments (argument array, no shell), output inherited.
 * @param {Deps} deps @param {Ctx['out']} out @param {Ctx['err']} err
 * @param {'service'|'uninstall'} script @param {string[]} args @param {number|null} port
 * @returns {Promise<number>}
 */
async function runScript(deps, out, err, script, args, port) {
  const path = join(deps.repoRoot, 'scripts', script);
  const notInstalled = (/** @type {string} */ why) => {
    err(`아직 설치되지 않았습니다. ${why}\n`);
    return EXIT.NOT_INSTALLED;
  };
  try {
    if (!statSync(path).isFile()) return notInstalled(`${path} 은(는) 실행할 수 있는 파일이 아닙니다.`);
    accessSync(path, fsConstants.X_OK);
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e ? e.code : '';
    return notInstalled(
      code === 'EACCES'
        ? `${path} 파일이 있지만 실행할 수 있게 되어 있지 않습니다.`
        : `${path} 에서 찾아보았지만 파일이 없습니다.`,
    );
  }
  const env = port === null ? deps.env : { ...deps.env, FLEET_DASH_PORT: String(port) };
  return new Promise((resolve) => {
    let child;
    try {
      child = deps.spawn(path, args, { stdio: 'inherit', env });
    } catch (e) {
      resolve(notInstalled(`${path} 을(를) 실행하지 못했습니다. (${clean(e instanceof Error ? e.message : e)})`));
      return;
    }
    let settled = false;
    child.on('error', (/** @type {Error} */ e) => {
      if (settled) return;
      settled = true;
      resolve(notInstalled(`${path} 을(를) 실행하지 못했습니다. (${clean(e.message)})`));
    });
    child.on('close', (/** @type {number|null} */ code, /** @type {string|null} */ signal) => {
      if (settled) return;
      settled = true;
      if (typeof code === 'number') resolve(code);
      else {
        const num = signal ? /** @type {Record<string, number>} */ (osConstants.signals)[signal] : undefined;
        resolve(num ? 128 + num : EXIT.HUB_ERROR);
      }
    });
  });
}

// ---------------------------------------------------------------- entry

/**
 * Run one `fleet-dash` command line.
 * @param {string[]} argv arguments after the program name
 * @param {Deps} deps
 * @returns {Promise<number>} exit status (see EXIT)
 */
export async function run(argv, deps) {
  const out = (/** @type {string} */ s) => { deps.stdout.write(s); };
  const err = (/** @type {string} */ s) => { deps.stderr.write(s); };
  const parsed = parseArgs(argv);

  if (parsed.kind === 'help') {
    out(`${USAGE.join('\n')}\n`);
    return EXIT.OK;
  }
  if (parsed.kind === 'usage-error') {
    err(`${parsed.message}\n'fleet-dash help' 로 사용법을 볼 수 있습니다.\n`);
    return EXIT.USAGE;
  }

  const resolved = resolvePort(parsed.port, deps.env);
  if ('error' in resolved) {
    err(`${resolved.error}\n`);
    return EXIT.USAGE;
  }
  if (parsed.kind === 'script') {
    return runScript(deps, out, err, parsed.script, parsed.args, parsed.port === null ? null : resolved.port);
  }

  /** @type {Ctx} */
  const ctx = { deps, out, err, port: resolved.port, base: `http://127.0.0.1:${resolved.port}` };
  try {
    switch (parsed.command) {
      case 'status': return await cmdStatus(ctx);
      case 'device-list': return await cmdDeviceList(ctx);
      case 'device-add': return await cmdDeviceAdd(ctx, parsed.args[0]);
      case 'device-remove': return await cmdDeviceRemove(ctx, parsed.args[0]);
      case 'settings-get': return await cmdSettingsGet(ctx);
      case 'settings-set': return await cmdSettingsSet(ctx, parsed.args[0], parsed.args[1], parsed.yes);
      default: return EXIT.USAGE;
    }
  } catch (e) {
    return failure(ctx, e);
  }
}
