// A quiet one-line notice at the bottom of the screen (polite live region, goes away by itself).
// Used for things that happened elsewhere ("다른 화면에서 지워졌습니다") and for finished saves.
// The text always goes in as a text node.

import { h } from '../app/dom.js';

const SHOW_MS = 9000;
/** @type {HTMLElement|null} */
let region = null;
let timer = 0;

/** @param {string} text plain Korean */
export function showToast(text) {
  if (!region || !region.isConnected) {
    region = h('div', { class: 'fv-toast', attrs: { role: 'status', 'aria-live': 'polite' } });
    document.body.appendChild(region);
  }
  const el = region;
  el.textContent = text;
  el.classList.add('is-on');
  clearTimeout(timer);
  timer = window.setTimeout(() => el.classList.remove('is-on'), SHOW_MS);
}

/** Remove the region (used when the module is uninstalled). */
export function clearToast() {
  clearTimeout(timer);
  region?.remove();
  region = null;
}
