// Shared contract for fleet-dash.
//
// Every constant and helper here is a direct transcription of .dryforge/spec.md
// (sections 3, 4.3, 4.5, 5, 7, 8, 10.1). Modules READ this file; they do not redefine
// these values locally. If something here looks wrong, compare it with the spec first:
// the spec wins, and this file is corrected to match it.
//
// All timestamps everywhere are milliseconds since 1970-01-01 UTC (a number).

/** Protocol version a device announces in its `hello` line. */
export const PROTO = 1;

// ---------------------------------------------------------------- devices (spec 3)

/** Device id = the SSH connection name on the hub. */
export const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** @param {unknown} id */
export function isValidDeviceId(id) {
  return typeof id === 'string' && DEVICE_ID_RE.test(id);
}

export const DEVICE_KINDS = Object.freeze(['mac', 'windows', 'unsupported', 'unknown']);

/** The exact five device states (spec 3.2), with the Korean label shown on screen. */
export const DEVICE_STATUS = Object.freeze({
  connecting: '연결 중',
  online: '연결됨',
  unreachable: '응답 없음',
  auth_failed: '접속 거부',
  unsupported: '지원하지 않는 종류',
});

/** `statusReason` values; only used with `auth_failed`, otherwise null. */
export const STATUS_REASONS = Object.freeze(['key_rejected', 'host_key_unknown', 'host_key_changed']);

export const HELPER_STATES = Object.freeze(['not_needed', 'pending', 'installed', 'failed']);

/** Seeded in this order when the device list is empty on first run. */
export const DEFAULT_DEVICE_IDS = Object.freeze(['m01', 'm02', 'm03', 'win1', 'win2', 'win3']);

export const DEFAULT_SELF_DEVICE_ID = 'm02';

export const DISPLAY_NAME_MAX = 40;

/** Device colours handed out in order to devices that have none (light/dark safe). */
export const DEVICE_PALETTE = Object.freeze([
  '#2f6fed', '#e0683c', '#1f9d73', '#a855c8', '#d19a10', '#d6457a',
  '#0f9bb5', '#7a8a1e', '#6366d8', '#b5552f', '#3b9a3b', '#8c6bb1',
]);

/** Spec card keys (spec 6.3). Unknown values are null. */
export const SPEC_KEYS = Object.freeze([
  'model', 'chip', 'cores', 'ramTotal', 'gpus', 'osName', 'osVersion', 'hostname',
]);

/** Where the macOS helper lives on a device (spec 4.3). Relative to the device user's home. */
export const HELPER_DIR = '.fleet-dash';
export const HELPER_BIN = '.fleet-dash/fleet-helper';
export const HELPER_VERSION_FILE = '.fleet-dash/VERSION';

// ---------------------------------------------------------------- tunable defaults

export const DEFAULTS = Object.freeze({
  port: 4780,
  retentionDays: 30,
  retentionDaysMin: 1,
  retentionDaysMax: 365,
  fastIntervalMs: 2_000, // cpu, gpu, vram, ram, net rates, disk rates, fan, temp, power
  procsIntervalMs: 10_000, // top process list
  slowIntervalMs: 60_000, // disk usage, battery, uptime
  rareIntervalMs: 3_600_000, // ssd health, spec (also sent on connect)
  procsTop: 5,
  procsHistoryIntervalMs: 60_000, // one stored process snapshot per minute
  procsLookupWindowMs: 120_000, // /api/procs returns null when nothing within 2 min
  silenceMs: 10_000, // no line for this long => the session is dead
  retryMinMs: 5_000,
  retryMaxMs: 60_000,
  liveWindowMs: 600_000, // last 10 minutes kept at full 2 s resolution in memory
  midBucketMs: 10_000, // kept for midRetentionMs
  midRetentionMs: 48 * 3_600_000,
  longBucketMs: 60_000, // kept until retention ends
  historyPointsMin: 300,
  historyPointsMax: 1_000,
  dbSizeTargetBytes: 2 * 1024 ** 3,
});

