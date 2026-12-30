// Two small dialogs on the native <dialog> element: it traps the keyboard focus inside while open
// (everything behind it is inert), closes with Escape, and we give the focus back to what opened it.
//
//  askName(...)    a name field; the caller's `submit(name)` does the work and may throw: its message
//                  is shown next to the field and the dialog stays open with the typed name.
//  confirmDialog() a question with two buttons (the safe one has the focus).

import { h } from '../app/dom.js';
import { nameProblem, cleanName } from './model.js';

let counter = 0;
const nextId = (p) => `${p}-${++counter}`;

/** The plain sentence for a failed save. `duplicate_name` gets our own wording, the rest is the hub's. @param {any} err */
export function describeSaveError(err) {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'duplicate_name') return '같은 이름의 보기가 이미 있습니다. 다른 이름을 입력해 주세요.';
  const msg = typeof err?.message === 'string' && err.message ? err.message : '저장하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
  return msg;
}

/** @param {HTMLElement|null|undefined} el */
function giveFocusBack(el) {
  if (el && el.isConnected && typeof el.focus === 'function') el.focus();
}

/**
 * @template T
 * @param {{title:string, description?:string, label?:string, value?:string, submitText?:string, returnFocus?:HTMLElement|null,
 *   submit:(name:string)=>Promise<T>}} o
 * @returns {Promise<{result:T}|null>} null when it was cancelled
 */
export function askName(o) {
  return new Promise((resolve) => {
    const opener = o.returnFocus ?? /** @type {HTMLElement|null} */ (document.activeElement);
    const titleId = nextId('fv-title');
    const descId = nextId('fv-desc');
    const inputId = nextId('fv-name');
    const errId = nextId('fv-err');

    const input = h('input', {
      class: 'fv-input',
      attrs: { id: inputId, type: 'text', name: 'view-name', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': `${descId} ${errId}`, 'aria-invalid': 'false' },
    });
    input.value = o.value ?? '';
    const error = h('p', { class: 'fv-field-error', attrs: { id: errId, role: 'alert' } });
    const code = h('span', { class: 'fv-code' });
    const submitBtn = h('button', { class: 'fv-btn fv-btn-primary', attrs: { type: 'submit' }, text: o.submitText ?? '저장' });
    const cancelBtn = h('button', { class: 'fv-btn', attrs: { type: 'button' }, text: '취소' });
    const form = h('form', { class: 'fv-form', attrs: { method: 'dialog', novalidate: true } },
      h('h2', { class: 'fv-dialog-title', attrs: { id: titleId }, text: o.title }),
      o.description ? h('p', { class: 'fv-dialog-text', attrs: { id: descId }, text: o.description }) : h('p', { class: 'fv-dialog-text', attrs: { id: descId }, text: '' }),
      h('label', { class: 'fv-label', attrs: { for: inputId }, text: o.label ?? '이름' }),
      input,
      h('div', { class: 'fv-field-note' }, error, code),
      h('div', { class: 'fv-dialog-actions' }, cancelBtn, submitBtn));
    const dlg = h('dialog', { class: 'fv-dialog', attrs: { 'aria-labelledby': titleId, 'aria-describedby': descId } }, form);

    let done = false;
    let busy = false;
    /** @param {{result:T}|null} value */
    const finish = (value) => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      giveFocusBack(opener);
      resolve(value);
    };
    const showError = (text, errCode) => {
      error.textContent = text;
      code.textContent = errCode ? `오류 코드: ${errCode}` : '';
      input.setAttribute('aria-invalid', text ? 'true' : 'false');
    };

    input.addEventListener('input', () => {
      if (error.textContent) showError('', '');
    });
    cancelBtn.addEventListener('click', () => finish(null));
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault(); // Escape: close through finish so the focus goes back
      if (!busy) finish(null);
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      const problem = nameProblem(input.value);
      if (problem) {
        showError(problem, '');
        input.focus();
        return;
      }
      busy = true;
      submitBtn.disabled = true;
      dlg.setAttribute('aria-busy', 'true');
      try {
        const result = await o.submit(cleanName(input.value));
        busy = false;
        finish({ result });
      } catch (err) {
        busy = false;
        submitBtn.disabled = false;
        dlg.removeAttribute('aria-busy');
        showError(describeSaveError(err), typeof /** @type {any} */ (err)?.code === 'string' ? /** @type {any} */ (err).code : '');
        input.focus();
        input.select();
      }
    });

    document.body.appendChild(dlg);
    dlg.showModal();
    input.focus();
    input.select();
  });
}

/**
 * @param {{title:string, body?:string, confirmText:string, cancelText?:string, danger?:boolean, returnFocus?:HTMLElement|null}} o
 * @returns {Promise<boolean>}
 */
export function confirmDialog(o) {
  return new Promise((resolve) => {
    const opener = o.returnFocus ?? /** @type {HTMLElement|null} */ (document.activeElement);
    const titleId = nextId('fv-title');
    const descId = nextId('fv-desc');
    const okBtn = h('button', { class: `fv-btn ${o.danger ? 'fv-btn-danger' : 'fv-btn-primary'}`, attrs: { type: 'button' }, text: o.confirmText });
    const cancelBtn = h('button', { class: 'fv-btn', attrs: { type: 'button' }, text: o.cancelText ?? '취소' });
    const dlg = h('dialog', { class: 'fv-dialog', attrs: { role: 'alertdialog', 'aria-labelledby': titleId, 'aria-describedby': descId } },
      h('div', { class: 'fv-form' },
        h('h2', { class: 'fv-dialog-title', attrs: { id: titleId }, text: o.title }),
        h('p', { class: 'fv-dialog-text', attrs: { id: descId }, text: o.body ?? '' }),
        h('div', { class: 'fv-dialog-actions' }, cancelBtn, okBtn)));
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (dlg.open) dlg.close();
      dlg.remove();
      giveFocusBack(opener);
      resolve(value);
    };
    okBtn.addEventListener('click', () => finish(true));
    cancelBtn.addEventListener('click', () => finish(false));
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      finish(false);
    });
    document.body.appendChild(dlg);
    dlg.showModal();
    cancelBtn.focus(); // the safe answer holds the focus
  });
}
