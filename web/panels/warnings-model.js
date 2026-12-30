// Warnings as data (spec 8): the plain-words text of a warning, ordering and grouping of the list,
// merging live `warning` events and fetched lists into it, the counts for the bell and the marks
// for cards and tiles. Pure: no DOM, no clock (callers pass `now`), no network.
//
// A warning is `{id, deviceId, ruleId, series, state, startedAt, endedAt, peak}` (spec 8). The hub's
// `id` is a number (a log row id); it is compared as text here so a string id works as well.

import { parseSeriesName, unitOf } from '../app/contract.js';
import { formatClock, formatDuration, formatWithUnit } from '../app/format.js';

/**
 * @typedef {{id:number|string, deviceId:string, ruleId:string, series:string,
 *   state:'active'|'cleared'|'unknown', startedAt:number, endedAt:number|null, peak:number|null}} Warning
 */

export const STATE_LABELS = Object.freeze({ active: '진행 중', unknown: '상태 모름', cleared: '해소' });

/** Said on every `unknown` warning: why its state is not known (spec 8). */
export const UNKNOWN_EXPLANATION = '이 경고가 켜져 있는 동안 기기가 응답하지 않아 지금 상태를 알 수 없습니다. 기기가 돌아오면 다시 확인합니다.';

/** Words for the value of an SSD health reading (spec 5.2: 0 / 1 / 2). */
export const SSD_HEALTH_WORDS = Object.freeze({ 0: '정상', 1: '주의', 2: '고장' });

/** @param {{state:string}} w */
export function isOpen(w) {
  return w.state === 'active' || w.state === 'unknown';
}

/** @param {{id:number|string}} w */
export function warningKey(w) {
  return String(w.id);
}

// ---------------------------------------------------------------- words

/** @param {string} name */
const quote = (name) => `‘${name}’`;

/**
 * What is wrong, in plain words, from the rule id and the value name.
 * Names that came from the device (volume, sensor, SSD) are only put into the sentence; the caller
 * puts the sentence on the page as text.
 * @param {{ruleId:string, series:string}} w
 * @returns {{title:string, target:string|null}}
 */
export function describeWarning(w) {
  const p = parseSeriesName(w.series);
  const target = p ? p.target : null;
  switch (w.ruleId) {
    case 'gpu-temp':
      return { title: target === null ? 'GPU 온도가 높습니다' : `GPU ${target} 온도가 높습니다`, target };
    case 'sensor-temp':
      return { title: target === null ? '센서 온도가 높습니다' : `${quote(target)} 센서의 온도가 높습니다`, target };
    case 'disk-full':
      return { title: target === null ? '저장 공간이 거의 찼습니다' : `${quote(target)} 저장 공간이 거의 찼습니다`, target };
    case 'ram-full':
      return { title: '메모리(RAM)가 거의 찼습니다', target };
    case 'ssd-health':
      return { title: target === null ? 'SSD 상태가 정상이 아닙니다' : `SSD ${quote(target)} 상태가 정상이 아닙니다`, target };
    default:
      // A rule this screen does not know (the five are fixed by the spec): never guess its meaning.
      return { title: target === null ? '기준을 넘은 값이 있습니다' : `${quote(target)} 값이 기준을 넘었습니다`, target };
  }
}

/**
 * The peak with its unit. SSD health is a state, not a number: it is shown as the state word.
 * @param {{ruleId:string, series:string, peak:number|null}} w
 * @returns {{label:string, text:string}}
 */
export function peakInfo(w) {
  if (typeof w.peak !== 'number' || !Number.isFinite(w.peak)) return { label: '최고', text: '알 수 없음' };
  if (w.ruleId === 'ssd-health') {
    const word = Object.hasOwn(SSD_HEALTH_WORDS, w.peak) ? SSD_HEALTH_WORDS[/** @type {0|1|2} */ (w.peak)] : null;
    return { label: '가장 나쁜 상태', text: word ?? '알 수 없음' };
  }
  return { label: '최고', text: formatWithUnit(unitOf(w.series), w.peak) };
}

/** @param {number} ts @param {number} now */
export function clockText(ts, now) {
  const sameDay = new Date(ts).toDateString() === new Date(now).toDateString();
  return formatClock(ts, { withDate: !sameDay });
}

