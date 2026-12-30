// Extension points for the later modules (editing, saved views, settings, warnings, process list,
// spec card). Everything a module may call is exported from here; `web/README.md` documents each
// name and signature. Module state lives here as singletons, so a module registers once at start.

/** Named places of the top bar, in `index.html` as `[data-slot="<name>"]`. */
export const SLOT_NAMES = Object.freeze(['views', 'edit', 'settings', 'bell']);

/**
 * The element of a top-bar slot (`views`, `edit`, `settings`, `bell`). It is empty until a
 * module fills it (`slot.replaceChildren(...)`); `app/modules.js` installs the real ones.
 * @param {string} name @returns {HTMLElement|null}
 */
export function getSlot(name) {
  return SLOT_NAMES.includes(name) ? document.querySelector(`[data-slot="${name}"]`) : null;
}

// ---------------------------------------------------------------- (b) tile renderers

/**
 * What a tile renderer receives. `devices` is the list for compare tiles (all selected devices),
 * `device` the one device of a by-device / by-metric tile.
 * @typedef {{key:string, chip:string, sub:string|undefined, mode:string, range:string,
 *   device:import('./classify.js').Device|null, devices:import('./classify.js').Device[],
 *   state:import('./store.js').AppState, now:number, visible:boolean}} TileContext
 * @typedef {{update(ctx:TileContext):void, destroy():void}} TileRendererInstance
 * @typedef {(body:HTMLElement, ctx:TileContext) => TileRendererInstance} TileRendererFactory
 */

/** @type {Map<string, TileRendererFactory>} */
const renderers = new Map();

/**
 * Provide the renderer of a tile for a metric chip key (`procs` is the one that is meant for it).
 * The factory gets the empty tile body and the first context; it returns `{update, destroy}`.
 * `update(ctx)` is called when the data of the tile changes (a new sample, a status change, a range change).
 * Registering again replaces the previous renderer (which takes effect for tiles created afterwards).
 * @param {string} chip @param {TileRendererFactory} factory
 */
export function registerTileRenderer(chip, factory) {
  renderers.set(chip, factory);
}

/** @param {string} chip @returns {TileRendererFactory|undefined} */
export function getTileRenderer(chip) {
  return renderers.get(chip);
}

/**
 * Extra content of the storage tile (SSD health and wear rows). The provider is called with the
 * device and the current state and returns a node to show under the volume rows, or null.
 * `update` is called again whenever the tile updates.
 * @typedef {(device:import('./classify.js').Device, state:import('./store.js').AppState) => Node|null} StorageHealthProvider
 */
/** @type {StorageHealthProvider|null} */
let storageHealth = null;
/** @param {StorageHealthProvider|null} fn */
export function setStorageHealthProvider(fn) {
  storageHealth = fn;
}
/** @returns {StorageHealthProvider|null} */
export function getStorageHealthProvider() {
  return storageHealth;
}

// ---------------------------------------------------------------- (c) spec card

/** @typedef {(deviceId:string, anchor:HTMLElement) => void} SpecCardOpener */
/** @type {SpecCardOpener|null} */
let specCardOpener = null;

/**
 * Install the function that opens the spec card of a device (spec 6.3). Called from the card header's
 * spec summary and from a device chip (long press / hover).
 * @param {SpecCardOpener|null} fn
 */
export function setSpecCardOpener(fn) {
  specCardOpener = fn;
}

/**
 * The opener that is installed right now (null when none). A module that installs its own opener keeps the
 * previous one from here and puts it back when it is uninstalled.
 * @returns {SpecCardOpener|null}
 */
export function getSpecCardOpener() {
  return specCardOpener;
}

/** @param {string} deviceId @param {HTMLElement} anchor element the card should appear next to */
export function openSpecCard(deviceId, anchor) {
  specCardOpener?.(deviceId, anchor);
}

// ---------------------------------------------------------------- (g) tile marks

/**
 * A small mark a module wants on a tile (for example a warning). `node` is shown in the tile's title row;
 * the owner keeps updating it in place. `shape` is a short word (`active`, `unknown`, ...) put on the tile
 * as `data-mark` so a stylesheet can react to it. The registry is keyed by tile key and outlives the tile
 * elements: when the screen re-creates a tile, the mark is applied to the new one.
 * @typedef {{node:HTMLElement, shape:string}} TileMark
 */
