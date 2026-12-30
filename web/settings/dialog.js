// Modal helpers (browser). A modal is a native <dialog> opened with showModal(): the page behind it is inert,
// Escape closes the top-most one, and on top of that:
//   - Tab and Shift+Tab wrap inside the dialog (focus is trapped),
//   - focus goes back to the element that opened it when it closes,
// Every text reaches the page as a text node (web/app/dom.js); nothing here parses markup.

import { h } from '../app/dom.js';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** @param {HTMLElement} root @returns {HTMLElement[]} the visible, enabled controls inside, in tab order */
export function focusables(root) {
  return /** @type {HTMLElement[]} */ ([...root.querySelectorAll(FOCUSABLE)])
    .filter((el) => !el.hasAttribute('hidden') && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
}

/** @param {HTMLDialogElement} dialog */
function trapTab(dialog) {
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.defaultPrevented) return;
    const list = focusables(dialog);
    if (list.length === 0) {
      e.preventDefault();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = /** @type {HTMLElement|null} */ (document.activeElement);
    const inside = active !== null && dialog.contains(active);
    if (e.shiftKey && (!inside || active === first || active === dialog)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (!inside || active === last)) {
      e.preventDefault();
      first.focus();
    }
  });
}

/**
 * Show a dialog as a modal.
 * @param {HTMLDialogElement} dialog
 * @param {{opener?: HTMLElement|null, initialFocus?: HTMLElement|null, onClosed?: () => void}} [o]
 *   `opener`: gets the focus back on close (default: the element that had focus when this was called).
 * @returns {() => void} close function
 */
export function showModal(dialog, o = {}) {
  const opener = o.opener ?? /** @type {HTMLElement|null} */ (document.activeElement);
  trapTab(dialog);
  document.body.appendChild(dialog);
  dialog.showModal();
  (o.initialFocus ?? focusables(dialog)[0] ?? dialog).focus();
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
    o.onClosed?.();
  }, { once: true });
  return () => {
    if (dialog.open) dialog.close();
  };
}

/**
 * A yes/no question. Resolves `true` only when the owner presses the confirm button; Escape, the cancel button
 * and anything else resolve `false`. The cancel button has the focus first, so a stray Enter never confirms.
 * @param {{title: string, paragraphs: string[], confirmLabel: string, cancelLabel: string, labelId: string, opener?: HTMLElement|null, danger?: boolean}} o
 * @returns {Promise<boolean>}
 */
export function confirmDialog(o) {
  return new Promise((resolve) => {
    let answer = false;
    const cancelBtn = h('button', { class: 'fd-set-btn', attrs: { type: 'button' }, text: o.cancelLabel });
    const confirmBtn = h('button', { class: `fd-set-btn ${o.danger ? 'fd-set-btn-danger' : 'fd-set-btn-primary'}`, attrs: { type: 'button' }, text: o.confirmLabel, data: { confirm: 'yes' } });
    const dialog = h('dialog', { class: 'fd-set-dialog fd-set-confirm', attrs: { 'aria-labelledby': o.labelId, 'aria-modal': 'true' } },
      h('h2', { class: 'fd-set-confirm-title', attrs: { id: o.labelId }, text: o.title }),
      h('div', { class: 'fd-set-confirm-body' }, ...o.paragraphs.map((p) => h('p', { text: p }))),
      h('div', { class: 'fd-set-confirm-actions' }, cancelBtn, confirmBtn));
    cancelBtn.addEventListener('click', () => dialog.close());
    confirmBtn.addEventListener('click', () => {
      answer = true;
      dialog.close();
    });
    showModal(dialog, { opener: o.opener ?? null, initialFocus: cancelBtn, onClosed: () => resolve(answer) });
  });
}