// ---------------------------------------------------------------- value names (spec 5)

export const FAMILIES = Object.freeze([
  'cpu', 'gpu', 'vram', 'ram', 'disk', 'ssd', 'net', 'fan', 'temp', 'power', 'battery', 'uptime',
]);

/** Fields allowed per family, with their unit. */
export const FIELDS = Object.freeze({
  cpu: { usage: '%', load1: '' },
  gpu: { usage: '%', temp: '°C', power: 'W', fan: '%' },
  vram: { used: 'B', total: 'B', usedPct: '%' },
  ram: { used: 'B', total: 'B', swapUsed: 'B', pressure: '%', usedPct: '%' },
  disk: { used: 'B', total: 'B', usedPct: '%', readRate: 'B/s', writeRate: 'B/s' },
  ssd: { health: '', wear: '%' },
  net: { rxRate: 'B/s', txRate: 'B/s' },
  fan: { rpm: 'rpm' },
  temp: { celsius: '°C' },
  power: { watts: 'W' },
  battery: { percent: '%', charging: '', health: '%' },
  uptime: { seconds: 's' },
});

/** Values the hub computes itself; a device never sends these. */
export const DERIVED_FIELDS = Object.freeze(['usedPct']);

/**
 * Make a target string safe for use inside a value name (spec 11): `/` and control
 * characters become `_`.
 * @param {string} raw
 */
export function sanitizeTarget(raw) {
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(/[\/\u0000-\u001f\u007f]/g, '_').trim();
  return s === '' ? '_' : s;
}

/**
 * @param {string} family @param {string} target @param {string} field
 * @returns {string} `family/target/field`
 */
export function seriesName(family, target, field) {
  return `${family}/${sanitizeTarget(target)}/${field}`;
}

/**
 * Split and validate a value name.
 * @param {unknown} name
 * @returns {{family:string,target:string,field:string}|null} null when not a valid name
 */
export function parseSeriesName(name) {
  if (typeof name !== 'string') return null;
  const first = name.indexOf('/');
  const last = name.lastIndexOf('/');
  if (first <= 0 || last <= first + 1 || last === name.length - 1) return null;
  const family = name.slice(0, first);
  const target = name.slice(first + 1, last);
  const field = name.slice(last + 1);
  if (!Object.hasOwn(FIELDS, family)) return null;
  if (!Object.hasOwn(FIELDS[family], field)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\/\u0000-\u001f\u007f]/.test(target)) return null;
  return { family, target, field };
}

/**
 * Is this value part of the fast group (measured every `DEFAULTS.fastIntervalMs`, spec 4.2)? A name of
 * the fast group that is neither in `v` nor in `f` of an `s` line was "not read this time" (spec 5.3).
 * The slow groups (disk usage, battery, uptime, SSD life, and the RAM total that Windows sends once a
 * minute) are simply not due in most rounds and are never inferred to have failed. This is the one
 * place of the rule; `web/app/contract.js` restates it and a test keeps the two equal.
 * @param {string} name
 */
export function isFastName(name) {
  const p = parseSeriesName(name);
  if (!p) return false;
  if (['cpu', 'gpu', 'vram', 'net', 'fan', 'temp', 'power'].includes(p.family)) return true;
  if (p.family === 'ram') return name !== 'ram/main/total';
  if (p.family === 'disk') return p.target === 'all';
  return false;
}

/**
 * How often a value is measured, in ms (spec 4.2): fast group 2 s, SSD life once an hour, every other
 * slow value (disk usage, battery, uptime, RAM total) once a minute. The screen widens its gap
 * threshold to this so a value that arrives once a minute is not drawn as a row of lone points.
 * @param {string} name
 * @returns {number}
 */
export function measureIntervalMs(name) {
  if (isFastName(name)) return DEFAULTS.fastIntervalMs;
  return parseSeriesName(name)?.family === 'ssd' ? DEFAULTS.rareIntervalMs : DEFAULTS.slowIntervalMs;
}

