// The layout as data (spec 7.2, 7.5). Pure: no DOM.
//
// `computeLayout` turns the selection into tiles: every tile has a stable key (spec 7.5 tile-key
// rule) and a position `{x, y, w, h}` on a 12-column grid (row unit = one grid row). The automatic
// layout groups tiles into sections (a card per device, a section per metric, or one compare area);
// a section's header takes `HEADER_ROWS` grid rows at its top and its tiles follow below it.
//
// An edit module can take over positions: `applySavedLayout` puts tiles with a saved position where
// the user left them and appends new tiles at the end (spec 7.5: new tiles go to the end of a
// hand-made layout; tiles of a removed selection simply disappear from the screen but stay in the
// saved definition, which this module never modifies).

import { tileKey } from './contract.js';
import { compareSubs, describeChip, effectiveForm } from './metrics.js';

export const GRID_COLUMNS = 12;
/** Grid rows a section header occupies. */
export const HEADER_ROWS = 1;

/** Height (grid rows) of a tile by form. Used when nothing is known about the device a tile shows (and in compare mode). */
export const FORM_ROWS = Object.freeze({ line: 4, meter: 3, number: 3, cores: 4, list: 4 });

/**
 * Height (grid rows) of a tile in the automatic layout, by what it actually has to show:
 * `chart` = a line chart, per-core bars or the process list; `medium` = a big number with a small chart,
 * or a meter list with several rows; `compact` = a short meter, or a tile that only says
 * `측정 불가` / `아직 연결된 적 없음` / `지원하지 않는 종류`.
 */
export const TILE_ROWS = Object.freeze({ chart: 4, medium: 3, compact: 2 });

/**
 * @typedef {{x:number,y:number,w:number,h:number}} GridPos
 * @typedef {{key:string, deviceId:string|null, chip:string, sub:string|undefined, form:string, section:string} & GridPos} LayoutTile
 * @typedef {{id:string, kind:'device'|'metric'|'compare', deviceId:string|null, chip:string|null, y:number, rows:number, headerRows:number}} LayoutSection
 * @typedef {{mode:string, sections:LayoutSection[], tiles:LayoutTile[]}} Layout
 */

/**
 * Tile width for a section of `count` tiles: two or four tiles sit two by two, anything else three across.
 * (A last row that is not full is stretched by `pack`, so a lone tile still spans the row.)
 * @param {number} count
 */
export function widthFor(count) {
  if (count === 2 || count === 4) return 6;
  return 4;
}

/**
 * Rows a tile needs for what it shows, or `null` when nothing is known about its device (the caller then
 * uses the height of the form). A device record carries `series` (`null` = never connected, or a kind the
 * hub cannot measure); a bare `{id}` carries nothing. The decisions mirror what `TileView.deviceModel` draws:
 * a tile that would say `측정 불가` has no chart, so it is compact.
 * @param {string} chip @param {string} form @param {{series?:readonly string[]|null}|null|undefined} device
 * @returns {number|null}
 */
export function tileRows(chip, form, device) {
  if (!device || !('series' in device)) return null;
  if (device.series == null) return TILE_ROWS.compact;
  if (chip === 'procs') return TILE_ROWS.chart;
  const spec = describeChip(chip, /** @type {{series:string[]}} */ (device));
  const rows = (spec.meterRows ?? spec.lines).length;
  const hasAnything = spec.lines.length > 0 || (chip === 'disk' && rows > 0);
  switch (form) {
    case 'cores':
      return spec.coreNames.length > 0 ? TILE_ROWS.chart : TILE_ROWS.compact;
    case 'line':
      if (spec.lines.length > 0) return TILE_ROWS.chart;
      return hasAnything ? TILE_ROWS.medium : TILE_ROWS.compact;
    case 'meter':
      if (!hasAnything) return TILE_ROWS.compact;
      return chip === 'disk' || rows > 2 ? TILE_ROWS.medium : TILE_ROWS.compact;
    case 'number':
      return hasAnything ? TILE_ROWS.medium : TILE_ROWS.compact;
    default:
      return null;
  }
}

