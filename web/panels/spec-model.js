// The spec card as data (spec 6.3, 5.2). Pure: no DOM.
//
// Fields of 6.3: model, chip, cores, ramTotal, gpus, osName, osVersion, hostname; a field the device
// could not find out is `null` and reads "알 수 없음". Besides those the card shows the uptime and,
// only when the device has a battery, charge, charging state and health. The storage devices and their
// sizes are not part of the spec record: they are read from the device's `disk/<volume>/total` values.

import { classifyValue, availableNames, deviceNotice } from '../app/classify.js';
import { parseSeriesName } from '../app/contract.js';
import { formatBytes, formatDuration, formatPercent } from '../app/format.js';
import { legendFlag } from '../app/legend.js';

export const UNKNOWN_TEXT = '알 수 없음';

/** @typedef {{state:string, text:string, flag:{icon:'warn'|'dash'|'dots'|null, text:string, title:string|null}|null, dim:boolean}} ValueLine */

/** @param {unknown} v @returns {string|null} */
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
/** @param {unknown} v @returns {number|null} */
const pos = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/**
 * A measured value as one line of the card, with the three value states kept apart.
 * `stale` (the device is not answering) marks the number as the last one received.
 * @param {import('../app/classify.js').Device} device
 * @param {import('../app/latest.js').LatestEntry|undefined} entry
 * @param {string} name @param {(v:number)=>string} format @param {number} now
 * @returns {ValueLine}
 */
function valueLine(device, entry, name, format, now) {
  const info = classifyValue(device, entry, name);
  const f = legendFlag(info, now);
  const flag = f.flagText ? { icon: f.icon, text: f.flagText, title: f.flagTitle } : null;
  if ((info.state === 'ok' || info.state === 'failed') && info.value !== null) {
    return { state: info.state, text: format(info.value), flag, dim: info.state === 'failed' };
  }
  return { state: info.state, text: '', flag, dim: false };
}

/** @param {import('../app/classify.js').Device} device */
function isAway(device) {
  return device.status === 'unreachable' || device.status === 'auth_failed' || device.status === 'unsupported';
}

/**
 * @typedef {{key:string, label:string, unknown:boolean, text?:string, items?:Array<{text:string, unknown:boolean}>}} SpecRow
 * @typedef {{key:string, label:string, line:ValueLine}} MeasuredRow
 * @typedef {{
 *   title:string, color:string, notice:string|null, neverConnected:boolean,
 *   rows:SpecRow[], storage:{name:string, line:ValueLine}[], uptime:MeasuredRow, battery:MeasuredRow[]|null, stale:boolean
 * }} SpecCardModel
 */

/**
 * @param {import('../app/classify.js').Device} device
 * @param {import('../app/latest.js').LatestEntry|undefined} entry
 * @param {number} now
 * @returns {SpecCardModel}
 */
export function specCardModel(device, entry, now) {
  const spec = device.spec && typeof device.spec === 'object' ? device.spec : {};
  const known = (key, label, text) => ({ key, label, unknown: text === null, text: text ?? UNKNOWN_TEXT });

  const cores = pos(spec.cores);
  const ram = pos(spec.ramTotal);
  const osName = str(spec.osName);
  const osVersion = str(spec.osVersion);
  const gpus = Array.isArray(spec.gpus) ? spec.gpus.filter((g) => g && typeof g === 'object') : [];

  /** @type {SpecRow[]} */
  const rows = [
    known('model', '기종', str(spec.model)),
    known('chip', '칩', str(spec.chip)),
    known('cores', '코어 수', cores === null ? null : `${cores}코어`),
    known('ramTotal', '메모리(RAM)', ram === null ? null : formatBytes(ram)),
    gpus.length === 0
      ? known('gpus', 'GPU', null)
      : {
        key: 'gpus', label: 'GPU', unknown: false,
        items: gpus.map((g) => {
          const name = str(g.name);
          const mem = pos(g.memory);
          return { text: `${name ?? `GPU ${UNKNOWN_TEXT}`} · ${mem === null ? `메모리 ${UNKNOWN_TEXT}` : formatBytes(mem)}`, unknown: name === null && mem === null };
        }),
      },
    known('os', '운영체제', osName || osVersion ? [osName, osVersion].filter(Boolean).join(' ') : null),
    known('hostname', '컴퓨터 이름', str(spec.hostname)),
  ];

  // storage devices and sizes, from the measured totals of the volumes
  const volumes = [];
  for (const name of device.series ?? []) {
    const p = parseSeriesName(name);
    if (p && p.family === 'disk' && p.field === 'total' && p.target !== 'all' && !volumes.includes(p.target)) volumes.push(p.target);
  }
  const storage = volumes.map((v) => ({ name: v, line: valueLine(device, entry, `disk/${v}/total`, (n) => formatBytes(n), now) }));

  const has = device.series ? availableNames(device.series) : new Set();
  const hasBattery = ['percent', 'charging', 'health'].some((f) => has.has(`battery/main/${f}`));
  const battery = hasBattery
    ? [
      { key: 'percent', label: '충전량', line: valueLine(device, entry, 'battery/main/percent', (n) => formatPercent(n), now) },
      { key: 'charging', label: '충전 상태', line: valueLine(device, entry, 'battery/main/charging', (n) => (n >= 1 ? '충전 중' : '충전 안 함'), now) },
      { key: 'health', label: '배터리 건강도', line: valueLine(device, entry, 'battery/main/health', (n) => formatPercent(n), now) },
    ]
    : null;

  const notice = deviceNotice(device, now);
  return {
    title: device.displayName,
    color: device.color,
    notice: notice.kind === 'online' || notice.kind === 'connecting' ? null : (notice.detail ? `${notice.text} · ${notice.detail}` : notice.text),
    neverConnected: device.series == null,
    rows,
    storage,
    uptime: { key: 'uptime', label: '켜진 시간', line: valueLine(device, entry, 'uptime/main/seconds', (n) => `${formatDuration(n)}째 켜져 있음`, now) },
    battery,
    stale: isAway(device),
  };
}