/** @param {unknown} name */
export function isValidSeriesName(name) {
  return parseSeriesName(name) !== null;
}

/** A name a DEVICE may send: valid and not a hub-computed field. */
export function isDeviceSeriesName(name) {
  const p = parseSeriesName(name);
  return p !== null && !DERIVED_FIELDS.includes(p.field);
}

/** @param {string} name */
export function unitOf(name) {
  const p = parseSeriesName(name);
  return p ? FIELDS[p.family][p.field] : '';
}

/**
 * Names of the computed values that exist for a device with this `series` list (spec 5.2).
 *   ram/main/usedPct      needs ram/main/used + ram/main/total
 *   disk/<vol>/usedPct    needs disk/<vol>/used + disk/<vol>/total   (not the `all` target)
 *   vram/<n>/usedPct      needs vram/<n>/used + (vram/<n>/total OR ram/main/total on macOS)
 * @param {readonly string[]} series
 * @returns {string[]}
 */
export function derivedSeriesNames(series) {
  const have = new Set(series);
  const out = [];
  if (have.has('ram/main/used') && have.has('ram/main/total')) out.push('ram/main/usedPct');
  for (const name of series) {
    const p = parseSeriesName(name);
    if (!p || p.field !== 'used') continue;
    if (p.family === 'disk' && p.target !== 'all' && have.has(`disk/${p.target}/total`)) {
      out.push(`disk/${p.target}/usedPct`);
    }
    if (p.family === 'vram' && (have.has(`vram/${p.target}/total`) || have.has('ram/main/total'))) {
      out.push(`vram/${p.target}/usedPct`);
    }
  }
  return out;
}

/**
 * Compute the derived values for one sample.
 *
 * A derived value follows its ingredients: when an ingredient is missing from `values`
 * (read failure this round) the derived value is reported as failed too. `known` lets the
 * caller supply slow-changing ingredients (totals arrive once a minute, `used` every 2 s).
 *
 * @param {Record<string, number>} values  values read this round
 * @param {readonly string[]} series       the device's stored series list (device-sent names)
 * @param {Record<string, number>} [known] last known value of every device-sent name
 * @returns {{values: Record<string, number>, failed: string[]}} derived names only
 */
export function computeDerived(values, series, known = {}) {
  const pick = (n) => (Object.hasOwn(values, n) ? values[n] : Object.hasOwn(known, n) ? known[n] : undefined);
  const has = new Set(series);
  const out = {};
  const failed = [];
  for (const d of derivedSeriesNames(series)) {
    const p = /** @type {{family:string,target:string,field:string}} */ (parseSeriesName(d));
    const usedName = `${p.family}/${p.target}/used`;
    let totalName = `${p.family}/${p.target}/total`;
    if (p.family === 'vram' && !has.has(totalName)) totalName = 'ram/main/total';
    // Only emit when `used` was part of this round or is known; otherwise stay silent.
    const used = pick(usedName);
    const total = pick(totalName);
    if (!Object.hasOwn(values, usedName) && !Object.hasOwn(values, totalName)) continue;
    if (typeof used !== 'number' || typeof total !== 'number' || !(total > 0)) {
      failed.push(d);
      continue;
    }
    out[d] = Math.round((used / total) * 10000) / 100;
  }
  return { values: out, failed };
}

// ---------------------------------------------------------------- device -> hub lines (spec 4.5)

/**
 * @typedef {{name:string,pid:number,cpu:number|null,ram:number|null,gpu:number|null}} ProcRow
 * @typedef {{t:'hello',proto:number,kind:'mac'|'windows'|'unsupported',spec:Record<string,unknown>,series:string[]}} HelloLine
 * @typedef {{t:'s',v:Record<string,number>,f:string[]}} SampleLine
 * @typedef {{t:'p',cpu:ProcRow[],ram:ProcRow[],gpu:ProcRow[]|null}} ProcsLine
 * @typedef {{t:'spec',spec:Record<string,unknown>}} SpecLine
 * @typedef {HelloLine|SampleLine|ProcsLine|SpecLine} DeviceLine
 */

