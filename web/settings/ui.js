// Small building blocks shared by the sections of the settings screen (browser).
// Text from devices and from saved data only ever goes in through web/app/dom.js (text nodes).

import { h, setChildren } from '../app/dom.js';
import { copyText } from './copy.js';

let seq = 0;
/** A unique id for aria wiring. @param {string} prefix */
export function uid(prefix) {
  seq += 1;
  return `fd-set-${prefix}-${seq}`;
}

/**
 * A message area under a control: quiet confirmation, or an explained error (plain sentence, the hub's own
 * message, the code small).
 */
export function createMessage() {
  const el = h('div', { class: 'fd-set-msg', attrs: { 'aria-live': 'polite', role: 'status' } });
  el.hidden = true;
  /** @param {string} kind @param {Array<Node|string>} children */
  const put = (kind, children) => {
    el.dataset.kind = kind;
    el.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    setChildren(el, ...children);
    el.hidden = false;
  };
  return {
    el,
    clear() {
      el.hidden = true;
      setChildren(el);
    },
    /** @param {string} text */
    info(text) {
      put('info', [h('p', { text })]);
    },
    /** @param {string} text */
    problem(text) {
      put('error', [h('p', { text })]);
    },
    /** @param {import('./errors.js').Explained} e */
    error(e) {
      put('error', [
        h('p', { text: e.message }),
        e.hubMessage ? h('p', { class: 'fd-set-msg-hub', text: `본체의 설명: ${e.hubMessage}` }) : null,
        h('p', { class: 'fd-set-msg-code' }, '오류 코드 ', h('code', { text: e.code })),
      ]);
    },
  };
}

/**
 * One line of text the owner may copy: the text (selectable with one click), and a copy button.
 * @param {{label: string, text: string}} line
 * @param {(message: string) => void} say announces to screen readers
 */
export function copyLine(line, say) {
  const code = h('code', { class: 'fd-set-copy-text', attrs: { tabindex: '0', 'aria-label': `${line.label}: ${line.text}` }, text: line.text });
  const btn = h('button', { class: 'fd-set-btn fd-set-btn-small', attrs: { type: 'button', 'aria-label': `${line.label} 복사` }, text: '복사' });
  let timer = 0;
  btn.addEventListener('click', async () => {
    const r = await copyText(line.text, code);
    btn.textContent = r === 'copied' ? '복사했습니다' : '선택했습니다';
    say(r === 'copied' ? `${line.label}을(를) 복사했습니다.` : `${line.label}을(를) 선택했습니다. 복사 단축키를 눌러 주세요.`);
    clearTimeout(timer);
    timer = window.setTimeout(() => { btn.textContent = '복사'; }, 2500);
  });
  code.addEventListener('click', () => {
    const range = document.createRange();
    range.selectNodeContents(code);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  return h('div', { class: 'fd-set-copy' },
    h('span', { class: 'fd-set-copy-label', text: line.label }),
    h('div', { class: 'fd-set-copy-row' }, code, btn));
}

/** A labelled number input with a unit. */
export function numberField({ label, unit, min, max, hint, inputMode = 'decimal' }) {
  const id = uid('num');
  const hintId = uid('hint');
  const input = h('input', { class: 'fd-set-input', attrs: { id, type: 'number', inputmode: inputMode, min, max, step: 'any', 'aria-describedby': hintId } });
  const error = h('p', { class: 'fd-set-field-error', attrs: { id: hintId } });
  error.hidden = true;
  const wrap = h('div', { class: 'fd-set-field' },
    h('label', { class: 'fd-set-label', attrs: { for: id }, text: label }),
    h('div', { class: 'fd-set-input-row' }, input, h('span', { class: 'fd-set-unit', text: unit })),
    hint ? h('p', { class: 'fd-set-hint', text: hint }) : null,
    error);
  return {
    el: wrap,
    input,
    /** @param {string|null} text */
    setError(text) {
      error.hidden = text === null;
      error.textContent = text ?? '';
      input.setAttribute('aria-invalid', text === null ? 'false' : 'true');
    },
  };
}

/** A shape + words status badge (never colour alone). @param {string} kind online|connecting|away|bad @param {string} label */
export function statusBadge(kind, label) {
  return h('span', { class: `fd-set-status fd-set-status-${kind}` }, h('span', { class: 'fd-set-status-shape', attrs: { 'aria-hidden': 'true' } }), h('span', { text: label }));
}
