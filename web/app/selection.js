// The screen selection (spec 7.1, 7.5): which devices, which metric chips, view mode, range, open
// saved view. Pure functions over plain objects: normalising, URL-hash and storage round trips,
// and the chip toggling rules. No DOM.

import { CHIP_KEYS, DEVICE_ID_RE, FIRST_SCREEN, MODES, RANGES } from './contract.js';

/**
 * @typedef {{deviceIds:'all'|string[], chips:string[], mode:'by-device'|'by-metric'|'compare',
 *   range:'live'|'1h'|'24h'|'7d'|'30d', viewId:string|null}} Selection
 */

export const STORAGE_KEY = 'fleet-dash:screen';
export const THEME_KEY = 'fleet-dash:theme';

/** @returns {Selection} the first screen ever shown (spec 7.5) */
export function defaultSelection() {
  return {
    deviceIds: 'all',
    chips: [...FIRST_SCREEN.chips],
    mode: /** @type {Selection['mode']} */ (FIRST_SCREEN.mode),
    range: /** @type {Selection['range']} */ (FIRST_SCREEN.range),
    viewId: null,
  };
}

/** Chips in the canonical display order, unknown and duplicate keys dropped. @param {unknown} chips */
export function canonicalChips(chips) {
  const set = new Set(Array.isArray(chips) ? chips : []);
  return CHIP_KEYS.filter((k) => set.has(k));
}

/**
 * Make any input a valid selection; every missing or invalid part falls back to the default.
 * @param {any} raw
 * @returns {Selection}
 */
export function normalizeSelection(raw) {
  const d = defaultSelection();
  if (!raw || typeof raw !== 'object') return d;
  let deviceIds = d.deviceIds;
  if (raw.deviceIds === 'all') deviceIds = 'all';
  else if (Array.isArray(raw.deviceIds)) {
    const ids = [...new Set(raw.deviceIds.filter((x) => typeof x === 'string' && DEVICE_ID_RE.test(x)))];
    deviceIds = ids.length ? ids : 'all';
  }
  const chips = Array.isArray(raw.chips) ? canonicalChips(raw.chips) : d.chips;
  const mode = Object.hasOwn(MODES, raw.mode) ? raw.mode : d.mode;
  const range = Object.hasOwn(RANGES, raw.range) ? raw.range : d.range;
  const viewId = typeof raw.viewId === 'string' && raw.viewId && raw.viewId.length <= 100 ? raw.viewId : null;
  return { deviceIds, chips, mode, range, viewId };
}

/**
 * `#dev=all&chips=cpu,gpu,ram&mode=by-device&range=live&view=<id>`
 * @param {Selection} sel
 */
export function selectionToHash(sel) {
  const p = new URLSearchParams();
  p.set('dev', sel.deviceIds === 'all' ? 'all' : sel.deviceIds.join(','));
  p.set('chips', sel.chips.join(','));
  p.set('mode', sel.mode);
  p.set('range', sel.range);
  if (sel.viewId) p.set('view', sel.viewId);
  return `#${p.toString().replace(/%2C/g, ',')}`;
}

/**
 * Read a selection from a URL hash. Returns null when the hash carries none of our keys.
 * Parts that are missing fall back to `base` (the stored screen), parts that are invalid are ignored.
 * @param {string} hash @param {Selection} [base]
 * @returns {Selection|null}
 */