const isObj = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const numOrNull = (x) => x === null || isNum(x);

/** Keep only the spec card keys; anything missing or of the wrong shape becomes null. */
export function normalizeSpec(raw) {
  const src = isObj(raw) ? raw : {};
  const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
  const gpus = Array.isArray(src.gpus)
    ? src.gpus
        .filter(isObj)
        .map((g) => ({ name: str(g.name), memory: isNum(g.memory) ? g.memory : null }))
    : null;
  return {
    model: str(src.model),
    chip: str(src.chip),
    cores: isNum(src.cores) ? src.cores : null,
    ramTotal: isNum(src.ramTotal) ? src.ramTotal : null,
    gpus,
    osName: str(src.osName),
    osVersion: str(src.osVersion),
    hostname: str(src.hostname),
  };
}

function normalizeProcRows(rows, top = DEFAULTS.procsTop) {
  if (!Array.isArray(rows)) return null;
  const out = [];
  for (const r of rows) {
    if (!isObj(r) || typeof r.name !== 'string' || !Number.isInteger(r.pid)) return null;
    if (!numOrNull(r.cpu ?? null) || !numOrNull(r.ram ?? null) || !numOrNull(r.gpu ?? null)) return null;
    out.push({ name: r.name, pid: r.pid, cpu: r.cpu ?? null, ram: r.ram ?? null, gpu: r.gpu ?? null });
  }
  return out.slice(0, top);
}

/**
 * Parse and validate one line a device sent. Anything that does not fit the format is
 * rejected as a whole (the caller counts it and keeps the session open).
 * @param {string} line
 * @returns {{ok:true,msg:DeviceLine}|{ok:false,error:string}}
 */
export function parseDeviceLine(line) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return { ok: false, error: 'not_json' };
  }
  if (!isObj(o)) return { ok: false, error: 'not_object' };
  switch (o.t) {
    case 'hello': {
      if (o.proto !== PROTO) return { ok: false, error: 'bad_proto' };
      if (!['mac', 'windows', 'unsupported'].includes(o.kind)) return { ok: false, error: 'bad_kind' };
      if (!Array.isArray(o.series) || !o.series.every(isDeviceSeriesName)) return { ok: false, error: 'bad_series' };
      return {
        ok: true,
        msg: { t: 'hello', proto: PROTO, kind: o.kind, spec: normalizeSpec(o.spec), series: [...new Set(o.series)] },
      };
    }
    case 's': {
      if (!isObj(o.v)) return { ok: false, error: 'bad_values' };
      for (const [k, v] of Object.entries(o.v)) {
        if (!isDeviceSeriesName(k) || !isNum(v)) return { ok: false, error: 'bad_values' };
      }
      const f = o.f === undefined ? [] : o.f;
      if (!Array.isArray(f) || !f.every(isDeviceSeriesName)) return { ok: false, error: 'bad_failed' };
      return { ok: true, msg: { t: 's', v: { ...o.v }, f: [...new Set(f)] } };
    }
    case 'p': {
      const cpu = normalizeProcRows(o.cpu);
      const ram = normalizeProcRows(o.ram);
      const gpu = o.gpu === null || o.gpu === undefined ? null : normalizeProcRows(o.gpu);
      if (cpu === null || ram === null) return { ok: false, error: 'bad_procs' };
      if (o.gpu !== null && o.gpu !== undefined && gpu === null) return { ok: false, error: 'bad_procs' };
      return { ok: true, msg: { t: 'p', cpu, ram, gpu } };
    }
    case 'spec':
      return { ok: true, msg: { t: 'spec', spec: normalizeSpec(o.spec) } };
    default:
      return { ok: false, error: 'bad_type' };
  }
}

