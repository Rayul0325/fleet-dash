// SSD state and life rows under the storage tile (spec 7.3, 5.2). Pure: no DOM.
//
// `ssd/<id>/health` is 0 (정상) / 1 (주의) / 2 (고장); `ssd/<id>/wear` is the life already used, in percent.
// The three value states of the screen are kept apart with the skeleton's own classification
// (`classifyValue`): a measured number, "측정 불가" (the device does not list the name) and
// "읽기 실패" (listed, but this read failed: the last value is shown dimmed with the mark).

import { classifyValue } from '../app/classify.js';
import { parseSeriesName, VALUE_LABELS } from '../app/contract.js';
import { formatPercent } from '../app/format.js';
import { legendFlag } from '../app/legend.js';

export const HEALTH_WORDS = Object.freeze({ 0: '정상', 1: '주의', 2: '고장' });

/**
 * @typedef {{icon:'warn'|'dash'|'dots'|null, text:string, title:string|null}} Flag
 * @typedef {{state:'ok'|'unsupported'|'failed'|'never'|'pending', text:string, tone:'ok'|'caution'|'fault'|'plain', dim:boolean, flag:Flag|null}} Cell
 * @typedef {{id:string, name:string, health:Cell, wear:Cell}} SsdRow
 */

/**
 * The ids of the SSDs a device lists (`ssd/<id>/health` or `ssd/<id>/wear`), in the order of its series.
 * @param {readonly string[]|null} series @returns {string[]}
 */
export function ssdIds(series) {
  const ids = [];
  for (const name of series ?? []) {
    const p = parseSeriesName(name);
    if (p && p.family === 'ssd' && (p.field === 'health' || p.field === 'wear') && !ids.includes(p.target)) ids.push(p.target);
  }
  return ids;
}

/**
 * @param {import('../app/classify.js').ValueInfo} info
 * @param {(v:number) => {text:string, tone:Cell['tone']}} format @param {number} now
 * @returns {Cell}
 */
function cell(info, format, now) {
  const f = legendFlag(info, now);
  /** @type {Flag|null} */
  const flag = f.flagText ? { icon: f.icon, text: f.flagText, title: f.flagTitle } : null;
  const state = /** @type {Cell['state']} */ (info.state);
  if ((info.state === 'ok' || info.state === 'failed') && info.value !== null) {
    const shown = format(info.value);
    // a failed read keeps the last value, dimmed, with the read-failed mark next to it
    return { state, text: shown.text, tone: info.state === 'failed' ? 'plain' : shown.tone, dim: info.state === 'failed', flag };
  }
  return { state, text: '', tone: 'plain', dim: false, flag };
}

/** @param {number} v @returns {{text:string, tone:Cell['tone']}} */
function healthFormat(v) {
  if (Object.hasOwn(HEALTH_WORDS, v)) {
    return { text: HEALTH_WORDS[/** @type {0|1|2} */ (v)], tone: v === 0 ? 'ok' : v === 1 ? 'caution' : 'fault' };
  }
  return { text: '알 수 없음', tone: 'plain' };
}

/** @param {number} v @returns {{text:string, tone:Cell['tone']}} */
function wearFormat(v) {
  return { text: `${formatPercent(v)} 사용`, tone: 'plain' };
}

/**
 * The rows for one device. A device that lists no SSD value at all gets one row whose two cells are
 * "측정 불가" (or "아직 연결된 적 없음" when it never connected).
 * @param {import('../app/classify.js').Device} device
 * @param {import('../app/latest.js').LatestEntry|undefined} entry
 * @param {number} now
 * @returns {{rows:SsdRow[], unavailable:Cell|null}} `unavailable` is set instead of rows
 */
export function storageHealthRows(device, entry, now) {
  const ids = ssdIds(device.series);
  if (ids.length === 0) {
    const never = device.series == null;
    const info = { state: never ? /** @type {const} */ ('never') : /** @type {const} */ ('unsupported'), value: null, lastGoodAt: null };
    return { rows: [], unavailable: cell(info, healthFormat, now) };
  }
  return {
    rows: ids.map((id) => ({
      id,
      name: id,
      health: cell(classifyValue(device, entry, `ssd/${id}/health`), healthFormat, now),
      wear: cell(classifyValue(device, entry, `ssd/${id}/wear`), wearFormat, now),
    })),
    unavailable: null,
  };
}

/** Words of a state that has no number to show. @param {Cell} c @returns {string} */
export function cellFallbackText(c) {
  if (c.text) return c.text;
  if (c.state === 'unsupported') return VALUE_LABELS.unsupported;
  if (c.state === 'never') return VALUE_LABELS.neverConnected;
  if (c.state === 'failed') return VALUE_LABELS.failed;
  return '읽는 중…';
}