/** @type {Map<string, TileMark>} */
const tileMarks = new Map();
/** @type {Set<(key:string)=>void>} */
const markListeners = new Set();

/**
 * Attach a mark to the tile with this key (null removes it). Works for tiles that are not on screen yet.
 * @param {string} key @param {TileMark|null} mark
 */
export function setTileMark(key, mark) {
  const had = tileMarks.get(key);
  if (mark) tileMarks.set(key, mark);
  else tileMarks.delete(key);
  if (had === mark || (!had && !mark)) return;
  for (const l of [...markListeners]) {
    try {
      l(key);
    } catch (err) {
      console.error('tile mark listener failed', err);
    }
  }
}

/** @param {string} key @returns {TileMark|null} */
export function getTileMark(key) {
  return tileMarks.get(key) ?? null;
}

/** Keys that have a mark right now. @returns {string[]} */
export function markedTileKeys() {
  return [...tileMarks.keys()];
}

/** Used by the screen: be told when a mark was set or removed. @param {(key:string)=>void} fn @returns {()=>void} */
export function onTileMarkChanged(fn) {
  markListeners.add(fn);
  return () => markListeners.delete(fn);
}

/**
 * The element of the tile with this key (null when it is not on screen).
 * @param {string} key @returns {HTMLElement|null}
 */
export function findTile(key) {
  const root = document.getElementById('screen');
  if (!root) return null;
  for (const el of root.querySelectorAll('.tile[data-key]')) {
    if (/** @type {HTMLElement} */ (el).dataset.key === key) return /** @type {HTMLElement} */ (el);
  }
  return null;
}

// ---------------------------------------------------------------- (f) time selection

/**
 * A time picked on a history chart (hover or tap).
 * `deviceId` is the tile's device (null in compare mode: the time applies to every device).
 * @typedef {{ts:number, tileKey:string, chip:string, deviceId:string|null, range:string, kind:'hover'|'tap'}} TimeSelection
 */
/** @type {Set<(e:TimeSelection)=>void>} */
const timeListeners = new Set();

/** Subscribe to times picked on history charts (not emitted in the live range). @param {(e:TimeSelection)=>void} fn @returns {()=>void} */
export function onTimeSelect(fn) {
  timeListeners.add(fn);
  return () => timeListeners.delete(fn);
}

/** @param {TimeSelection} e */
export function emitTimeSelect(e) {
  for (const l of [...timeListeners]) {
    try {
      l(e);
    } catch (err) {
      console.error('time selection listener failed', err);
    }
  }
}

// ---------------------------------------------------------------- (e) layout as data

/**
 * @typedef {import('./layout.js').LayoutTile & {placed?:'saved'|'appended'}} EffectiveTile
 * @typedef {{layout:import('./layout.js').Layout, tiles:EffectiveTile[], handMade:boolean}} LayoutInfo
 * @typedef {(info:LayoutInfo & {added:string[], removed:string[]}) => void} TilesChangedListener
 */
/** @type {LayoutInfo} */
let currentLayout = { layout: { mode: 'by-device', sections: [], tiles: [] }, tiles: [], handMade: false };
/** @type {Set<TilesChangedListener>} */
const tileListeners = new Set();

/** The layout of the screen right now: the automatic layout, the effective tiles (hand-made positions applied) and whether a hand-made layout is in use. @returns {LayoutInfo} */
export function getLayout() {
  return currentLayout;
}

/**
 * Be told whenever the set of tiles changes (selection added or removed tiles) or the layout is
 * recomputed. `added` / `removed` are tile keys compared with the previous layout.
 * @param {TilesChangedListener} fn @returns {()=>void}
 */
export function onTilesChanged(fn) {
  tileListeners.add(fn);
  return () => tileListeners.delete(fn);
}

/** Used by the screen only. @param {LayoutInfo} info */
export function publishLayout(info) {
  const before = currentLayout.tiles.map((t) => t.key);
  const after = info.tiles.map((t) => t.key);
  const b = new Set(before);
  const a = new Set(after);
  currentLayout = info;
  const payload = { ...info, added: after.filter((k) => !b.has(k)), removed: before.filter((k) => !a.has(k)) };
  for (const l of [...tileListeners]) {
    try {
      l(payload);
    } catch (err) {
      console.error('tiles listener failed', err);
    }
  }
}