/**
 * Parse one line the macOS helper prints (spec 4.3). Only the mac collector reads these.
 *   {"t":"h-hello","series":[...]}            first line: what the helper can read
 *   {"t":"h","v":{name:number},"f":[names]}   every interval
 * Allowed names: families fan, temp, power, ssd, plus `cpu/core<n>/usage`.
 * @param {string} line
 * @returns {{ok:true,msg:{t:'h-hello',series:string[]}|{t:'h',v:Record<string,number>,f:string[]}}|{ok:false,error:string}}
 */
export function parseHelperLine(line) {
  const okName = (n) => {
    const p = parseSeriesName(n);
    if (p === null) return false;
    if (['fan', 'temp', 'power', 'ssd'].includes(p.family)) return true;
    // Per-core CPU load is not readable from built-in macOS commands, so the helper may add it.
    return p.family === 'cpu' && /^core\d+$/.test(p.target) && p.field === 'usage';
  };
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return { ok: false, error: 'not_json' };
  }
  if (!isObj(o)) return { ok: false, error: 'not_object' };
  if (o.t === 'h-hello') {
    if (!Array.isArray(o.series) || !o.series.every(okName)) return { ok: false, error: 'bad_series' };
    return { ok: true, msg: { t: 'h-hello', series: [...new Set(o.series)] } };
  }
  if (o.t === 'h') {
    if (!isObj(o.v)) return { ok: false, error: 'bad_values' };
    for (const [k, v] of Object.entries(o.v)) if (!okName(k) || !isNum(v)) return { ok: false, error: 'bad_values' };
    const f = o.f === undefined ? [] : o.f;
    if (!Array.isArray(f) || !f.every(okName)) return { ok: false, error: 'bad_failed' };
    return { ok: true, msg: { t: 'h', v: { ...o.v }, f: [...new Set(f)] } };
  }
  return { ok: false, error: 'bad_type' };
}

// ---------------------------------------------------------------- screen vocabulary (spec 7)

/** The exact eleven metric chips, in display order: english key -> Korean label + families. */
export const CHIPS = Object.freeze({
  cpu: { label: 'CPU', families: ['cpu'] },
  gpu: { label: 'GPU', families: ['gpu'] },
  vram: { label: '그래픽 메모리', families: ['vram'] },
  ram: { label: 'RAM', families: ['ram'] },
  disk: { label: '저장장치', families: ['disk', 'ssd'] },
  net: { label: '네트워크', families: ['net'] },
  fan: { label: '팬', families: ['fan'] },
  temp: { label: '온도', families: ['temp'] },
  power: { label: '전력', families: ['power'] },
  battery: { label: '배터리', families: ['battery'] },
  procs: { label: '프로그램', families: [] },
});
export const CHIP_KEYS = Object.freeze(Object.keys(CHIPS));

/** The exact three view modes. */
export const MODES = Object.freeze({ 'by-device': '기기별', 'by-metric': '항목별', compare: '비교' });

/** The exact five time ranges; `ms` is the window length. */
export const RANGES = Object.freeze({
  live: { label: '실시간', ms: 600_000 },
  '1h': { label: '1시간', ms: 3_600_000 },
  '24h': { label: '24시간', ms: 86_400_000 },
  '7d': { label: '7일', ms: 7 * 86_400_000 },
  '30d': { label: '30일', ms: 30 * 86_400_000 },
});

/** The exact four display forms of a tile. `cores` is CPU only. */
export const FORMS = Object.freeze({ line: '선 그래프', meter: '미터', number: '숫자', cores: '코어별' });

/** First screen ever shown in a browser (spec 7.5). */
export const FIRST_SCREEN = Object.freeze({
  deviceIds: 'all',
  chips: ['cpu', 'gpu', 'ram'],
  mode: 'by-device',
  range: 'live',
});

export const VIEW_NAME_MAX = 40;

