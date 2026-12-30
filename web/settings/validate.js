// Checks of what the owner types, before anything is sent (the hub checks again). Pure: no DOM.
// Every function returns `{ok:true, value}` or `{ok:false, message}`; the message is plain Korean that says
// what is wrong and what to do.

import { DISPLAY_NAME_MAX, DISPLAY_NAME_MIN, RETENTION_MAX, RETENTION_MIN, SUSTAIN_MAX_SEC, SSD_STEPS, ruleInfo } from './constants.js';

/** @typedef {{ok:true, value:any}|{ok:false, message:string}} Checked */

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * 1 to 40 characters after trimming; no line breaks or other control characters (spec 3.1).
 * @param {unknown} raw @returns {Checked}
 */
export function validateDisplayName(raw) {
  if (typeof raw !== 'string') return { ok: false, message: '표시 이름을 글자로 입력해 주세요.' };
  const text = raw.normalize('NFC').trim();
  const length = [...text].length;
  if (length < DISPLAY_NAME_MIN) return { ok: false, message: `표시 이름을 ${DISPLAY_NAME_MIN}자 이상 입력해 주세요.` };
  if (length > DISPLAY_NAME_MAX) return { ok: false, message: `표시 이름은 ${DISPLAY_NAME_MAX}자까지 쓸 수 있습니다. 지금은 ${length}자입니다.` };
  if (CONTROL_RE.test(text)) return { ok: false, message: '표시 이름에 줄바꿈 같은 특수 문자는 쓸 수 없습니다.' };
  return { ok: true, value: text };
}

/** Number of characters as the hub counts them. @param {string} raw */
export function nameLength(raw) {
  return [...String(raw).normalize('NFC').trim()].length;
}

/**
 * A plain decimal number typed into a box. Exponent forms (`1e3`), hex and empty text are refused.
 * @param {unknown} raw @returns {number|null}
 */
export function parsePlainNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * The threshold of one warning rule, inside the limits of that rule.
 * @param {string} ruleId @param {unknown} raw @returns {Checked}
 */
export function validateThreshold(ruleId, raw) {
  const info = ruleInfo(ruleId);
  if (!info) return { ok: false, message: '알 수 없는 경고 규칙입니다.' };
  const n = parsePlainNumber(raw);
  if (n === null) return { ok: false, message: '기준값을 숫자로 입력해 주세요.' };
  if (info.integer && !Number.isInteger(n)) return { ok: false, message: '기준값은 정수로 입력해 주세요.' };
  if (n < info.min || n > info.max) {
    const range = info.id === 'ssd-health'
      ? `${info.min}(${SSD_STEPS[0]}), 1(${SSD_STEPS[1]}), ${info.max}(${SSD_STEPS[2]}) 중 하나`
      : `${info.min}${info.unit}부터 ${info.max}${info.unit}까지`;
    return { ok: false, message: `기준값은 ${range} 입력할 수 있습니다.` };
  }
  return { ok: true, value: n };
}

/**
 * The sustain time of a rule in whole seconds; 0 means "as soon as the condition holds".
 * @param {unknown} raw @returns {Checked}
 */
export function validateSustain(raw) {
  const n = parsePlainNumber(raw);
  if (n === null) return { ok: false, message: '지속 시간을 초 단위 숫자로 입력해 주세요. 바로 알리려면 0을 입력합니다.' };
  if (!Number.isInteger(n)) return { ok: false, message: '지속 시간은 정수(초)로 입력해 주세요.' };
  if (n < 0 || n > SUSTAIN_MAX_SEC) return { ok: false, message: `지속 시간은 0초부터 ${SUSTAIN_MAX_SEC.toLocaleString('en-US')}초(하루)까지 입력할 수 있습니다.` };
  return { ok: true, value: n };
}

/**
 * Retention in days, a whole number from 1 to 365 (spec 6.1).
 * @param {unknown} raw @returns {Checked}
 */
export function validateRetention(raw) {
  const n = parsePlainNumber(raw);
  if (n === null || !Number.isInteger(n)) return { ok: false, message: `보관 기간은 ${RETENTION_MIN}일부터 ${RETENTION_MAX}일 사이의 정수로 입력해 주세요.` };
  if (n < RETENTION_MIN || n > RETENTION_MAX) return { ok: false, message: `보관 기간은 ${RETENTION_MIN}일부터 ${RETENTION_MAX}일까지입니다.` };
  return { ok: true, value: n };
}
