// Number, unit and time formatting. Pure: no DOM, no clock (callers pass `now`).

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** @param {number} n @param {number} [digits] */
function trimFixed(n, digits) {
  return n.toFixed(digits);
}

/**
 * Human-readable byte size, 1024-based: `12.3 GB`, `512 MB`, `0 B`.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  let v = Math.abs(bytes);
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = i === 0 || v >= 100 ? 0 : v >= 10 ? 1 : 2;
  const sign = bytes < 0 ? '-' : '';
  return `${sign}${trimFixed(v, digits)} ${BYTE_UNITS[i]}`;
}

/** @param {number} bytesPerSec @returns {string} `1.20 MB/s` */
export function formatRate(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec)) return '';
  return `${formatBytes(bytesPerSec)}/s`;
}

/** @param {number} v @returns {string} integer from 10 up, one decimal below. */
export function formatPercent(v) {
  if (!Number.isFinite(v)) return '';
  const digits = Math.abs(v) >= 10 ? 0 : 1;
  return `${trimFixed(v, digits)}%`;
}

/**
 * Format a value for a unit key of the contract (`%`, `B`, `B/s`, `°C`, `W`, `rpm`, `s`, ``).
 * @param {string} unit
 * @param {number} v
 * @returns {string}
 */
export function formatWithUnit(unit, v) {
  if (!Number.isFinite(v)) return '';
  switch (unit) {
    case '%':
      return formatPercent(v);
    case 'B':
      return formatBytes(v);
    case 'B/s':
      return formatRate(v);
    case '°C':
      return `${trimFixed(v, Math.abs(v) >= 100 ? 0 : 1)}℃`;
    case 'W':
      return `${trimFixed(v, Math.abs(v) >= 100 ? 0 : 1)} W`;
    case 'rpm':
      return `${Math.round(v).toLocaleString('en-US')} rpm`;
    case 's':
      return formatDuration(v);
    default:
      return trimFixed(v, Number.isInteger(v) ? 0 : 2);
  }
}

/**
 * Split a formatted value into the number and its unit, for a big-number layout.
 * @param {string} unit @param {number} v
 * @returns {{num:string, unit:string}}
 */
export function splitValue(unit, v) {
  const s = formatWithUnit(unit, v);
  const m = /^(-?[\d,.]+)\s*(.*)$/.exec(s);
  return m ? { num: m[1], unit: m[2] } : { num: s, unit: '' };
}

/**
 * Short axis tick text, no unit suffix repeated more than needed.
 * @param {string} unit @param {number} v
 */
export function formatTick(unit, v) {
  if (!Number.isFinite(v)) return '';
  switch (unit) {
    case '%':
      return `${Math.round(v)}%`;
    case 'B':
      return formatBytes(v).replace(/\.0+ /, ' ');
    case 'B/s':
      return formatBytes(v).replace(/\.0+ /, ' ').replace(/(\.\d)0 /, '$1 ') + '/s';
    case '°C':
      return `${Math.round(v)}℃`;
    case 'W':
      return `${Math.round(v)}W`;
    case 'rpm':
      return `${Math.round(v)}`;
    default:
      return String(Math.round(v * 100) / 100);
  }
}

/**
 * Round a maximum up to a "nice" axis end (1, 2, 5 x 10^n; bytes use 1024 steps).
 * @param {number} max @param {string} unit
 */
export function niceMax(max, unit) {
  if (!(max > 0)) return unit === '%' ? 100 : 1;
  if (unit === 'B' || unit === 'B/s') {
    let step = 1;
    while (step * 1024 <= max) step *= 1024;
    const m = max / step;
    const ladder = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1024];
    return (ladder.find((n) => m <= n) ?? 1024) * step;
  }
  const pow = 10 ** Math.floor(Math.log10(max));
  const m = max / pow;
  const nice = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Uptime as `3일 4시간`, `5시간 12분`, `7분`, `30초`.
 * @param {number} seconds
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}일 ${h}시간` : `${d}일`;
  if (h > 0) return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
  if (m > 0) return `${m}분`;
  return `${s}초`;
}

/**
 * "마지막 응답 N분 전" building block: `방금`, `N초`, `N분`, `N시간`, `N일` (without "전").
 * @param {number} agoMs
 * @returns {string} e.g. `3분 전`
 */
export function formatAgo(agoMs) {
  if (!Number.isFinite(agoMs)) return '';
  const s = Math.max(0, Math.round(agoMs / 1000));
  if (s < 10) return '방금 전';
  if (s < 60) return `${s}초 전`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}분 전`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}시간 전`;
  return `${Math.floor(h / 24)}일 전`;
}

const p2 = (n) => String(n).padStart(2, '0');

/**
 * Local wall-clock text of a timestamp. With `withDate` the month/day is prefixed.
 * @param {number} ts ms @param {{withDate?:boolean, seconds?:boolean}} [o]
 */
export function formatClock(ts, o = {}) {
  const d = new Date(ts);
  const t = `${p2(d.getHours())}:${p2(d.getMinutes())}${o.seconds ? `:${p2(d.getSeconds())}` : ''}`;
  return o.withDate ? `${d.getMonth() + 1}월 ${d.getDate()}일 ${t}` : t;
}

/**
 * One-line spec summary for a card header (spec 3.1 / 6.3). Unknown parts are left out;
 * nothing known at all -> `사양 알 수 없음`.
 * @param {Record<string, any>|null|undefined} spec
 * @returns {string}
 */
export function specSummary(spec) {
  if (!spec || typeof spec !== 'object') return '사양 알 수 없음';
  const parts = [];
  const head = spec.chip || spec.model;
  if (typeof head === 'string' && head) parts.push(head);
  if (Number.isFinite(spec.cores)) parts.push(`${spec.cores}코어`);
  if (Number.isFinite(spec.ramTotal)) parts.push(`RAM ${formatBytes(spec.ramTotal).replace(/\.0+ /, ' ')}`);
  return parts.length ? parts.join(' · ') : '사양 알 수 없음';
}
