// Validation and normalisation of everything that is stored in, or put into, the settings file.
// Validators return the normalised value or throw `Invalid` (a Korean reason). Callers turn that into
// a ConfigError `bad_request` (input from a caller) or a ConfigFileError (a damaged file).
import {
  CHIP_KEYS, DEFAULT_DEVICE_IDS, DEFAULT_RULES, DEVICE_KINDS, DEVICE_PALETTE, DISPLAY_NAME_MAX,
  FORMS, HELPER_STATES, MODES, RANGES, STATUS_REASONS, VIEW_NAME_MAX, DEFAULTS,
  isDeviceSeriesName, isValidDeviceId, normalizeSpec,
} from '../contract.js';
import { ConfigFileError } from './errors.js';

export const FILE_VERSION = 1;
/** Number of columns of the saved-view grid (spec 7.5: 12 columns). */
export const GRID_COLUMNS = 12;

export class Invalid extends Error {}
const fail = (message) => { throw new Invalid(message); };

const isObj = (x) => typeof x === 'object' && x !== null && !Array.isArray(x)
  && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const isFiniteNum = (x) => typeof x === 'number' && Number.isFinite(x);
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Run `fn`, prefixing any failure with where it happened. */
function at(label, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Invalid) throw new Invalid(`${label}: ${err.message}`);
    throw err;
  }
}

function exactKeys(obj, keys, what) {
  for (const k of Object.keys(obj)) if (!keys.includes(k)) fail(`${what}에 알 수 없는 항목이 있습니다: ${k.slice(0, 40)}`);
  for (const k of keys) if (!Object.hasOwn(obj, k)) fail(`${what}에 빠진 항목이 있습니다: ${k}`);
}

// ------------------------------------------------------------------ devices

/** 1 to 40 characters (code points), NFC, trimmed, no control characters. */
export function checkDisplayName(x) {
  if (typeof x !== 'string') fail('표시 이름은 글자로 입력해 주세요.');
  const s = x.normalize('NFC').trim();
  const n = [...s].length;
  if (n < 1 || n > DISPLAY_NAME_MAX) fail(`표시 이름은 1자 이상 ${DISPLAY_NAME_MAX}자 이하로 입력해 주세요.`);
  if (CONTROL_RE.test(s)) fail('표시 이름에 줄바꿈 같은 특수 문자는 쓸 수 없습니다.');
  return s;
}

/** `#rrggbb`, stored lower-case. */
export function checkColor(x) {
  if (typeof x !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(x)) fail('색은 #로 시작하는 6자리 색 코드(예: #2f6fed)여야 합니다.');
  return x.toLowerCase();
}

export function checkOrder(x) {
  if (!Number.isSafeInteger(x) || Math.abs(x) > 1_000_000_000) fail('순서는 정수여야 합니다.');
  return x;
}

function checkKind(x) {
  if (typeof x !== 'string' || !DEVICE_KINDS.includes(x)) fail(`기기 종류는 ${DEVICE_KINDS.join(', ')} 중 하나여야 합니다.`);
  return x;
}

function checkSpec(x) {
  if (x === null) return null;
  if (!isObj(x)) fail('사양 정보가 올바르지 않습니다.');
  return normalizeSpec(x);
}

function checkSeries(x) {
  if (x === null) return null;
  if (!Array.isArray(x) || !x.every(isDeviceSeriesName)) fail('측정 값 이름 목록이 올바르지 않습니다.');
  return [...new Set(x)];
}

function checkHelper(x) {
  if (!isObj(x)) fail('보조 프로그램 상태가 올바르지 않습니다.');
  exactKeys(x, ['state', 'reason', 'leftover'], '보조 프로그램 상태');
  if (typeof x.state !== 'string' || !HELPER_STATES.includes(x.state)) fail(`보조 프로그램 상태는 ${HELPER_STATES.join(', ')} 중 하나여야 합니다.`);
  if (x.reason !== null && typeof x.reason !== 'string') fail('보조 프로그램 실패 이유가 올바르지 않습니다.');
  if (typeof x.leftover !== 'boolean') fail('보조 프로그램 파일 남음 표시는 true 또는 false여야 합니다.');
  // spec 3.1: `reason` only has a value while the helper has failed.
  return { state: x.state, reason: x.state === 'failed' ? x.reason : null, leftover: x.leftover };
}

