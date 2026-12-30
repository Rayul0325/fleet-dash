// Saved views ("내 보기", spec 7.5): the pure rules that connect a stored view with what the screen
// shows. No DOM, no network, no clock: everything here is unit-tested in Node.
//
//  - view <-> screen conversion (`viewToScreen`, `screenToViewBody`)
//  - what "unsaved changes" means (`isDirty`)
//  - what is saved for tiles that are not on screen (`layoutForSave`: tiles of removed devices stay)
//  - what to do when the stored views changed on another screen (`reconcileRemote`)
//  - what to do with the remembered open view when the page starts (`startupDecision`)
//
// A *screen* is `{selection, forms, layout}` exactly as the store holds it
// (`state.selection`, `state.tiles.forms`, `state.tiles.layout`; `layout === null` = automatic layout).

import { applySavedLayout, computeLayout, isValidPos, overlaps } from '../app/layout.js';
import { FORMS, MODES, RANGES } from '../app/contract.js';
import { canonicalChips, clampRange, normalizeSelection, selectedDevices } from '../app/selection.js';

/** Longest view name (spec 7.5). The hub is the judge; this is only used for the hint on screen. */
export const NAME_MAX = 40;

/**
 * @typedef {import('../app/store.js').SavedView} SavedView
 * @typedef {import('../app/selection.js').Selection} Selection
 * @typedef {{x:number,y:number,w:number,h:number}} Box
 * @typedef {{selection:Selection, forms:Record<string,string>, layout:Record<string,Box>|null}} Screen
 */

// ---------------------------------------------------------------- names