/**
 * Tile width for a section of `count` compact tiles: they hold a few words, so up to four sit in a row.
 * @param {number} count
 */
export function compactWidthFor(count) {
  if (count === 1) return GRID_COLUMNS;
  if (count === 2) return 6;
  if (count === 3) return 4;
  return 3;
}

/**
 * Shelf-pack tiles into rows inside one section. `entries` carry the tile and its height in rows.
 * Tiles of one row share the row's tallest height so the cards line up. A last row that is not full
 * is stretched to the whole width (a lone tile spans the row), so no half row stays empty.
 * @template {{form:string}} T
 * @param {Array<{tile:T, rows:number}>} entries @param {number} w tile width @param {number} y0 first tile row
 * @returns {Array<T & GridPos>}
 */
function pack(entries, w, y0) {
  const perRow = Math.floor(GRID_COLUMNS / w);
  const out = [];
  let y = y0;
  for (let i = 0; i < entries.length; i += perRow) {
    const row = entries.slice(i, i + perRow);
    const h = Math.max(...row.map((e) => e.rows));
    const rw = row.length < perRow ? Math.floor(GRID_COLUMNS / row.length) : w;
    row.forEach((e, j) => out.push({ ...e.tile, x: j * rw, y, w: rw, h }));
    y += h;
  }
  return out;
}

/**
 * Lay out the tiles of one section (a device card, a metric section).
 * When the devices are known the tiles that have something to draw come first, in the order of the selection and
 * packed like before (a row takes its tallest tile's height); the compact tiles (a short meter, `측정 불가`,
 * `아직 연결된 적 없음`) gather in rows of their own below, so a chart is never stretched to the height of a box
 * next to it that only says one line.
 * When nothing is known about the devices, one group with the height of each tile's form.
 * @template {{form:string, chip:string}} T
 * @param {Array<{tile:T, device:any}>} items @param {number} y0 first tile row
 * @returns {Array<T & GridPos>}
 */
function packSection(items, y0) {
  const formRows = (t) => FORM_ROWS[/** @type {keyof typeof FORM_ROWS} */ (t.form)] ?? 4;
  const sized = items.map(({ tile, device }) => ({ tile, rows: tileRows(tile.chip, tile.form, device) }));
  if (sized.every((e) => e.rows === null)) {
    return pack(sized.map((e) => ({ tile: e.tile, rows: formRows(e.tile) })), widthFor(sized.length), y0);
  }
  const entries = sized.map((e) => ({ tile: e.tile, rows: e.rows ?? formRows(e.tile) }));
  const tall = entries.filter((e) => e.rows > TILE_ROWS.compact);
  const compact = entries.filter((e) => e.rows <= TILE_ROWS.compact);
  const out = tall.length ? pack(tall, widthFor(tall.length), y0) : [];
  const y = out.reduce((m, t) => Math.max(m, t.y + t.h), y0);
  if (compact.length) out.push(...pack(compact, compactWidthFor(compact.length), y));
  return out;
}

/**
 * @param {{mode:string, devices:ReadonlyArray<{id:string, series?:readonly string[]|null}>, chips:readonly string[],
 *   forms?:Record<string,string>}} input `forms` = per-tile requests keyed by tile key; a device that carries `series`
 *   (the hub's device record) gets tiles as tall as what they show, see `tileRows`
 * @returns {Layout}
 */