export function selectionFromHash(hash, base = defaultSelection()) {
  const text = typeof hash === 'string' ? hash.replace(/^#/, '') : '';
  if (!text) return null;
  const p = new URLSearchParams(text);
  if (!['dev', 'chips', 'mode', 'range', 'view'].some((k) => p.has(k))) return null;
  const raw = { ...base };
  if (p.has('dev')) raw.deviceIds = p.get('dev') === 'all' ? 'all' : /** @type {string} */ (p.get('dev')).split(',');
  if (p.has('chips')) raw.chips = /** @type {string} */ (p.get('chips')).split(',').filter(Boolean);
  if (p.has('mode')) raw.mode = /** @type {any} */ (p.get('mode'));
  if (p.has('range')) raw.range = /** @type {any} */ (p.get('range'));
  if (p.has('view')) raw.viewId = p.get('view');
  return normalizeSelection(raw);
}

/**
 * The screen to start with: the URL hash wins, then what this browser remembered, then the first screen.
 * @param {{getItem(k:string):string|null}|null} storage @param {string} hash
 * @returns {Selection}
 */
export function initialSelection(storage, hash) {
  let stored = null;
  try {
    const text = storage?.getItem(STORAGE_KEY);
    if (text) stored = normalizeSelection(JSON.parse(text));
  } catch {
    stored = null;
  }
  return selectionFromHash(hash, stored ?? defaultSelection()) ?? stored ?? defaultSelection();
}

/** @param {{setItem(k:string,v:string):void}|null} storage @param {Selection} sel */
export function saveSelection(storage, sel) {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(sel));
  } catch {
    // Private mode or full storage: the screen still works, it just is not remembered.
  }
}

// ---------------------------------------------------------------- chip rules

/**
 * Clicking a device chip. From "all", a click chooses only that device; afterwards clicks add or
 * remove devices; removing the last one returns to "all".
 * @param {Selection} sel @param {string} id @returns {Selection}
 */
export function toggleDevice(sel, id) {
  if (sel.deviceIds === 'all') return { ...sel, deviceIds: [id] };
  const has = sel.deviceIds.includes(id);
  const ids = has ? sel.deviceIds.filter((x) => x !== id) : [...sel.deviceIds, id];
  return { ...sel, deviceIds: ids.length ? ids : 'all' };
}

/** @param {Selection} sel @returns {Selection} */
export function selectAllDevices(sel) {
  return { ...sel, deviceIds: 'all' };
}

/** @param {Selection} sel @param {string} chip @returns {Selection} */
export function toggleChip(sel, chip) {
  if (!CHIP_KEYS.includes(chip)) return sel;
  const has = sel.chips.includes(chip);
  return { ...sel, chips: canonicalChips(has ? sel.chips.filter((c) => c !== chip) : [...sel.chips, chip]) };
}

/** @param {Selection} sel @param {string} mode @returns {Selection} */
export function setMode(sel, mode) {
  return Object.hasOwn(MODES, mode) ? { ...sel, mode: /** @type {Selection['mode']} */ (mode) } : sel;
}

/** @param {Selection} sel @param {string} range @returns {Selection} */
export function setRange(sel, range) {
  return Object.hasOwn(RANGES, range) ? { ...sel, range: /** @type {Selection['range']} */ (range) } : sel;
}

/**
 * Ranges longer than the retention cannot be chosen (spec 7.1).
 * @param {string} range @param {number} retentionDays
 */
export function rangeAllowed(range, retentionDays) {
  const r = RANGES[/** @type {keyof typeof RANGES} */ (range)];
  if (!r) return false;
  return r.ms <= retentionDays * 86_400_000;
}

/** The given range, or the longest allowed one when it is not allowed. @param {string} range @param {number} retentionDays */
export function clampRange(range, retentionDays) {
  if (rangeAllowed(range, retentionDays)) return range;
  const keys = Object.keys(RANGES);
  for (let i = keys.length - 1; i >= 0; i--) if (rangeAllowed(keys[i], retentionDays)) return keys[i];
  return 'live';
}

/**
 * The listed devices the selection refers to, in screen order. Devices that no longer exist drop out.
 * @template {{id:string, order?:number}} D
 * @param {Selection} sel @param {readonly D[]} devices
 * @returns {D[]}
 */
export function selectedDevices(sel, devices) {
  const sorted = [...devices].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (sel.deviceIds === 'all') return sorted;
  const want = new Set(sel.deviceIds);
  return sorted.filter((d) => want.has(d.id));
}
