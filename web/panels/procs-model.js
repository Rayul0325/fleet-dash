// The top-process tile as data (spec 4.5, 6.2, 7.4): the three orders, whether GPU order exists, the
// snapshot nearest a chosen moment, and what each device's column says. Pure: no DOM, no clock.
//
// A snapshot is `{ts, cpu:[row], ram:[row], gpu:[row]|null}`; a row is `{name, pid?, cpu, ram, gpu}`.
// `gpu: null` means the device does not report a GPU value per process (spec 4.5). Process NAMES only.

import { deviceNotice } from '../app/classify.js';
import { DEVICE_STATUS, VALUE_LABELS } from '../app/contract.js';
import { formatBytes, formatClock, formatDuration, formatPercent } from '../app/format.js';

/**
 * @typedef {{name:string, pid:number|null, cpu:number|null, ram:number|null, gpu:number|null}} ProcRow
 * @typedef {{ts:number, cpu:ProcRow[], ram:ProcRow[], gpu:ProcRow[]|null}} Snapshot
 * @typedef {'cpu'|'ram'|'gpu'} SortKey
 */

export const SORT_KEYS = Object.freeze(['cpu', 'ram', 'gpu']);
export const SORT_LABELS = Object.freeze({ cpu: 'CPU 순', ram: '메모리 순', gpu: 'GPU 순' });
export const COLUMN_LABELS = Object.freeze({ name: '프로그램', cpu: 'CPU', ram: '메모리', gpu: 'GPU' });

/** `/api/procs` answers `null` when nothing is within this time of the asked moment (spec 10.1). */
export const SNAPSHOT_WINDOW_MS = 120_000;

/** How many rows the tile draws at most (the hub sends the top 5, spec 4.5). */
export const MAX_ROWS = 5;

/** Said when GPU order is not available for a device. */
export const GPU_UNAVAILABLE = '이 기기는 프로그램별 GPU 사용량을 알려 주지 않아 GPU 순서로는 볼 수 없습니다.';
export const CHOOSE_MOMENT_HINT = '위 그래프에서 보고 싶은 시각을 가리키거나 눌러 보세요. 그때 많이 쓰던 프로그램이 여기에 나옵니다.';

// ---------------------------------------------------------------- snapshots

/** @param {unknown} v @returns {number|null} */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** @param {any} raw @returns {ProcRow|null} */
function normalizeRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' && raw.name !== '' ? raw.name : '(이름 없음)';
  return { name, pid: num(raw.pid), cpu: num(raw.cpu), ram: num(raw.ram), gpu: num(raw.gpu) };
}

/** @param {any} list @returns {ProcRow[]} */
function normalizeList(list) {
  return Array.isArray(list) ? list.map(normalizeRow).filter((r) => r !== null) : [];
}

/**
 * Check the shape of a snapshot from the hub (live `procs` event or `/api/procs`).
 * @param {any} raw @param {number} [fallbackTs] time to use when the payload has none
 * @returns {Snapshot|null}
 */
export function normalizeSnapshot(raw, fallbackTs) {
  if (!raw || typeof raw !== 'object') return null;
  const ts = num(raw.ts) ?? num(fallbackTs);
  if (ts === null) return null;
  return { ts, cpu: normalizeList(raw.cpu), ram: normalizeList(raw.ram), gpu: Array.isArray(raw.gpu) ? normalizeList(raw.gpu) : null };
}

/** Does this snapshot offer GPU order? `[]` means "provided, nothing uses the GPU"; `null` means "not provided". @param {Snapshot|null|undefined} snap */
export function hasGpu(snap) {
  return !!snap && Array.isArray(snap.gpu);
}

/**
 * The rows for one order, biggest first (a missing value sorts last, never as zero). `null` for
 * GPU order when the device does not provide it.
 * @param {Snapshot|null|undefined} snap @param {SortKey} key @param {number} [limit]
 * @returns {ProcRow[]|null}
 */
export function orderedRows(snap, key, limit = MAX_ROWS) {
  if (!snap) return null;
  const list = key === 'gpu' ? snap.gpu : snap[key];
  if (!Array.isArray(list)) return null;
  const rows = list.map((r, i) => ({ r, i }));
  rows.sort((a, b) => {
    const x = a.r[key];
    const y = b.r[key];
    if (x === null && y === null) return a.i - b.i;
    if (x === null) return 1;
    if (y === null) return -1;
    return y - x || a.i - b.i;
  });
  return rows.slice(0, limit).map((e) => e.r);
}

/**
 * The orders the owner may choose, given the snapshots on screen: GPU only when at least one device provides it.
 * @param {ReadonlyArray<Snapshot|null|undefined>} snaps @returns {SortKey[]}
 */
export function sortChoices(snaps) {
  return snaps.some((s) => hasGpu(s)) ? ['cpu', 'ram', 'gpu'] : ['cpu', 'ram'];
}

/**
 * The order that is really used: the requested one when it is offered, else CPU order.
 * @param {SortKey} requested @param {readonly SortKey[]} choices
 * @returns {SortKey}
 */
export function effectiveSort(requested, choices) {
  return choices.includes(requested) ? requested : 'cpu';
}

/**
 * The snapshot nearest a chosen moment, only when it really is near it. A snapshot farther than the
 * window is never shown as if it belonged to that moment.
 * @param {{at:number, snapshot:Snapshot|null|undefined, windowMs?:number}} p
 * @returns {{kind:'found', snapshot:Snapshot, offsetMs:number}|{kind:'none'}}
 */
