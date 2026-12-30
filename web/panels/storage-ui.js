// SSD state and life rows under the storage tile (spec 7.3), through `setStorageHealthProvider`.
// The skeleton calls the provider on every update of the tile and keeps the node it returns while
// the identity is the same, so one node per device is made once and updated in place.

import { h, icon, setChildren, toggleClass } from '../app/dom.js';
import { getStorageHealthProvider, setStorageHealthProvider } from '../app/extensions.js';
import { activeIcon, clearedIcon, faultIcon } from './icons.js';
import { cellFallbackText, storageHealthRows } from './storage-model.js';

/** @param {import('./storage-model.js').Cell} c */
function cellSig(c) {
  return `${c.state}|${c.tone}|${c.dim}|${c.text}|${c.flag?.text ?? ''}|${c.flag?.icon ?? ''}`;
}

/** The small shape in front of a health word, so the word is never the only carrier. @param {import('./storage-model.js').Cell} c */
function toneIcon(c) {
  if (!c.text || c.dim) return null;
  if (c.tone === 'ok') return clearedIcon(12);
  if (c.tone === 'caution') return activeIcon(12);
  if (c.tone === 'fault') return faultIcon(12);
  return null;
}

/**
 * @param {HTMLElement} el @param {string} label @param {import('./storage-model.js').Cell} c
 * @param {{current:string}} sigRef
 */
function setCell(el, label, c, sigRef) {
  const sig = cellSig(c);
  el.dataset.state = c.state;
  el.dataset.tone = c.tone;
  toggleClass(el, 'is-dim', c.dim);
  if (sigRef.current === sig) return;
  sigRef.current = sig;
  const kids = [h('span', { class: 'pn-sh-label', text: label })];
  if (c.text) kids.push(toneIcon(c), h('span', { class: 'pn-sh-value', text: c.text }));
  // no number to show: the state in words (and a shape), never a zero or an empty gap
  if (c.flag) {
    kids.push(h('span', { class: 'pn-sh-flag', title: c.flag.title ?? '' }, c.flag.icon ? icon(c.flag.icon, 12) : null, c.flag.text));
  } else if (!c.text) {
    kids.push(h('span', { class: 'pn-sh-flag', text: cellFallbackText(c) }));
  }
  setChildren(el, ...kids);
}

/**
 * @param {{clock:{now():number}}} fd
 * @returns {{destroy():void}}
 */
export function installStorageHealth(fd) {
  const previous = getStorageHealthProvider();
  /** @type {Map<string, {el:HTMLElement, sig:string, rows:Array<{row:HTMLElement, name:HTMLElement, health:HTMLElement, wear:HTMLElement, hs:{current:string}, ws:{current:string}}>}>} */
  const nodes = new Map();

  function nodeFor(id) {
    let n = nodes.get(id);
    if (!n) {
      n = { el: h('div', { class: 'pn-sh', data: { device: id } }), sig: '', rows: [] };
      nodes.set(id, n);
    }
    return n;
  }

  setStorageHealthProvider((device, state) => {
    const n = nodeFor(device.id);
    const { rows, unavailable } = storageHealthRows(device, state.latest[device.id], fd.clock.now());
    const shape = unavailable ? 'none' : rows.map((r) => r.id).join('\n');
    if (n.sig !== shape) {
      n.sig = shape;
      n.rows = (unavailable ? [{ id: '', name: 'SSD' }] : rows).map((r) => {
        const name = h('span', { class: 'pn-sh-name', text: r.name === 'SSD' ? 'SSD' : `SSD ${r.name}`, title: r.name === 'SSD' ? 'SSD' : r.name });
        const health = h('span', { class: 'pn-sh-cell' });
        const wear = h('span', { class: 'pn-sh-cell' });
        const row = h('div', { class: 'pn-sh-row' }, name, health, wear);
        return { row, name, health, wear, hs: { current: '' }, ws: { current: '' } };
      });
      setChildren(n.el, ...n.rows.map((r) => r.row));
    }
    if (unavailable) {
      const r = n.rows[0];
      setCell(r.health, '상태 · 수명', unavailable, r.hs);
      r.wear.hidden = true;
    } else {
      rows.forEach((data, i) => {
        const r = n.rows[i];
        r.wear.hidden = false;
        setCell(r.health, '상태', data.health, r.hs);
        setCell(r.wear, '수명', data.wear, r.ws);
      });
    }
    return n.el;
  });

  return {
    destroy() {
      setStorageHealthProvider(previous);
      // the skeleton keeps a returned node until its tile updates again: take ours out right away
      for (const n of nodes.values()) n.el.remove();
      nodes.clear();
    },
  };
}