function checkTimeOrNull(x, what) {
  if (x === null) return null;
  if (!isFiniteNum(x) || x < 0) fail(`${what}은(는) 밀리초 시각(숫자)이거나 비어 있어야 합니다.`);
  return x;
}

function checkStatusReason(x) {
  if (x === null) return null;
  if (typeof x !== 'string' || !STATUS_REASONS.includes(x)) fail(`상태 이유는 ${STATUS_REASONS.join(', ')} 중 하나이거나 비어 있어야 합니다.`);
  return x;
}

/** Runtime fields another module reports and this module persists. */
export const RUNTIME_CHECKS = Object.freeze({
  kind: checkKind,
  spec: checkSpec,
  series: checkSeries,
  helper: checkHelper,
  lastSeenAt: (x) => checkTimeOrNull(x, '마지막 응답 시각'),
  statusReason: checkStatusReason,
});

/** Fields a person may change with a patch. */
export const PATCH_CHECKS = Object.freeze({
  displayName: checkDisplayName,
  color: checkColor,
  order: checkOrder,
});

const DEVICE_KEYS = ['id', 'displayName', 'color', 'order', 'kind', 'spec', 'series', 'helper', 'lastSeenAt', 'statusReason', 'removedAt'];

/**
 * A brand-new stored device record.
 * @param {string} id @param {number} order @param {string} color
 */
export function newDeviceRecord(id, order, color) {
  return {
    id,
    displayName: id,
    color,
    order,
    kind: 'unknown',
    spec: null,
    series: null,
    helper: { state: 'pending', reason: null, leftover: false },
    lastSeenAt: null,
    statusReason: null,
    removedAt: null,
  };
}

function checkDeviceRecord(x) {
  if (!isObj(x)) fail('기기 항목이 올바르지 않습니다.');
  exactKeys(x, DEVICE_KEYS, '기기 항목');
  if (!isValidDeviceId(x.id)) fail('기기 이름 규칙에 맞지 않습니다.');
  const out = { id: x.id };
  out.displayName = at('displayName', () => checkDisplayName(x.displayName));
  out.color = at('color', () => checkColor(x.color));
  out.order = at('order', () => checkOrder(x.order));
  out.kind = at('kind', () => checkKind(x.kind));
  out.spec = at('spec', () => checkSpec(x.spec));
  out.series = at('series', () => checkSeries(x.series));
  out.helper = at('helper', () => checkHelper(x.helper));
  out.lastSeenAt = at('lastSeenAt', () => checkTimeOrNull(x.lastSeenAt, '마지막 응답 시각'));
  out.statusReason = at('statusReason', () => checkStatusReason(x.statusReason));
  out.removedAt = at('removedAt', () => checkTimeOrNull(x.removedAt, '삭제 시각'));
  return out;
}

/** The six default devices, in order, with palette colours. */
export function seedDevices() {
  return DEFAULT_DEVICE_IDS.map((id, i) => newDeviceRecord(id, i, DEVICE_PALETTE[i % DEVICE_PALETTE.length]));
}

// ------------------------------------------------------------------ saved views

const VIEW_INPUT_KEYS = ['name', 'deviceIds', 'chips', 'mode', 'range', 'forms', 'layout'];

export function checkViewName(x) {
  if (typeof x !== 'string') fail('이름을 입력해 주세요.');
  const s = x.normalize('NFC').trim();
  const n = [...s].length;
  if (n < 1 || n > VIEW_NAME_MAX) fail(`내 보기 이름은 1자 이상 ${VIEW_NAME_MAX}자 이하로 입력해 주세요.`);
  if (CONTROL_RE.test(s)) fail('이름에 줄바꿈 같은 특수 문자는 쓸 수 없습니다.');
  return s;
}

