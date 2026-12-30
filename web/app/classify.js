// Value-state classification (spec 5.3) and device notices (spec 3.2, 7.3). Pure.
//
// Three value states that must never look alike or like a real zero:
//   ok           a number was received (zero is a real value)
//   unsupported  the name is not in the device's stored `series`        -> "측정 불가"
//   failed       in `series` but listed in `f`, or expected and missing -> "읽기 실패"
// plus two helpers that are not value states of the spec:
//   never        device-level: `series` is null                         -> "아직 연결된 적 없음"
//   pending      the device has no values yet in this session           -> "값을 받는 중"

import { derivedSeriesNames } from './contract.js';
import { formatAgo } from './format.js';

/**
 * @typedef {{id:string, displayName:string, color:string, kind:string, status:string, statusReason:string|null,
 *   series:string[]|null, lastSeenAt:number|null, spec:Record<string,any>|null, local?:boolean, order?:number, helper?:any}} Device
 * @typedef {'ok'|'unsupported'|'failed'|'never'|'pending'} ValueState
 * @typedef {{state:ValueState, value:number|null, lastGoodAt:number|null}} ValueInfo
 */

const seriesSetCache = new WeakMap();

/**
 * The set of names a device can show: its series plus the computed values.
 * @param {readonly string[]} series
 * @returns {Set<string>}
 */
export function availableNames(series) {
  let s = seriesSetCache.get(series);
  if (!s) {
    s = new Set([...series, ...derivedSeriesNames(series)]);
    seriesSetCache.set(series, s);
  }
  return s;
}

/**
 * @param {Device|undefined} device
 * @param {{ts:number, v:Record<string,number>, f:string[], at:Record<string,number>}|undefined} entry
 * @param {string} name
 * @returns {ValueInfo}
 */
export function classifyValue(device, entry, name) {
  if (!device || device.series == null) return { state: 'never', value: null, lastGoodAt: null };
  if (!availableNames(device.series).has(name)) return { state: 'unsupported', value: null, lastGoodAt: null };
  if (!entry) return { state: 'pending', value: null, lastGoodAt: null };
  const num = entry.v?.[name];
  const hasNum = typeof num === 'number' && Number.isFinite(num);
  const lastGoodAt = typeof entry.at?.[name] === 'number' ? entry.at[name] : null;
  if (entry.f?.includes(name)) return { state: 'failed', value: hasNum ? num : null, lastGoodAt };
  if (hasNum) return { state: 'ok', value: num, lastGoodAt };
  // In `series`, not failed, no number: the value is missing -> a failed read.
  return { state: 'failed', value: null, lastGoodAt };
}

/**
 * Combine the states of several names that make up one line (sum / max of several values).
 * A line is only as good as its worst part: any `failed` part makes it failed, then any `pending`,
 * then `never`; it is `ok` only when every part is. Parts that are `unsupported` (the device cannot
 * measure them) are not parts of the line; when nothing else is left the line is `unsupported`.
 * @param {ValueInfo[]} infos
 * @returns {ValueState}
 */
export function combineStates(infos) {
  const parts = infos.filter((i) => i.state !== 'unsupported');
  if (parts.length === 0) return 'unsupported';
  for (const s of /** @type {ValueState[]} */ (['failed', 'pending', 'never'])) {
    if (parts.some((i) => i.state === s)) return s;
  }
  return 'ok';
}

/** Spec 3.2: the screen word of the `unsupported` status. */
export const UNSUPPORTED_KIND_TEXT = '지원하지 않는 종류';

export const STATUS_REASON_LABELS = Object.freeze({
  key_rejected: '접속 열쇠가 거부되었습니다',
  host_key_unknown: '처음 보는 기기입니다. 맥 스튜디오에서 이 기기에 한 번 직접 접속해 확인해 주세요',
  host_key_changed: '기기의 신원 정보가 이전과 달라졌습니다',
});

/**
 * What a device card says about the device as a whole.
 * `dim` = the card is drawn dimmed (the device is not delivering values now).
 * @param {Device} device @param {number} now
 * @returns {{kind:string, dim:boolean, text:string, detail:string|null}}
 */
export function deviceNotice(device, now) {
  // A computer of a kind the hub cannot measure never reports a series; saying "never connected" would be wrong.
  if (device.status === 'unsupported') return { kind: 'unsupported', dim: true, text: UNSUPPORTED_KIND_TEXT, detail: null };
  if (device.series == null && device.status !== 'online') {
    // Never answered: the spec asks for this wording instead of per-value "측정 불가".
    if (device.status === 'unreachable' || device.status === 'auth_failed') {
      const base = device.status === 'unreachable' ? '응답 없음' : '접속 거부';
      return { kind: 'never', dim: true, text: `${base} · 아직 연결된 적 없음`, detail: reasonText(device) };
    }
    return { kind: 'never', dim: true, text: '아직 연결된 적 없음', detail: null };
  }
  switch (device.status) {
    case 'unreachable': {
      const ago = typeof device.lastSeenAt === 'number' ? `마지막 응답 ${formatAgo(now - device.lastSeenAt)}` : '마지막 응답 기록 없음';
      return { kind: 'unreachable', dim: true, text: `응답 없음 · ${ago}`, detail: null };
    }
    case 'auth_failed':
      return { kind: 'auth_failed', dim: true, text: '접속 거부', detail: reasonText(device) };
    case 'connecting':
      return { kind: 'connecting', dim: false, text: '연결 중', detail: null };
    default:
      return { kind: 'online', dim: false, text: '연결됨', detail: null };
  }
}

/**
 * A compare row has no card of its own, so the device-level notice has to travel with the row:
 * `null` while the device is `online`, otherwise the words of `deviceNotice` (same wording as the
 * by-device tile). Used to mark a row away instead of letting its last number read as current.
 * @param {Device} device @param {number} now
 * @returns {{text:string, kind:string}|null} `kind` is the `deviceNotice` kind (unreachable, auth_failed, connecting, ...)
 */
export function awayNotice(device, now) {
  if (device.status === 'online') return null;
  const n = deviceNotice(device, now);
  return { text: n.detail ? `${n.text} · ${n.detail}` : n.text, kind: n.kind };
}

/** @param {Device} device @returns {string|null} */
function reasonText(device) {
  return device.statusReason && Object.hasOwn(STATUS_REASON_LABELS, device.statusReason)
    ? STATUS_REASON_LABELS[/** @type {keyof typeof STATUS_REASON_LABELS} */ (device.statusReason)]
    : null;
}
