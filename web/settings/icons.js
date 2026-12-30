// The few shapes of the settings screen, as inline SVG made with web/app/dom.js (no markup strings).

import { svg } from '../app/dom.js';

/** @param {Array<Record<string,string>>} paths @param {number} size */
function make(paths, size) {
  const s = svg('svg', { attrs: { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' } });
  for (const p of paths) s.appendChild(svg('path', { attrs: { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...p } }));
  return s;
}

/** @param {'sliders'|'close'|'up'|'down'|'check'} name @param {number} [size] */
export function setIcon(name, size = 16) {
  switch (name) {
    case 'sliders': {
      const icon = make([{ d: 'M2 4h12M2 8h12M2 12h12' }], size);
      for (const [cx, cy] of [[10.5, 4], [5, 8], [11, 12]]) {
        icon.appendChild(svg('circle', { attrs: { cx, cy, r: 2, fill: 'currentColor', stroke: 'none' } }));
      }
      return icon;
    }
    case 'close':
      return make([{ d: 'M4 4l8 8M12 4l-8 8' }], size);
    case 'up':
      return make([{ d: 'M8 12.5v-9M4.2 7.2 8 3.5l3.8 3.7' }], size);
    case 'down':
      return make([{ d: 'M8 3.5v9M4.2 8.8 8 12.5l3.8-3.7' }], size);
    case 'check':
      return make([{ d: 'M3.5 8.5l3 3 6-7' }], size);
    default:
      return make([], size);
  }
}