function checkTileKey(k) {
  if (typeof k !== 'string' || k === '') fail('칸 이름이 올바르지 않습니다.');
}

function checkCell(c) {
  if (!isObj(c)) fail('칸 위치가 올바르지 않습니다.');
  exactKeys(c, ['x', 'y', 'w', 'h'], '칸 위치');
  for (const k of ['x', 'y', 'w', 'h']) if (!Number.isSafeInteger(c[k])) fail('칸 위치와 크기는 정수여야 합니다.');
  if (c.x < 0 || c.y < 0 || c.w < 1 || c.h < 1) fail('칸 위치와 크기가 범위를 벗어났습니다.');
  if (c.x + c.w > GRID_COLUMNS) fail(`칸이 ${GRID_COLUMNS}칸 격자를 벗어났습니다.`);
  return { x: c.x, y: c.y, w: c.w, h: c.h };
}

/**
 * Validate the user-editable part of a saved view (everything except `id` and `updatedAt`, which are
 * accepted but ignored). Tile-name keys of `forms` and `layout` are only required to be strings.
 * @param {unknown} input
 * @returns {{name:string,deviceIds:'all'|string[],chips:string[],mode:string,range:string,forms:Record<string,string>,layout?:Record<string,{x:number,y:number,w:number,h:number}>}}
 */
export function normalizeViewInput(input) {
  if (!isObj(input)) fail('내 보기 내용이 올바르지 않습니다.');
  for (const k of Object.keys(input)) {
    if (!VIEW_INPUT_KEYS.includes(k) && k !== 'id' && k !== 'updatedAt') fail(`알 수 없는 항목입니다: ${k.slice(0, 40)}`);
  }
  const name = at('이름', () => checkViewName(input.name));
  const deviceIds = at('기기', () => {
    const d = input.deviceIds;
    if (d === 'all') return 'all';
    if (!Array.isArray(d) || !d.every((x) => typeof x === 'string' && x !== '')) fail('기기는 "all" 이거나 기기 이름 목록이어야 합니다.');
    return [...d];
  });
  const chips = at('항목', () => {
    const c = input.chips;
    if (!Array.isArray(c) || !c.every((x) => typeof x === 'string' && CHIP_KEYS.includes(x))) fail(`항목은 ${CHIP_KEYS.join(', ')} 중에서 골라야 합니다.`);
    if (new Set(c).size !== c.length) fail('같은 항목이 두 번 들어 있습니다.');
    return [...c];
  });
  const mode = at('보기 방식', () => {
    if (typeof input.mode !== 'string' || !Object.hasOwn(MODES, input.mode)) fail(`보기 방식은 ${Object.keys(MODES).join(', ')} 중 하나여야 합니다.`);
    return input.mode;
  });
  const range = at('기간', () => {
    if (typeof input.range !== 'string' || !Object.hasOwn(RANGES, input.range)) fail(`기간은 ${Object.keys(RANGES).join(', ')} 중 하나여야 합니다.`);
    return input.range;
  });
  const forms = at('표시 형태', () => {
    if (!isObj(input.forms)) fail('표시 형태 목록이 올바르지 않습니다.');
    return Object.fromEntries(Object.entries(input.forms).map(([k, v]) => {
      checkTileKey(k);
      if (typeof v !== 'string' || !Object.hasOwn(FORMS, v)) fail(`표시 형태는 ${Object.keys(FORMS).join(', ')} 중 하나여야 합니다.`);
      return [k, v];
    }));
  });
  const out = { name, deviceIds, chips, mode, range, forms };
  if (input.layout !== undefined && input.layout !== null) {
    out.layout = at('배치', () => {
      if (!isObj(input.layout)) fail('배치 목록이 올바르지 않습니다.');
      return Object.fromEntries(Object.entries(input.layout).map(([k, v]) => {
        checkTileKey(k);
        return [k, checkCell(v)];
      }));
    });
  }
  return out;
}