/**
 * How long a warning lasted, or that it is still going.
 * @param {Warning} w @param {number} now
 */
export function durationText(w, now) {
  if (w.state === 'cleared') {
    if (typeof w.endedAt !== 'number') return '해소됨';
    const secs = Math.max(0, (w.endedAt - w.startedAt) / 1000);
    return secs < 1 ? '1초 미만 지속' : `${formatDuration(secs)} 지속`;
  }
  const secs = Math.max(0, (now - w.startedAt) / 1000);
  if (w.state === 'unknown') return '상태 모름';
  return secs < 60 ? '진행 중' : `진행 중 (${formatDuration(secs)}째)`;
}

/**
 * Everything one row of the list shows.
 * @param {Warning} w
 * @param {{displayName:string, color:string}|undefined} device `undefined` = the device is gone
 * @param {number} now
 */
export function rowModel(w, device, now) {
  const d = describeWarning(w);
  const peak = peakInfo(w);
  return {
    key: warningKey(w),
    deviceId: w.deviceId,
    deviceName: device ? device.displayName : w.deviceId,
    color: device ? device.color : null,
    removed: !device,
    state: w.state,
    stateLabel: STATE_LABELS[w.state] ?? w.state,
    title: d.title,
    peakLabel: peak.label,
    peakText: peak.text,
    startText: `${clockText(w.startedAt, now)} 시작`,
    endText: w.state === 'cleared' && typeof w.endedAt === 'number' ? `${clockText(w.endedAt, now)} 해소` : null,
    durationText: durationText(w, now),
    explanation: w.state === 'unknown' ? UNKNOWN_EXPLANATION : null,
    chip: warningChip(w.series),
  };
}

// ---------------------------------------------------------------- ordering and grouping

const OPEN_RANK = { active: 0, unknown: 1 };

