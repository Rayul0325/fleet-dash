// Pure rules of the edit mode (no DOM, no gridstack): turning the automatic layout into a
// hand-made one, moving and resizing a tile with the keyboard, the sentence that announces a
// position, and the difference between the tiles on screen and the tiles of the editor.

import { GRID_COLUMNS, overlaps } from '../app/layout.js';

/** Smallest tile the editor allows (a chart needs room). */
export const MIN_W = 2;
export const MIN_H = 2;
export const MAX_H = 24;

/** @typedef {{x:number,y:number,w:number,h:number}} Box */

/** @param {Box} a @param {Box} b */
export function boxesEqual(a, b) {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * Turn the positions of the automatic layout (which leave a row for every card or section header) into
 * a hand-made layout without those empty rows: every tile moves up as far as it can without touching
 * another one, in reading order, and keeps its column and size.
 * @template {{key:string}&Box} T
 * @param {readonly T[]} tiles @returns {Record<string, Box>}
 */
export function compactBoxes(tiles) {
  const order = [...tiles].sort((a, b) => a.y - b.y || a.x - b.x);
  /** @type {Box[]} */
  const placed = [];
  /** @type {Record<string, Box>} */
  const out = {};
  for (const t of order) {
    let y = t.y;
    while (y > 0 && !placed.some((p) => overlaps(p, { x: t.x, y: y - 1, w: t.w, h: t.h }))) y--;
    const box = { x: t.x, y, w: t.w, h: t.h };
    placed.push(box);
    out[t.key] = box;
  }
  return out;
}

/**
 * Keyboard editing of a focused tile: Alt + arrow moves by one cell, Alt + Shift + arrow resizes by one.
 * Returns null when the key is not an editing key or nothing would change (an edge was reached).
 * @param {Box} box @param {{key:string, altKey?:boolean, shiftKey?:boolean}} e
 * @returns {{box:Box, kind:'move'|'resize'}|null}
 */
export function keyboardEdit(box, e) {
  if (!e.altKey) return null;
  const dx = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  const dy = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  if (!dx && !dy) return null;
  /** @type {Box} */
  let next;
  if (e.shiftKey) {
    next = { ...box, w: box.w + dx, h: box.h + dy };
    if (next.w < MIN_W || next.x + next.w > GRID_COLUMNS || next.h < MIN_H || next.h > MAX_H) return null;
    return { box: next, kind: 'resize' };
  }
  next = { ...box, x: box.x + dx, y: box.y + dy };
  if (next.x < 0 || next.x + next.w > GRID_COLUMNS || next.y < 0) return null;
  return { box: next, kind: 'move' };
}

/** What a screen reader hears after a move or a resize. @param {string} label @param {Box} b @param {'move'|'resize'|'focus'} kind */
export function describeBox(label, b, kind = 'focus') {
  const verb = kind === 'move' ? '옮겼습니다' : kind === 'resize' ? '크기를 바꿨습니다' : '';
  const where = `왼쪽에서 ${b.x + 1}번째 칸, 위에서 ${b.y + 1}번째 줄, 너비 ${b.w}칸, 높이 ${b.h}줄`;
  return verb ? `${label} 칸을 ${verb}. ${where}.` : `${label} 칸. ${where}.`;
}

/**
 * What the editor has to do to show the tiles that are on screen now.
 * @param {ReadonlyMap<string, Box>} current boxes the editor holds
 * @param {ReadonlyArray<{key:string}&Box>} target tiles on screen (effective positions)
 * @returns {{add:Array<{key:string}&Box>, remove:string[], move:Array<{key:string}&Box>}}
 */
export function diffItems(current, target) {
  const want = new Map(target.map((t) => [t.key, t]));
  return {
    add: target.filter((t) => !current.has(t.key)),
    remove: [...current.keys()].filter((k) => !want.has(k)),
    move: target.filter((t) => current.has(t.key) && !boxesEqual(/** @type {Box} */ (current.get(t.key)), t)),
  };
}

/** `{key: box}` from editor items. @param {ReadonlyArray<{key:string}&Box>} items @returns {Record<string, Box>} */
export function collectLayout(items) {
  return Object.fromEntries(items.map((i) => [i.key, { x: i.x, y: i.y, w: i.w, h: i.h }]));
}

/** Same set of keys and the same boxes? @param {Record<string,Box>|null} a @param {Record<string,Box>|null} b */
export function sameLayout(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && boxesEqual(a[k], b[k]));
}
