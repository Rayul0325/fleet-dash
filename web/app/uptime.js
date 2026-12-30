// What the device card header says about how long the device has been on, following the value-state rule
// of every tile: a failed read is dimmed with the 읽기 실패 mark, and a device that is not online is not
// presented as having a current uptime (the away notice in the header already says so). No DOM.

import { VALUE_LABELS } from './contract.js';
import { formatDuration } from './format.js';

/**
 * @param {boolean} online is the device `online` (a card notice of kind `online`)
 * @param {{state:string, value:number|null}} info from `classifyValue(…, 'uptime/main/seconds')`
 * @returns {{state:'ok'|'failed'|'hidden', text:string, flag:string}}
 */
export function uptimeView(online, info) {
  const hidden = { state: /** @type {const} */ ('hidden'), text: '', flag: '' };
  if (!online) return hidden;
  if (info.state === 'ok') {
    const d = typeof info.value === 'number' ? formatDuration(info.value) : '';
    return d ? { state: 'ok', text: `켜진 지 ${d}`, flag: '' } : hidden;
  }
  if (info.state === 'failed') {
    const d = typeof info.value === 'number' ? formatDuration(info.value) : '';
    return { state: 'failed', text: `켜진 지 ${d || '—'}`, flag: VALUE_LABELS.failed };
  }
  return hidden;
}