export function computeLayout({ mode, devices, chips, forms = {} }) {
  /** @type {LayoutSection[]} */
  const sections = [];
  /** @type {LayoutTile[]} */
  const tiles = [];
  const mk = (key, deviceId, chip, sub, section) => ({
    key, deviceId, chip, sub, section, form: effectiveForm(chip, mode, forms[key]),
  });

  if (mode === 'compare') {
    const items = [];
    for (const chip of chips) for (const sub of compareSubs(chip)) items.push(mk(tileKey('compare', null, chip, sub), null, chip, sub, 'compare'));
    const w = items.length === 1 ? GRID_COLUMNS : 6;
    const packed = pack(items.map((tile) => ({ tile, rows: FORM_ROWS[/** @type {keyof typeof FORM_ROWS} */ (tile.form)] ?? 4 })), w, 0);
    sections.push({ id: 'compare', kind: 'compare', deviceId: null, chip: null, y: 0, headerRows: 0, rows: packed.reduce((m, t) => Math.max(m, t.y + t.h), 0) });
    tiles.push(...packed);
    return { mode, sections, tiles };
  }

  let y = 0;
  if (mode === 'by-metric') {
    for (const chip of chips) {
      const items = devices.map((d) => ({ tile: mk(tileKey(mode, d.id, chip), d.id, chip, undefined, `metric:${chip}`), device: d }));
      const packed = packSection(items, y + HEADER_ROWS);
      const end = packed.reduce((m, t) => Math.max(m, t.y + t.h), y + HEADER_ROWS);
      sections.push({ id: `metric:${chip}`, kind: 'metric', deviceId: null, chip, y, headerRows: HEADER_ROWS, rows: end - y });
      tiles.push(...packed);
      y = end;
    }
  } else {
    for (const d of devices) {
      const items = chips.map((chip) => ({ tile: mk(tileKey('by-device', d.id, chip), d.id, chip, undefined, `device:${d.id}`), device: d }));
      const packed = packSection(items, y + HEADER_ROWS);
      const end = packed.reduce((m, t) => Math.max(m, t.y + t.h), y + HEADER_ROWS);
      sections.push({ id: `device:${d.id}`, kind: 'device', deviceId: d.id, chip: null, y, headerRows: HEADER_ROWS, rows: end - y });
      tiles.push(...packed);
      y = end;
    }
  }
  return { mode, sections, tiles };
}

/** @param {any} p @returns {p is GridPos} */
export function isValidPos(p) {
  return !!p && [p.x, p.y, p.w, p.h].every(Number.isInteger) && p.x >= 0 && p.y >= 0 && p.w >= 1 && p.h >= 1 && p.x + p.w <= GRID_COLUMNS;
}

/**
 * Apply a hand-made layout (`{tileKey: {x,y,w,h}}`) to the tiles of the current selection.
 * Tiles with a valid saved position keep it; new tiles (no or invalid saved position) are appended
 * after the lowest saved tile, flowing left to right in rows of the 12-column grid, in the order
 * they appear in `autoTiles`. The saved object is not modified.
 * @param {readonly LayoutTile[]} autoTiles
 * @param {Record<string, GridPos>|null|undefined} saved
 * @returns {Array<LayoutTile & {placed:'saved'|'appended'}>}
 */
export function applySavedLayout(autoTiles, saved) {
  const placedTiles = [];
  const fresh = [];
  for (const t of autoTiles) {
    const p = saved?.[t.key];
    if (isValidPos(p)) placedTiles.push({ ...t, x: p.x, y: p.y, w: p.w, h: p.h, placed: /** @type {const} */ ('saved') });
    else fresh.push(t);
  }
  let bottom = placedTiles.reduce((m, t) => Math.max(m, t.y + t.h), 0);
  let x = 0;
  let rowH = 0;
  const appended = [];
  for (const t of fresh) {
    if (x + t.w > GRID_COLUMNS) {
      bottom += rowH;
      x = 0;
      rowH = 0;
    }
    appended.push({ ...t, x, y: bottom, placed: /** @type {const} */ ('appended') });
    x += t.w;
    rowH = Math.max(rowH, t.h);
  }
  return [...placedTiles, ...appended];
}

/** Reading order (top to bottom, left to right): what a phone shows as one column. @template {GridPos} T @param {readonly T[]} tiles @returns {T[]} */
export function readingOrder(tiles) {
  return [...tiles].sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Do two grid positions overlap? @param {GridPos} a @param {GridPos} b */
export function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * Difference of two tile key sets, for "the selection added or removed tiles".
 * @param {readonly string[]} before @param {readonly string[]} after
 * @returns {{added:string[], removed:string[]}}
 */
export function diffKeys(before, after) {
  const b = new Set(before);
  const a = new Set(after);
  return { added: after.filter((k) => !b.has(k)), removed: before.filter((k) => !a.has(k)) };
}