export function snapshotPresentation({ at, snapshot, windowMs = SNAPSHOT_WINDOW_MS }) {
  if (!snapshot || !Number.isFinite(snapshot.ts) || !Number.isFinite(at)) return { kind: 'none' };
  const offsetMs = snapshot.ts - at;
  if (Math.abs(offsetMs) > windowMs) return { kind: 'none' };
  return { kind: 'found', snapshot, offsetMs };
}

// ---------------------------------------------------------------- the chosen moment

/**
 * @typedef {{ts:number, range:string, pinned:boolean}} Moment
 * The moment the owner chose on a history chart. A tap pins it (hovering over other charts on the
 * way to the list does not move it); a hover only follows the pointer.
 */

/**
 * @param {Moment|null} state @param {{ts:number, range:string, kind:'hover'|'tap'}} e
 * @returns {Moment|null}
 */
export function reduceMoment(state, e) {
  if (!e || !Number.isFinite(e.ts) || e.range === 'live') return state;
  if (e.kind === 'hover' && state && state.pinned && state.range === e.range) return state;
  if (state && state.ts === e.ts && state.range === e.range && state.pinned === (e.kind === 'tap')) return state;
  return { ts: e.ts, range: e.range, pinned: e.kind === 'tap' };
}

/** A moment belongs to the range it was chosen in. @param {Moment|null} m @param {string} range @returns {Moment|null} */
export function activeMoment(m, range) {
  return m && m.range === range ? m : null;
}

/** @param {Moment|null} m @returns {Moment|null} */
export function releasePin(m) {
  return m && m.pinned ? { ...m, pinned: false } : m;
}

// ---------------------------------------------------------------- one device's column

/**
 * @typedef {{status:'loading'|'done'|'error', at:number, snapshot?:Snapshot|null, code?:string}} FetchState
 * @typedef {{kind:'rows', snapshot:Snapshot, caption:string, note:string|null}
 *   |{kind:'message', tone:'plain'|'dim'|'bad', text:string}
 *   |{kind:'loading'}|{kind:'hint'}} Column
 */

/** @param {number} ts @param {boolean} withDate */
const clock = (ts, withDate) => formatClock(ts, { withDate, seconds: true });

/**
 * What the column of one device shows.
 * @param {{device:import('../app/classify.js').Device, range:string, now:number,
 *   live:Snapshot|null|undefined, moment:Moment|null, fetch:FetchState|undefined}} p
 * @returns {Column}
 */
export function columnFor({ device, range, now, live, moment, fetch }) {
  const notice = deviceNotice(device, now);
  const noticeText = notice.detail ? `${notice.text} · ${notice.detail}` : notice.text;

  if (device.status === 'unsupported') return { kind: 'message', tone: 'dim', text: DEVICE_STATUS.unsupported };
  if (device.series == null && device.status !== 'online') {
    // never answered: there is neither a current list nor a recorded one
    return { kind: 'message', tone: 'dim', text: device.status === 'unreachable' || device.status === 'auth_failed' ? noticeText : VALUE_LABELS.neverConnected };
  }

  if (range === 'live') {
    if (device.status === 'unreachable' || device.status === 'auth_failed') {
      return { kind: 'message', tone: device.status === 'auth_failed' ? 'bad' : 'dim', text: noticeText };
    }
    if (!live) {
      return { kind: 'message', tone: 'dim', text: device.status === 'connecting' ? '연결 중입니다' : '프로그램 목록을 기다리는 중입니다 (10초마다 새로 받습니다)' };
    }
    const ago = Math.max(0, now - live.ts);
    return { kind: 'rows', snapshot: live, caption: `기준 시각 ${clock(live.ts, false)} · ${ago < 10_000 ? '방금' : `${formatDuration(ago / 1000)} 전`}`, note: null };
  }

  // a past range: the list of a moment the owner chose; old records are available even while the device is away
  if (!moment) return { kind: 'hint' };
  if (!fetch || fetch.at !== moment.ts || fetch.status === 'loading') return { kind: 'loading' };
  if (fetch.status === 'error') {
    return { kind: 'message', tone: 'bad', text: `목록을 불러오지 못했습니다${fetch.code ? ` (${fetch.code})` : ''}` };
  }
  const pres = snapshotPresentation({ at: moment.ts, snapshot: fetch.snapshot });
  if (pres.kind === 'none') {
    return { kind: 'message', tone: 'plain', text: `고른 시각(${clock(moment.ts, true)}) 전후 2분 안에 남은 기록이 없습니다` };
  }
  const off = Math.abs(pres.offsetMs);
  return {
    kind: 'rows', snapshot: pres.snapshot,
    caption: `기록 시각 ${clock(pres.snapshot.ts, true)}`,
    note: off >= 1000 ? `고른 시각 ${clock(moment.ts, false)}과 ${formatDuration(off / 1000)} 차이` : null,
  };
}

// ---------------------------------------------------------------- cell text

/** @param {number|null} v */
export function cpuText(v) {
  return v === null ? '—' : formatPercent(v);
}
/** @param {number|null} v */
export function ramText(v) {
  return v === null ? '—' : formatBytes(v);
}
/** @param {number|null} v */
export function gpuText(v) {
  return v === null ? '—' : formatPercent(v);
}