/**
 * Tile name used as the key of a saved view's `forms` and `layout` (spec 7.5).
 *   by-device / by-metric:  `<deviceId>:<chip>`
 *   compare:                `*:<chip>`  (network: `*:net:rx` and `*:net:tx`)
 * @param {'by-device'|'by-metric'|'compare'} mode
 * @param {string|null} deviceId ignored in compare mode
 * @param {string} chip one of CHIP_KEYS
 * @param {string} [sub] only for compare + net: 'rx' | 'tx'
 */
export function tileKey(mode, deviceId, chip, sub) {
  if (mode === 'compare') return sub ? `*:${chip}:${sub}` : `*:${chip}`;
  return `${deviceId}:${chip}`;
}

/** Messages shown instead of a value (spec 5.3). */
export const VALUE_LABELS = Object.freeze({
  unsupported: '측정 불가', // not in the device's stored series
  failed: '읽기 실패', // in series, but this read failed
  neverConnected: '아직 연결된 적 없음', // device-level: series is null
});

// ---------------------------------------------------------------- warnings (spec 8)

export const WARNING_STATES = Object.freeze(['active', 'cleared', 'unknown']);
export const RULE_OPS = Object.freeze(['>=', '!=']);

/** The five fixed rules. Only `threshold` and `sustainSec` are editable. */
export const DEFAULT_RULES = Object.freeze([
  Object.freeze({ id: 'gpu-temp', target: 'gpu/*/temp', op: '>=', threshold: 85, sustainSec: 30 }),
  Object.freeze({ id: 'sensor-temp', target: 'temp/*/celsius', op: '>=', threshold: 95, sustainSec: 30 }),
  Object.freeze({ id: 'disk-full', target: 'disk/*/usedPct', op: '>=', threshold: 90, sustainSec: 0 }),
  Object.freeze({ id: 'ram-full', target: 'ram/main/usedPct', op: '>=', threshold: 92, sustainSec: 60 }),
  Object.freeze({ id: 'ssd-health', target: 'ssd/*/health', op: '!=', threshold: 0, sustainSec: 0 }),
]);

/**
 * Does a rule target (wildcard allowed only in the middle part) cover this value name?
 * @param {string} target a value name whose middle part may be the wildcard, e.g. gpu/STAR/temp with STAR = '*'
 * @param {string} name
 */
export function ruleMatches(target, name) {
  const p = parseSeriesName(name);
  if (!p) return false;
  const first = target.indexOf('/');
  const last = target.lastIndexOf('/');
  if (first <= 0 || last <= first) return false;
  const tFamily = target.slice(0, first);
  const tTarget = target.slice(first + 1, last);
  const tField = target.slice(last + 1);
  return tFamily === p.family && tField === p.field && (tTarget === '*' || tTarget === p.target);
}

// ---------------------------------------------------------------- HTTP (spec 10.1)

/** The only error codes a response may carry, with the HTTP status used for each. */
export const ERROR_CODES = Object.freeze({
  invalid_name: 400,
  unknown_host_name: 400,
  duplicate: 409,
  duplicate_name: 409,
  cannot_remove_self: 409,
  not_found: 404,
  hub_only: 403,
  confirm_required: 409,
  bad_request: 400,
});

/** The exact six server-sent event names. */
export const SSE_EVENTS = Object.freeze(['sample', 'status', 'procs', 'warning', 'devices', 'views']);

/** Setting names accepted by `fleet-dash settings get|set` (spec 10.2). */
export function settingNames() {
  return ['retentionDays', ...DEFAULT_RULES.flatMap((r) => [`rule.${r.id}.threshold`, `rule.${r.id}.sustainSec`])];
}

/**
 * @param {keyof typeof ERROR_CODES} code @param {string} message @param {unknown} [detail]
 * @returns {{error:{code:string,message:string,detail:unknown}}}
 */
export function errorBody(code, message, detail = null) {
  return { error: { code, message, detail } };
}