/** Compare ids as numbers when both are numbers, else as text. */
function compareIds(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Newest start first, the larger id first on a tie. @param {Warning} a @param {Warning} b */
function newestFirst(a, b) {
  return b.startedAt - a.startedAt || compareIds(b.id, a.id);
}

/**
 * Open warnings (active, then unknown; newest first inside each) and past warnings (cleared, newest
 * first). A warning of a device that is not in `deviceIds` (removed) is dropped: a removed device's
 * warnings are never shown as open (spec 8), and the hub closes them with a `cleared` event.
 * @param {readonly Warning[]} list @param {ReadonlySet<string>} deviceIds ids of the devices on screen
 * @returns {{open:Warning[], past:Warning[]}}
 */
export function splitWarnings(list, deviceIds) {
  const open = [];
  const past = [];
  for (const w of list) {
    if (isOpen(w)) {
      if (deviceIds.has(w.deviceId)) open.push(w);
    } else if (w.state === 'cleared') past.push(w);
  }
  open.sort((a, b) => OPEN_RANK[/** @type {'active'|'unknown'} */ (a.state)] - OPEN_RANK[/** @type {'active'|'unknown'} */ (b.state)] || newestFirst(a, b));
  past.sort(newestFirst);
  return { open, past };
}

/** At most this many past rows are drawn (a flapping device can log thousands over 30 days). */
export const MAX_PAST_ROWS = 200;

/**
 * Counts for the bell: open warnings of devices that are on screen.
 * @param {readonly Warning[]} list @param {ReadonlySet<string>} deviceIds
 * @returns {{total:number, active:number, unknown:number}}
 */
export function openSummary(list, deviceIds) {
  let active = 0;
  let unknown = 0;
  for (const w of list) {
    if (!deviceIds.has(w.deviceId)) continue;
    if (w.state === 'active') active++;
    else if (w.state === 'unknown') unknown++;
  }
  return { total: active + unknown, active, unknown };
}

/**
 * @param {readonly Warning[]} list @param {ReadonlySet<string>} deviceIds
 * @returns {Map<string, {total:number, active:number, unknown:number}>} open counts per device
 */
export function openByDevice(list, deviceIds) {
  /** @type {Map<string, {total:number, active:number, unknown:number}>} */
  const out = new Map();
  for (const w of list) {
    if (!isOpen(w) || !deviceIds.has(w.deviceId)) continue;
    const c = out.get(w.deviceId) ?? { total: 0, active: 0, unknown: 0 };
    c.total++;
    if (w.state === 'active') c.active++;
    else c.unknown++;
    out.set(w.deviceId, c);
  }
  return out;
}

// ---------------------------------------------------------------- which tile

const FAMILY_CHIP = Object.freeze({ gpu: 'gpu', temp: 'temp', disk: 'disk', ram: 'ram', ssd: 'disk' });

/**
 * The metric chip whose tile shows the value a warning is about (SSD health is shown in the storage tile).
 * @param {string} series @returns {string|null}
 */
export function warningChip(series) {
  const p = parseSeriesName(series);
  return p && Object.hasOwn(FAMILY_CHIP, p.family) ? FAMILY_CHIP[/** @type {keyof typeof FAMILY_CHIP} */ (p.family)] : null;
}

/**
 * The open warnings that concern one tile. Tile keys are `<device>:<chip>`, or `*:<chip>[:sub]` in
 * compare (then every selected device counts).
 * @param {string} key @param {readonly Warning[]} list @param {ReadonlySet<string>} selectedIds devices on screen
 * @returns {{total:number, active:number, unknown:number}|null} `null` when none
 */
export function tileMark(key, list, selectedIds) {
  const i = key.indexOf(':');
  if (i <= 0) return null;
  const dev = key.slice(0, i);
  const chip = key.slice(i + 1).split(':')[0];
  let active = 0;
  let unknown = 0;
  for (const w of list) {
    if (!isOpen(w) || !selectedIds.has(w.deviceId)) continue;
    if (dev !== '*' && w.deviceId !== dev) continue;
    if (warningChip(w.series) !== chip) continue;
    if (w.state === 'active') active++;
    else unknown++;
  }
  return active + unknown === 0 ? null : { total: active + unknown, active, unknown };
}

/**
 * Short words for a mark of a card or tile. An unknown warning says so in words and gets its own shape.
 * @param {{active:number, unknown:number}} c
 * @returns {{text:string, shape:'active'|'unknown', title:string}}
 */
export function markText(c) {
  const total = c.active + c.unknown;
  const parts = [];
  if (c.active) parts.push(`진행 중 ${c.active}건`);
  if (c.unknown) parts.push(`상태 모름 ${c.unknown}건`);
  const title = `경고 ${total}건 (${parts.join(', ')})`;
  if (c.active === 0) return { text: c.unknown > 1 ? `상태 모름 ${c.unknown}` : '상태 모름', shape: 'unknown', title };
  const base = total > 1 ? `경고 ${total}` : '경고';
  return { text: c.unknown ? `${base} · 상태 모름 ${c.unknown}` : base, shape: 'active', title };
}

// ---------------------------------------------------------------- merging

/**
 * Check the shape of a record from the hub; anything else is dropped.
 * @param {any} raw @returns {Warning|null}
 */
export function normalizeWarning(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'number' && typeof raw.id !== 'string') return null;
  if (typeof raw.deviceId !== 'string' || typeof raw.ruleId !== 'string' || typeof raw.series !== 'string') return null;
  if (raw.state !== 'active' && raw.state !== 'cleared' && raw.state !== 'unknown') return null;
  if (!Number.isFinite(raw.startedAt)) return null;
  return {
    id: raw.id, deviceId: raw.deviceId, ruleId: raw.ruleId, series: raw.series, state: raw.state,
    startedAt: raw.startedAt, endedAt: Number.isFinite(raw.endedAt) ? raw.endedAt : null,
    peak: Number.isFinite(raw.peak) ? raw.peak : null,
  };
}

/** @param {Warning} a @param {Warning} b */
function same(a, b) {
  return a.state === b.state && a.peak === b.peak && a.endedAt === b.endedAt && a.startedAt === b.startedAt
    && a.series === b.series && a.deviceId === b.deviceId && a.ruleId === b.ruleId;
}