/** Stored shape of a view, with the keys in a fixed order. */
export function buildView(id, fields, updatedAt) {
  const v = { id, name: fields.name, deviceIds: fields.deviceIds, chips: fields.chips, mode: fields.mode, range: fields.range, forms: fields.forms };
  if (fields.layout !== undefined) v.layout = fields.layout;
  v.updatedAt = updatedAt;
  return v;
}

function checkViewRecord(x) {
  if (!isObj(x)) fail('내 보기 항목이 올바르지 않습니다.');
  if (typeof x.id !== 'string' || x.id === '') fail('id가 비어 있습니다.');
  if (!isFiniteNum(x.updatedAt) || x.updatedAt < 0) fail('updatedAt이 올바르지 않습니다.');
  return buildView(x.id, normalizeViewInput(x), x.updatedAt);
}

// ------------------------------------------------------------------ settings

export function checkRetentionDays(x) {
  if (!Number.isInteger(x) || x < DEFAULTS.retentionDaysMin || x > DEFAULTS.retentionDaysMax) {
    fail(`보관 기간은 ${DEFAULTS.retentionDaysMin}일 이상 ${DEFAULTS.retentionDaysMax}일 이하의 정수여야 합니다.`);
  }
  return x;
}

export function checkThreshold(x) {
  if (!isFiniteNum(x)) fail('경고 기준값은 숫자여야 합니다.');
  return x;
}

export function checkSustainSec(x) {
  if (!Number.isSafeInteger(x) || x < 0) fail('지속 시간(초)은 0 이상의 정수여야 합니다.');
  return x;
}

export function defaultRules() {
  return DEFAULT_RULES.map((r) => ({ ...r }));
}

/**
 * Apply a list of rule changes to the current rules. Only `threshold` and `sustainSec` may change;
 * `id`, `target` and `op` may be repeated only if they equal the fixed values.
 * @param {Array<{id:string,target:string,op:string,threshold:number,sustainSec:number}>} current
 * @param {unknown} patches
 * @returns {Array<{id:string,target:string,op:string,threshold:number,sustainSec:number}>} new list (input untouched)
 */
export function applyRulePatches(current, patches) {
  if (!Array.isArray(patches)) fail('경고 규칙 목록이 올바르지 않습니다.');
  const next = current.map((r) => ({ ...r }));
  const seen = new Set();
  for (const p of patches) {
    if (!isObj(p)) fail('경고 규칙 항목이 올바르지 않습니다.');
    for (const k of Object.keys(p)) {
      if (!['id', 'target', 'op', 'threshold', 'sustainSec'].includes(k)) fail(`경고 규칙에서 바꿀 수 없는 항목입니다: ${k.slice(0, 40)}`);
    }
    const rule = typeof p.id === 'string' ? next.find((r) => r.id === p.id) : undefined;
    if (!rule) fail('알 수 없는 경고 규칙입니다. 규칙의 종류는 고정되어 있습니다.');
    if (seen.has(rule.id)) fail(`같은 경고 규칙이 두 번 들어 있습니다: ${rule.id}`);
    seen.add(rule.id);
    const fixed = DEFAULT_RULES.find((r) => r.id === rule.id);
    if (Object.hasOwn(p, 'target') && p.target !== fixed.target) fail('경고 규칙의 대상은 바꿀 수 없습니다. 기준값과 지속 시간만 바꿀 수 있습니다.');
    if (Object.hasOwn(p, 'op') && p.op !== fixed.op) fail('경고 규칙의 비교 방식은 바꿀 수 없습니다. 기준값과 지속 시간만 바꿀 수 있습니다.');
    if (Object.hasOwn(p, 'threshold')) rule.threshold = at(`${rule.id} 기준값`, () => checkThreshold(p.threshold));
    if (Object.hasOwn(p, 'sustainSec')) rule.sustainSec = at(`${rule.id} 지속 시간`, () => checkSustainSec(p.sustainSec));
  }
  return next;
}

