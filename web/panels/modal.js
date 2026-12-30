// One floating layer at a time (the warning list or a spec card): focus moves into it and is trapped
// there, Escape closes it, a press outside closes it, and focus returns to the opener when it was
// closed from inside (Escape, the close button). Only DOM calls; nothing is parsed as markup.

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** @type {{el:HTMLElement, close:(o?:{restoreFocus?:boolean})=>void}|null} */
let current = null;

/** @param {HTMLElement} root @returns {HTMLElement[]} */
function focusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((e) => {
    const el = /** @type {HTMLElement} */ (e);
    return !el.hidden && el.getClientRects().length > 0;
  }).map((e) => /** @type {HTMLElement} */ (e));
}

/** Is a layer open right now? */
export function isLayerOpen() {
  return current !== null;
}

/** Close whatever layer is open (no focus change). */
export function closeLayer() {
  current?.close({ restoreFocus: false });
}

/**
 * Open a layer. The element is put at the end of `document.body`.
 * @param {{el:HTMLElement, opener:HTMLElement|null, label:string, modal?:boolean, ignoreOutside?:(HTMLElement|null)[],
 *   initialFocus?:HTMLElement|null, onClose?:()=>void}} o
 * @returns {{close:(o?:{restoreFocus?:boolean})=>void, el:HTMLElement}}
 */
export function openLayer(o) {
  current?.close({ restoreFocus: false });
  const { el, opener } = o;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', o.label);
  el.tabIndex = -1;
  document.body.appendChild(el);
  let closed = false;

  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      layer.close({ restoreFocus: true });
      return;
    }
    if (e.key !== 'Tab') return;
    const list = focusables(el);
    if (list.length === 0) {
      e.preventDefault();
      el.focus();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (!el.contains(active) || active === el) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };
  /** @param {PointerEvent} e */
  const onOutside = (e) => {
    const t = /** @type {Node} */ (e.target);
    if (el.contains(t)) return;
    if ((o.ignoreOutside ?? []).some((x) => x && x.contains(t))) return;
    layer.close({ restoreFocus: false });
  };
  /** Focus that leaves the layer by other means (a script, a screen reader) is brought back. @param {FocusEvent} e */
  const onFocusIn = (e) => {
    if (o.modal === false) return;
    const t = /** @type {Node} */ (e.target);
    if (!el.contains(t)) (focusables(el)[0] ?? el).focus();
  };

  const layer = {
    el,
    /** @param {{restoreFocus?:boolean}} [opt] */
    close(opt = {}) {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('focusin', onFocusIn, true);
      el.remove();
      if (current === layer) current = null;
      if (opt.restoreFocus && opener && opener.isConnected) opener.focus();
      o.onClose?.();
    },
  };
  current = layer;
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('focusin', onFocusIn, true);
  (o.initialFocus ?? focusables(el)[0] ?? el).focus();
  return layer;
}

/**
 * Put a floating element next to an anchor (CSS variables; the phone stylesheet may ignore them).
 * @param {HTMLElement} el @param {HTMLElement} anchor @param {{align?:'left'|'right', gap?:number}} [o]
 */
export function placeNear(el, anchor, o = {}) {
  const r = anchor.getBoundingClientRect();
  const gap = o.gap ?? 8;
  el.style.setProperty('--pn-top', `${Math.round(r.bottom + gap)}px`);
  if (o.align === 'right') {
    el.style.setProperty('--pn-right', `${Math.max(8, Math.round(window.innerWidth - r.right))}px`);
    el.style.removeProperty('--pn-left');
  } else {
    const width = el.getBoundingClientRect().width || 360;
    el.style.setProperty('--pn-left', `${Math.max(8, Math.min(Math.round(r.left), Math.round(window.innerWidth - width - 8)))}px`);
    el.style.removeProperty('--pn-right');
  }
}