/**
 * Take one live `warning` event into the list: a new warning is added, a known one is updated (peak
 * grows, state changes). An event that changes nothing returns the same array. A warning that is
 * already `cleared` never opens again (a new warning gets a new id), so a late or repeated event
 * cannot bring it back; its final record (end time, exact peak) is still accepted.
 * @param {readonly Warning[]} list @param {any} event
 * @returns {readonly Warning[]}
 */
export function mergeWarning(list, event) {
  const w = normalizeWarning(event);
  if (!w) return list;
  const k = warningKey(w);
  const i = list.findIndex((x) => warningKey(x) === k);
  if (i < 0) return [...list, w];
  const old = list[i];
  if (old.state === 'cleared' && w.state !== 'cleared') return list;
  if (same(old, w)) return list;
  const next = list.slice();
  next[i] = w;
  return next;
}

/**
 * Take a fetched list (`GET /api/warnings`) into the list. `touched` = ids of warnings that live
 * events changed since the request started: those records are newer than the fetched ones and stay.
 * An open warning that the list has but the fetch does not (and no live event touched) is gone
 * (cleared while this screen was not told), so it is dropped; the next fetch brings it back as
 * a past warning.
 * @param {readonly Warning[]} list @param {any[]} fetched @param {ReadonlySet<string>} touched
 * @returns {readonly Warning[]}
 */
export function mergeFetched(list, fetched, touched) {
  /** @type {Map<string, Warning>} */
  const byKey = new Map();
  const seen = new Set();
  for (const raw of Array.isArray(fetched) ? fetched : []) {
    const w = normalizeWarning(raw);
    if (w) {
      seen.add(warningKey(w));
      byKey.set(warningKey(w), w);
    }
  }
  /** @type {Warning[]} */
  const out = [];
  for (const old of list) {
    const k = warningKey(old);
    if (touched.has(k)) {
      out.push(old);
      byKey.delete(k);
    } else if (byKey.has(k)) {
      const fresh = /** @type {Warning} */ (byKey.get(k));
      byKey.delete(k);
      out.push((old.state === 'cleared' && fresh.state !== 'cleared') || same(old, fresh) ? old : fresh);
    } else if (!isOpen(old)) {
      out.push(old); // older past warnings from an earlier, longer fetch
    }
  }
  for (const w of byKey.values()) out.push(w);
  return sameList(list, out) ? list : out;
}

/**
 * `GET /api/state` carries every open warning. Make the open part of the list agree with it
 * (after a reconnect the screen may have missed events). Past warnings are kept. A warning that a
 * live event changed very recently (`recentIds`) is not removed: the state may be older than the event.
 * @param {readonly Warning[]} list @param {any[]} openNow @param {ReadonlySet<string>} recentIds
 * @returns {readonly Warning[]}
 */
export function reconcileOpen(list, openNow, recentIds) {
  /** @type {Map<string, Warning>} */
  const fresh = new Map();
  for (const raw of Array.isArray(openNow) ? openNow : []) {
    const w = normalizeWarning(raw);
    if (w && isOpen(w)) fresh.set(warningKey(w), w);
  }
  /** @type {Warning[]} */
  const out = [];
  for (const old of list) {
    const k = warningKey(old);
    if (!isOpen(old)) {
      out.push(old);
    } else if (recentIds.has(k)) {
      out.push(old);
      fresh.delete(k);
    } else if (fresh.has(k)) {
      const now = /** @type {Warning} */ (fresh.get(k));
      out.push(same(old, now) ? old : now);
      fresh.delete(k);
    }
  }
  for (const [k, w] of fresh) if (!out.some((x) => warningKey(x) === k)) out.push(w);
  return sameList(list, out) ? list : out;
}

/** @param {readonly Warning[]} a @param {readonly Warning[]} b */
function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ---------------------------------------------------------------- how far back

const DAY = 86_400_000;

/**
 * The periods the list can reach back: a recent week first, then the whole retention.
 * @param {number} retentionDays @returns {number[]} days, ascending, at least one
 */
export function periodSteps(retentionDays) {
  const r = Number.isFinite(retentionDays) ? Math.max(1, Math.floor(retentionDays)) : 30;
  const first = Math.min(7, r);
  return r > first ? [first, r] : [first];
}

/** @param {number} now @param {number} days */
export function sinceFor(now, days) {
  return now - days * DAY;
}
