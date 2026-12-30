// The part of hub/contract.js that the screen needs, restated for the browser (only `web/` is served,
// so the screen cannot import /hub/contract.js). `contract.test.js` imports both files and fails when
// they disagree, so this copy cannot drift silently. Do not add anything the screen does not use.

export const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Device state -> label shown on screen (spec 3.2). */
export const DEVICE_STATUS = Object.freeze({
  connecting: '연결 중',
  online: '연결됨',
  unreachable: '응답 없음',
  auth_failed: '접속 거부',
  unsupported: '지원하지 않는 종류',
});

/** The eleven metric chips, in display order (spec 7.1). */
export const CHIPS = Object.freeze({
  cpu: { label: 'CPU' },
  gpu: { label: 'GPU' },
  vram: { label: '그래픽 메모리' },
  ram: { label: 'RAM' },
  disk: { label: '저장장치' },
  net: { label: '네트워크' },
  fan: { label: '팬' },
  temp: { label: '온도' },
  power: { label: '전력' },
  battery: { label: '배터리' },
  procs: { label: '프로그램' },
});
export const CHIP_KEYS = Object.freeze(Object.keys(CHIPS));

export const MODES = Object.freeze({ 'by-device': '기기별', 'by-metric': '항목별', compare: '비교' });

export const RANGES = Object.freeze({
  live: { label: '실시간', ms: 600_000 },
  '1h': { label: '1시간', ms: 3_600_000 },
  '24h': { label: '24시간', ms: 86_400_000 },
  '7d': { label: '7일', ms: 7 * 86_400_000 },
  '30d': { label: '30일', ms: 30 * 86_400_000 },
});

export const FORMS = Object.freeze({ line: '선 그래프', meter: '미터', number: '숫자', cores: '코어별' });

export const FIRST_SCREEN = Object.freeze({
  deviceIds: 'all',
  chips: ['cpu', 'gpu', 'ram'],
  mode: 'by-device',
  range: 'live',
});

/** @returns {string} the tile key of spec 7.5 */
export function tileKey(mode, deviceId, chip, sub) {
  if (mode === 'compare') return sub ? `*:${chip}:${sub}` : `*:${chip}`;
  return `${deviceId}:${chip}`;
}

export const VALUE_LABELS = Object.freeze({
  unsupported: '측정 불가',
  failed: '읽기 실패',
  neverConnected: '아직 연결된 적 없음',
});

/** Window of the in-memory live series (spec 6.1). */
export const LIVE_WINDOW_MS = 600_000;
/** Sample interval of the fast group (spec 4.2). */
export const FAST_INTERVAL_MS = 2_000;
/** Interval of the slow group: disk usage, battery, uptime, RAM total (spec 4.2). */
export const SLOW_INTERVAL_MS = 60_000;
/** Interval of the rare group: SSD life (spec 4.2). */
export const RARE_INTERVAL_MS = 3_600_000;

/** Fields per family with their unit (spec 5.2 + the computed usedPct). */
export const FIELDS = Object.freeze({
  cpu: { usage: '%', load1: '' },
  gpu: { usage: '%', temp: '°C', power: 'W', fan: '%' },
  vram: { used: 'B', total: 'B', usedPct: '%' },
  ram: { used: 'B', total: 'B', swapUsed: 'B', pressure: '%', usedPct: '%' },
  disk: { used: 'B', total: 'B', usedPct: '%', readRate: 'B/s', writeRate: 'B/s' },
  ssd: { health: '', wear: '%' },
  net: { rxRate: 'B/s', txRate: 'B/s' },
  fan: { rpm: 'rpm' },
  temp: { celsius: '°C' },
  power: { watts: 'W' },
  battery: { percent: '%', charging: '', health: '%' },
  uptime: { seconds: 's' },
});

/** @returns {{family:string,target:string,field:string}|null} */
export function parseSeriesName(name) {
  if (typeof name !== 'string') return null;
  const first = name.indexOf('/');
  const last = name.lastIndexOf('/');
  if (first <= 0 || last <= first + 1 || last === name.length - 1) return null;
  const family = name.slice(0, first);
  const target = name.slice(first + 1, last);
  const field = name.slice(last + 1);
  if (!Object.hasOwn(FIELDS, family)) return null;
  if (!Object.hasOwn(FIELDS[family], field)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\/\u0000-\u001f\u007f]/.test(target)) return null;
  return { family, target, field };
}

/**
 * Is this value of the fast group (measured every 2 s)? Same rule as hub/contract.js `isFastName`.
 * @param {string} name
 */
export function isFastName(name) {
  const p = parseSeriesName(name);
  if (!p) return false;
  if (['cpu', 'gpu', 'vram', 'net', 'fan', 'temp', 'power'].includes(p.family)) return true;
  if (p.family === 'ram') return name !== 'ram/main/total';
  if (p.family === 'disk') return p.target === 'all';
  return false;
}

/**
 * How often a value is measured, in ms: 2 s (fast group), 1 h (SSD life), else 60 s. Same rule as
 * hub/contract.js `measureIntervalMs`; the charts widen their gap threshold to it.
 * @param {string} name
 * @returns {number}
 */
export function measureIntervalMs(name) {
  if (isFastName(name)) return FAST_INTERVAL_MS;
  return parseSeriesName(name)?.family === 'ssd' ? RARE_INTERVAL_MS : SLOW_INTERVAL_MS;
}

/** @returns {string} */
export function unitOf(name) {
  const p = parseSeriesName(name);
  return p ? FIELDS[p.family][p.field] : '';
}

/**
 * Names of the computed values that exist for a device with this `series` list (spec 5.2).
 * @param {readonly string[]} series
 * @returns {string[]}
 */
export function derivedSeriesNames(series) {
  const have = new Set(series);
  const out = [];
  if (have.has('ram/main/used') && have.has('ram/main/total')) out.push('ram/main/usedPct');
  for (const name of series) {
    const p = parseSeriesName(name);
    if (!p || p.field !== 'used') continue;
    if (p.family === 'disk' && p.target !== 'all' && have.has(`disk/${p.target}/total`)) {
      out.push(`disk/${p.target}/usedPct`);
    }
    if (p.family === 'vram' && (have.has(`vram/${p.target}/total`) || have.has('ram/main/total'))) {
      out.push(`vram/${p.target}/usedPct`);
    }
  }
  return out;
}
