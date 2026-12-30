// Tiny DOM helpers. Every string that comes from a device or from saved data (names, specs, view
// names) must reach the page through these helpers: text goes in as a text node / `textContent`,
// attribute values go in through `setAttribute`. There is no markup parsing anywhere in the screen
// (`text-safety.test.js` fails when one of the markup-parsing APIs appears in the source).

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * @typedef {{class?:string, text?:string, attrs?:Record<string, string|number|boolean|null|undefined>,
 *   data?:Record<string,string>, style?:Record<string,string|number>, on?:Record<string, (e:any)=>void>,
 *   title?:string}} Props
 */

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {Props|null} [props] @param {...(Node|string|null|undefined|false)} children
 * @returns {HTMLElementTagNameMap[K]}
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  apply(el, props);
  append(el, children);
  return el;
}

/**
 * SVG element (created in the SVG namespace).
 * @param {string} tag @param {Props|null} [props] @param {...(Node|string|null|undefined|false)} children
 * @returns {SVGElement}
 */
export function svg(tag, props, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  apply(el, props);
  append(el, children);
  return /** @type {SVGElement} */ (el);
}

/** @param {Element} el @param {Props|null|undefined} props */
function apply(el, props) {
  if (!props) return;
  if (props.class) el.setAttribute('class', props.class);
  if (props.text !== undefined) el.textContent = props.text;
  if (props.title !== undefined) el.setAttribute('title', props.title);
  if (props.attrs) {
    for (const [k, v] of Object.entries(props.attrs)) {
      if (v === null || v === undefined || v === false) continue;
      el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  if (props.data) for (const [k, v] of Object.entries(props.data)) /** @type {HTMLElement} */ (el).dataset[k] = String(v);
  if (props.style) {
    for (const [k, v] of Object.entries(props.style)) /** @type {HTMLElement} */ (el).style.setProperty(k, String(v));
  }
  if (props.on) for (const [k, fn] of Object.entries(props.on)) el.addEventListener(k, fn);
}

/** @param {Element} el @param {Array<Node|string|null|undefined|false>} children */
function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
}

/** Remove all children. @param {Element} el */
export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/**
 * Replace children of `el`.
 * @param {Element} el @param {...(Node|string|null|undefined|false)} children
 */
export function setChildren(el, ...children) {
  clear(el);
  append(el, children);
}

/** Set text only when it changed (avoids needless layout). @param {Element} el @param {string} text */
export function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/** @param {Element} el @param {string} name @param {boolean} on */
export function toggleClass(el, name, on) {
  el.classList.toggle(name, !!on);
}

// ---------------------------------------------------------------- icons (small SVG shapes, so states are not colour-only)

/**
 * @param {'warn'|'ring'|'dash'|'dots'|'chevron'|'sun'|'moon'|'plug'} name
 * @param {number} [size]
 */
export function icon(name, size = 14) {
  const s = svg('svg', { class: `icon icon-${name}`, attrs: { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' } });
  const line = (attrs) => s.appendChild(svg('path', { attrs: { fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...attrs } }));
  switch (name) {
    case 'warn': // triangle with a bar
      line({ d: 'M8 2.2 14.4 13.4H1.6Z' });
      line({ d: 'M8 6.4v3.2' });
      s.appendChild(svg('circle', { attrs: { cx: 8, cy: 11.6, r: 0.9, fill: 'currentColor' } }));
      break;
    case 'ring': // hollow circle: not answering
      s.appendChild(svg('circle', { attrs: { cx: 8, cy: 8, r: 5, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6 } }));
      break;
    case 'dash': // not measurable
      line({ d: 'M3.5 8h9' });
      break;
    case 'dots': // never connected
      for (const x of [3.5, 8, 12.5]) s.appendChild(svg('circle', { attrs: { cx: x, cy: 8, r: 1.2, fill: 'currentColor' } }));
      break;
    case 'chevron':
      line({ d: 'M4 6.2 8 10l4-3.8' });
      break;
    case 'sun':
      s.appendChild(svg('circle', { attrs: { cx: 8, cy: 8, r: 2.8, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 } }));
      line({ d: 'M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1' });
      break;
    case 'moon':
      line({ d: 'M12.8 9.6A5.2 5.2 0 0 1 6.4 3.2a5.2 5.2 0 1 0 6.4 6.4Z' });
      break;
    case 'plug':
      line({ d: 'M5.5 2v3M10.5 2v3M4 5h8v2.2a4 4 0 0 1-8 0ZM8 11.2V14' });
      break;
    default:
      break;
  }
  return s;
}