/** The name as it will be sent: surrounding white space removed (the hub does the rest of the judging). @param {unknown} raw */
export function cleanName(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** Only the check that needs no hub: an empty name. Returns a plain Korean sentence or null. @param {unknown} raw @returns {string|null} */
export function nameProblem(raw) {
  return cleanName(raw) === '' ? '이름을 입력해 주세요.' : null;
}

// ---------------------------------------------------------------- tile keys

/** The device part of a tile key (`m01:cpu` -> `m01`, `*:net:rx` -> `*`). @param {string} key */
export function deviceOfKey(key) {
  const i = key.indexOf(':');
  return i < 0 ? key : key.slice(0, i);
}

/**
 * A tile of a device that is not in the device list any more (removed): it is hidden on screen
 * but its entries stay in the stored view, so it comes back when the device is added again (spec 7.5).
 * @param {string} key @param {ReadonlySet<string>} knownDeviceIds
 */
export function isRemovedDeviceKey(key, knownDeviceIds) {
  const d = deviceOfKey(key);
  return d !== '*' && !knownDeviceIds.has(d);
}

// ---------------------------------------------------------------- view -> screen

/**
 * What opening a view puts on the screen. A range that the retention no longer allows is replaced
 * by the longest allowed one (the screen then reads as changed: honest, not silent).
 * @param {SavedView} view @param {{retentionDays?:number}} [o]
 * @returns {Screen}
 */
export function viewToScreen(view, o = {}) {
  const retention = o.retentionDays ?? 30;
  const selection = normalizeSelection({
    deviceIds: view.deviceIds, chips: view.chips, mode: view.mode, range: clampRange(view.range, retention), viewId: view.id,
  });
  return { selection, forms: { ...(view.forms ?? {}) }, layout: view.layout ? cloneLayout(view.layout) : null };
}

/** @param {Record<string,Box>} layout @returns {Record<string,Box>} */
function cloneLayout(layout) {
  return Object.fromEntries(Object.entries(layout).map(([k, p]) => [k, { x: p.x, y: p.y, w: p.w, h: p.h }]));
}

// ---------------------------------------------------------------- the tiles a screen shows

/**
 * The tiles that are on screen for a selection: the automatic tiles of the selected devices and
 * chips, with the hand-made positions applied (new tiles at the end, spec 7.5). Tiles of devices
 * that are not in `devices` do not appear.
 * @param {{selection:Selection, forms:Record<string,string>, layout:Record<string,Box>|null, devices:ReadonlyArray<{id:string, order?:number}>}} s
 * @returns {Array<import('../app/layout.js').LayoutTile>}
 */
export function visibleTiles({ selection, forms, layout, devices }) {
  const picked = selectedDevices(selection, devices);
  if (picked.length === 0 || selection.chips.length === 0) return [];
  const auto = computeLayout({ mode: selection.mode, devices: picked, chips: selection.chips, forms: forms ?? {} });
  return layout ? applySavedLayout(auto.tiles, layout) : auto.tiles;
}

// ---------------------------------------------------------------- screen -> view

/**
 * The layout to store: the position of every tile on screen, plus the entries of tiles whose device
 * was removed (they are not on screen but must survive a save, spec 7.5). A kept entry that would
 * now sit on top of a tile that is on screen moves below everything, so a returning device never lands on another tile.
 * @param {{tiles:ReadonlyArray<{key:string}&Box>, layout:Record<string,Box>|null|undefined, knownDeviceIds:ReadonlySet<string>}} a
 * @returns {Record<string,Box>}
 */
export function layoutForSave({ tiles, layout, knownDeviceIds }) {
  /** @type {Record<string,Box>} */
  const out = {};
  for (const t of tiles) out[t.key] = { x: t.x, y: t.y, w: t.w, h: t.h };
  const placed = Object.values(out);
  let bottom = placed.reduce((m, p) => Math.max(m, p.y + p.h), 0);
  const kept = Object.entries(layout ?? {})
    .filter(([key, p]) => !(key in out) && isRemovedDeviceKey(key, knownDeviceIds) && isValidPos(p))
    .sort(([ka, a], [kb, b]) => a.y - b.y || a.x - b.x || (ka < kb ? -1 : ka > kb ? 1 : 0));
  for (const [key, p] of kept) {
    let box = { x: p.x, y: p.y, w: p.w, h: p.h };
    if (placed.some((q) => overlaps(q, box))) box = { ...box, y: bottom };
    out[key] = box;
    placed.push(box);
    bottom = Math.max(bottom, box.y + box.h);
  }
  return out;
}

/**
 * The per-tile forms to store: those of the tiles on screen plus those of removed devices' tiles.
 * Only the four forms a view may carry (the process list's single form is never stored).
 * @param {{forms:Record<string,string>|undefined, tiles:ReadonlyArray<{key:string}>, knownDeviceIds:ReadonlySet<string>}} a
 */
export function formsForSave({ forms, tiles, knownDeviceIds }) {
  const onScreen = new Set(tiles.map((t) => t.key));
  /** @type {Record<string,string>} */
  const out = {};
  for (const [key, form] of Object.entries(forms ?? {})) {
    if (!Object.hasOwn(FORMS, form)) continue;
    if (onScreen.has(key) || isRemovedDeviceKey(key, knownDeviceIds)) out[key] = form;
  }
  return out;
}

/**
 * The request body of a saved view for the current screen (`POST` / `PUT /api/views`).
 * No hand-made layout on screen -> no `layout` key (the view follows the automatic layout).
 * @param {{name:string, selection:Selection, forms:Record<string,string>, layout:Record<string,Box>|null, devices:ReadonlyArray<{id:string, order?:number}>}} s
 */
export function screenToViewBody({ name, selection, forms, layout, devices }) {
  const tiles = visibleTiles({ selection, forms, layout, devices });
  const knownDeviceIds = new Set(devices.map((d) => d.id));
  /** @type {any} */
  const body = {
    name: cleanName(name),
    deviceIds: selection.deviceIds === 'all' ? 'all' : [...selection.deviceIds],
    chips: [...selection.chips],
    mode: selection.mode,
    range: selection.range,
    forms: formsForSave({ forms, tiles, knownDeviceIds }),
  };
  if (layout) body.layout = layoutForSave({ tiles, layout, knownDeviceIds });
  return body;
}

/** The part of a stored view a `PUT` needs (everything but id and updatedAt). @param {SavedView} view */
export function definitionOf(view) {
  /** @type {any} */
  const body = {
    name: view.name, deviceIds: view.deviceIds === 'all' ? 'all' : [...view.deviceIds], chips: [...view.chips],
    mode: view.mode, range: view.range, forms: { ...(view.forms ?? {}) },
  };
  if (view.layout) body.layout = cloneLayout(view.layout);
  return body;
}

// ---------------------------------------------------------------- unsaved changes

/** Do the device, chip, mode and range choices of the view equal the selection? @param {SavedView} view @param {Selection} sel */
export function selectionMatches(view, sel) {
  const vd = view.deviceIds;
  const sd = sel.deviceIds;
  const sameDevices = vd === 'all' || sd === 'all'
    ? vd === sd
    : vd.length === sd.length && new Set(vd).size === new Set(sd).size && vd.every((id) => sd.includes(id));
  return sameDevices && canonicalChips(view.chips).join() === sel.chips.join() && view.mode === sel.mode && view.range === sel.range;
}

/**
 * Does the screen carry changes that the stored view does not have? "Changes" are what a person can
 * see: the choice of devices, chips, mode and range, the form of each tile on screen and, for a
 * hand-made layout, the position of each tile on screen. Entries for tiles that are not on screen
 * never count (they cannot be seen), and a form that only repeats the default is no change.
 * @param {SavedView|null|undefined} view @param {Screen} screen @param {ReadonlyArray<{id:string, order?:number}>} devices
 */
export function isDirty(view, screen, devices) {
  if (!view) return false;
  if (!selectionMatches(view, screen.selection)) return true;
  const stored = view.layout ?? null;
  if ((stored !== null) !== (screen.layout !== null)) return true;
  const a = visibleTiles({ selection: screen.selection, forms: view.forms, layout: stored, devices });
  const b = new Map(visibleTiles({ selection: screen.selection, forms: screen.forms, layout: screen.layout, devices }).map((t) => [t.key, t]));
  if (a.length !== b.size) return true;
  for (const t of a) {
    const o = b.get(t.key);
    if (!o || o.form !== t.form) return true;
    if (stored && (o.x !== t.x || o.y !== t.y || o.w !== t.w || o.h !== t.h)) return true;
  }
  return false;
}

/** Same name and same definition (updatedAt and id aside)? @param {SavedView} a @param {SavedView} b */
export function sameDefinition(a, b) {
  return stable(definitionOf(a)) === stable(definitionOf(b));
}

/** JSON with sorted keys, so two equal objects give one string. @param {any} v @returns {string} */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

// ---------------------------------------------------------------- views changed on another screen

/**
 * The stored version of the open view changed (or vanished) because of another screen.
 *  - `deleted`   : it is gone -> keep the screen, let go of the view
 *  - `none`      : nothing newer than what this screen already knows (also: a stale list)
 *  - `refresh`   : only the time stamp moved -> remember it, nothing to show
 *  - `adopt`     : changed, and this screen has no local changes -> take the new version
 *  - `conflict`  : changed, and this screen has local changes -> keep them, mark "the saved version changed"
 * @param {{baseline:SavedView|null, stored:SavedView|null|undefined, dirty:boolean}} a
 * @returns {{action:'deleted'|'none'|'refresh'|'adopt'|'conflict'}}
 */
export function reconcileRemote({ baseline, stored, dirty }) {
  if (!stored) return { action: 'deleted' };
  if (!baseline) return { action: 'none' };
  if (!(stored.updatedAt > baseline.updatedAt)) return { action: 'none' };
  if (sameDefinition(stored, baseline)) return { action: 'refresh' };
  return { action: dirty ? 'conflict' : 'adopt' };
}

/**
 * The page starts with a remembered open view id (the browser keeps it, spec 7.5) but the hand-made
 * layout is not remembered. Look the view up: gone -> forget it; same choices as the remembered
 * screen -> take the whole view (forms and layout); other choices -> the remembered choices are
 * unsaved changes, only the layout comes from the view.
 * @param {{viewId:string|null, views:ReadonlyArray<SavedView>, selection:Selection}} a
 * @returns {{action:'none'}|{action:'clear'}|{action:'adopt-all', view:SavedView}|{action:'adopt-layout', view:SavedView}}
 */
export function startupDecision({ viewId, views, selection }) {
  if (!viewId) return { action: 'none' };
  const view = views.find((v) => v.id === viewId);
  if (!view) return { action: 'clear' };
  return selectionMatches(view, selection) ? { action: 'adopt-all', view } : { action: 'adopt-layout', view };
}

// ---------------------------------------------------------------- display helpers

/** A short plain description of a view for the list: "기기별 · 실시간". @param {SavedView} view */
export function viewSummary(view) {
  const mode = Object.hasOwn(MODES, view.mode) ? MODES[/** @type {keyof typeof MODES} */ (view.mode)] : view.mode;
  const range = Object.hasOwn(RANGES, view.range) ? RANGES[/** @type {keyof typeof RANGES} */ (view.range)].label : view.range;
  return `${mode} · ${range}`;
}
