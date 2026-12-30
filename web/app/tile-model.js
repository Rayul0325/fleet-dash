// Current values of a tile's lines and extra readouts, from the device and its latest entry.
// Pure: no DOM. All three value states stay distinct here (see classify.js); a real zero is `ok`.

import { classifyValue, combineStates } from './classify.js';
import { formatBytes, formatWithUnit } from './format.js';

/**
 * @typedef {import('./classify.js').Device} Device
 * @typedef {import('./latest.js').LatestEntry} LatestEntry
 * @typedef {import('./classify.js').ValueInfo} ValueInfo
 * @typedef {import('./metrics.js').LineSpec} LineSpec
 * @typedef {import('./metrics.js').ExtraSpec} ExtraSpec
 * @typedef {{state:import('./classify.js').ValueState, value:number|null, lastGoodAt:number|null}} LineValue
 */

/**
 * Current value of one line. A `sum` / `max` line is one number made of several parts, so it is only
 * as good as its worst part: when any part the device can measure failed the whole line is `failed`
 * (never the sum or maximum of just the parts that happened to arrive). Parts the device cannot
 * measure at all (`unsupported`) are not parts of the line.
 * For a failed line the number kept for the dimmed display is the combination of every part's last
 * number, and only when every part has one; `lastGoodAt` is the oldest of the parts' last good reads.
 * @param {LineSpec} line @param {Device|undefined} device @param {LatestEntry|undefined} entry
 * @returns {LineValue}
 */
export function lineValue(line, device, entry) {
  const infos = line.names.map((n) => classifyValue(device, entry, n));
  const state = combineStates(infos);
  const parts = infos.filter((i) => i.state !== 'unsupported');
  /** @param {ValueInfo[]} list @returns {number} */
  const combine = (list) => {
    const nums = list.map((i) => /** @type {number} */ (i.value));
    return line.agg === 'sum' ? nums.reduce((a, b) => a + b, 0) : line.agg === 'max' ? Math.max(...nums) : nums[0];
  };
  if (state === 'ok') {
    const lastGood = Math.max(-1, ...parts.map((i) => i.lastGoodAt ?? -1));
    return { state: 'ok', value: combine(parts), lastGoodAt: lastGood >= 0 ? lastGood : null };
  }
  if (state === 'failed') {
    const complete = parts.length > 0 && parts.every((i) => i.value !== null);
    const times = parts.map((i) => i.lastGoodAt);
    const oldest = times.every((t) => typeof t === 'number') ? Math.min(.../** @type {number[]} */ (times)) : null;
    return { state, value: complete ? combine(parts) : null, lastGoodAt: oldest };
  }
  return { state, value: null, lastGoodAt: null };
}

/**
 * The parts of a line whose latest read failed or is missing (`failed`). History needs them: a part
 * that fails for longer than the window has no point in it, and the line must then be empty instead of
 * the partial combination of the other parts (series.aggregatePoints).
 * @param {LineSpec} line @param {Device|undefined} device @param {LatestEntry|undefined} entry
 * @returns {string[]}
 */
export function failingNames(line, device, entry) {
  return line.names.filter((n) => classifyValue(device, entry, n).state === 'failed');
}

/**
 * Text of an extra readout and its state.
 * @param {ExtraSpec} extra @param {Device|undefined} device @param {LatestEntry|undefined} entry
 * @returns {{state:import('./classify.js').ValueState, text:string}}
 */
export function extraValue(extra, device, entry) {
  if (extra.kind === 'usedTotal') {
    const [usedName, totalName] = /** @type {string[]} */ (extra.names);
    const used = classifyValue(device, entry, usedName);
    const total = classifyValue(device, entry, totalName);
    if (used.state !== 'ok') return { state: used.state, text: '' };
    const sharedRam = total.state === 'unsupported'; // a Mac's graphics memory has no own total
    return {
      state: 'ok',
      text: total.state === 'ok' ? `${formatBytes(/** @type {number} */ (used.value))} / ${formatBytes(/** @type {number} */ (total.value))}`
        : sharedRam ? `${formatBytes(/** @type {number} */ (used.value))} · RAM과 공유` : formatBytes(/** @type {number} */ (used.value)),
    };
  }
  const info = classifyValue(device, entry, /** @type {string} */ (extra.name));
  if (info.state !== 'ok') return { state: info.state, text: info.value !== null && info.state === 'failed' ? valueText(extra, info.value) : '' };
  return { state: 'ok', text: valueText(extra, /** @type {number} */ (info.value)) };
}

/** @param {ExtraSpec} extra @param {number} v */
function valueText(extra, v) {
  if (extra.kind === 'charging') return v >= 1 ? '충전 중' : '충전 안 함';
  return formatWithUnit(extra.unit ?? '', v);
}

/**
 * Time of the last good read as clock text for the "읽기 실패" mark.
 * @param {number|null} lastGoodAt @param {number} now
 * @returns {string|null} milliseconds since the last good read, or null when never read
 */
export function sinceLastGood(lastGoodAt, now) {
  return typeof lastGoodAt === 'number' ? Math.max(0, now - lastGoodAt) : null;
}