function checkRulesRecord(x) {
  if (!Array.isArray(x) || x.length !== DEFAULT_RULES.length) fail('경고 규칙은 정해진 다섯 개여야 합니다.');
  const out = [];
  for (const fixed of DEFAULT_RULES) {
    const r = x.find((y) => isObj(y) && y.id === fixed.id);
    if (!r) fail(`경고 규칙이 빠져 있습니다: ${fixed.id}`);
    at(fixed.id, () => {
      exactKeys(r, ['id', 'target', 'op', 'threshold', 'sustainSec'], '경고 규칙');
      if (r.target !== fixed.target || r.op !== fixed.op) fail('대상 또는 비교 방식이 고정값과 다릅니다.');
    });
    out.push({
      id: fixed.id,
      target: fixed.target,
      op: fixed.op,
      threshold: at(`${fixed.id} 기준값`, () => checkThreshold(r.threshold)),
      sustainSec: at(`${fixed.id} 지속 시간`, () => checkSustainSec(r.sustainSec)),
    });
  }
  return out;
}

// ------------------------------------------------------------------ whole file

/** @param {string} selfDeviceId */
export function defaultData(selfDeviceId) {
  return {
    version: FILE_VERSION,
    selfDeviceId,
    retentionDays: DEFAULTS.retentionDays,
    warningRules: defaultRules(),
    devices: seedDevices(),
    views: [],
  };
}

/**
 * Parse and validate the text of a settings file.
 * @param {string} text
 * @param {string} path used in the error message
 * @returns {ReturnType<typeof defaultData>}
 * @throws {ConfigFileError} kind `corrupt` (not JSON) or `invalid` (JSON, but not a valid configuration)
 */
export function parseSettingsFile(text, path) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigFileError(
      'corrupt',
      `설정 파일이 깨져 있어 시작하지 않았습니다: ${path} (JSON으로 읽을 수 없습니다). 파일은 그대로 두었습니다. 직접 고치거나 다른 곳으로 옮긴 뒤 다시 시작해 주세요.`,
      { cause: err, path },
    );
  }
  try {
    if (!isObj(raw)) fail('최상위가 객체가 아닙니다.');
    exactKeys(raw, ['version', 'selfDeviceId', 'retentionDays', 'warningRules', 'devices', 'views'], '설정 파일');
    if (raw.version !== FILE_VERSION) fail(`지원하지 않는 설정 파일 버전입니다(${String(raw.version).slice(0, 20)}).`);
    if (!isValidDeviceId(raw.selfDeviceId)) fail('selfDeviceId가 기기 이름 규칙에 맞지 않습니다.');
    const retentionDays = at('retentionDays', () => checkRetentionDays(raw.retentionDays));
    const warningRules = at('warningRules', () => checkRulesRecord(raw.warningRules));
    if (!Array.isArray(raw.devices)) fail('devices가 목록이 아닙니다.');
    const devices = raw.devices.map((d, i) => at(`devices[${i}]`, () => checkDeviceRecord(d)));
    if (new Set(devices.map((d) => d.id)).size !== devices.length) fail('devices에 같은 id가 두 번 있습니다.');
    if (!Array.isArray(raw.views)) fail('views가 목록이 아닙니다.');
    const views = raw.views.map((v, i) => at(`views[${i}]`, () => checkViewRecord(v)));
    if (new Set(views.map((v) => v.id)).size !== views.length) fail('views에 같은 id가 두 번 있습니다.');
    if (new Set(views.map((v) => v.name)).size !== views.length) fail('views에 같은 이름이 두 번 있습니다.');
    return { version: FILE_VERSION, selfDeviceId: raw.selfDeviceId, retentionDays, warningRules, devices, views };
  } catch (err) {
    if (!(err instanceof Invalid)) throw err;
    throw new ConfigFileError(
      'invalid',
      `설정 파일의 내용이 올바르지 않아 시작하지 않았습니다: ${path} (${err.message}). 파일은 그대로 두었습니다. 직접 고치거나 다른 곳으로 옮긴 뒤 다시 시작해 주세요.`,
      { cause: err, path },
    );
  }
}
