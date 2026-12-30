// Light / dark theme: choice, persistence and the colours the canvas charts need.

import { THEME_KEY } from './selection.js';

/**
 * Light is the default (owner decision): with no stored choice the screen is light, whatever the
 * system prefers. Only the toggle makes it dark, and that choice is remembered.
 * @param {string|null|undefined} stored
 * @returns {'light'|'dark'}
 */
export function resolveTheme(stored) {
  return stored === 'dark' ? 'dark' : 'light';
}

/** @param {{getItem(k:string):string|null}|null} storage */
export function loadTheme(storage) {
  let stored = null;
  try {
    stored = storage?.getItem(THEME_KEY) ?? null;
  } catch {
    stored = null;
  }
  return resolveTheme(stored);
}

/** @param {{setItem(k:string,v:string):void}|null} storage @param {'light'|'dark'} theme */
export function saveTheme(storage, theme) {
  try {
    storage?.setItem(THEME_KEY, theme);
  } catch {
    // not remembered: harmless
  }
}

/** Put the theme on the page (CSS reads `data-theme`). @param {'light'|'dark'} theme */
export function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

/**
 * Colours for canvas drawing, read from the CSS custom properties of the current theme.
 * @returns {{surface:string, text:string, text2:string, text3:string, grid:string, border:string}}
 */
export function readChartColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  return {
    surface: v('--card', '#ffffff'),
    text: v('--text', '#171a1f'),
    text2: v('--text-2', '#5c6370'),
    text3: v('--axis', '#6a7080'),
    grid: v('--grid', 'rgba(0,0,0,0.045)'),
    border: v('--border', 'rgba(0,0,0,0.08)'),
  };
}
