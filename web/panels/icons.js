// Small SVG shapes for the panels, so that a state is never carried by colour alone.
// Built with the skeleton's `svg()` helper (no markup parsing).

import { icon, svg } from '../app/dom.js';

/** @param {string} d @param {Record<string, string|number>} [extra] */
const stroke = (d, extra = {}) => svg('path', {
  attrs: { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...extra },
});

/** @param {string} name @param {number} size */
const frame = (name, size) => svg('svg', {
  class: `icon icon-${name}`, attrs: { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
});

/** Warning bell. @param {number} [size] */
export function bellIcon(size = 16) {
  const s = frame('bell', size);
  s.appendChild(stroke('M3.6 11.4h8.8l-1.1-1.6V7a3.3 3.3 0 0 0-6.6 0v2.8Z'));
  s.appendChild(stroke('M6.6 13.4a1.5 1.5 0 0 0 2.8 0'));
  return s;
}

/** An active warning: a triangle with a bar. @param {number} [size] */
export function activeIcon(size = 14) {
  return icon('warn', size);
}

/** A warning whose state is not known: a dashed circle with a question mark. @param {number} [size] */
export function unknownIcon(size = 14) {
  const s = frame('unknown', size);
  s.appendChild(svg('circle', { attrs: { cx: 8, cy: 8, r: 5.8, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-dasharray': '2.4 1.8' } }));
  s.appendChild(stroke('M6.5 6.5a1.6 1.6 0 1 1 2.4 1.4c-.6.4-.9.7-.9 1.3', { 'stroke-width': 1.4 }));
  s.appendChild(svg('circle', { attrs: { cx: 8, cy: 11.3, r: 0.8, fill: 'currentColor' } }));
  return s;
}

/** A warning that is over: a circle with a check. @param {number} [size] */
export function clearedIcon(size = 14) {
  const s = frame('cleared', size);
  s.appendChild(svg('circle', { attrs: { cx: 8, cy: 8, r: 5.8, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 } }));
  s.appendChild(stroke('M5.4 8.2 7.2 10l3.4-3.8', { 'stroke-width': 1.5 }));
  return s;
}

/** A failed device part: an octagon with a cross. @param {number} [size] */
export function faultIcon(size = 14) {
  const s = frame('fault', size);
  s.appendChild(stroke('M5.2 2.2h5.6l3 3v5.6l-3 3H5.2l-3-3V5.2Z', { 'stroke-width': 1.5 }));
  s.appendChild(stroke('M6 6l4 4M10 6l-4 4', { 'stroke-width': 1.5 }));
  return s;
}

/** @param {number} [size] */
export function closeIcon(size = 14) {
  const s = frame('close', size);
  s.appendChild(stroke('M4 4l8 8M12 4l-8 8'));
  return s;
}

/** The icon of a read-state flag of the skeleton (`warn`, `dash`, `dots`). @param {'warn'|'dash'|'dots'|null} name @param {number} [size] */
export function flagIcon(name, size = 12) {
  return name ? icon(name, size) : null;
}
