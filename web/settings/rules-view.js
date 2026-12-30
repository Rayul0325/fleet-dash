// "경고 기준": the five rules, with the threshold and the sustain time editable, one save per rule and a way back to
// the contract's values. Nothing else about a rule is shown as editable. Inputs keep what the owner typed
// while the saved values change underneath (a rule changed on another screen).

import { h, setChildren, setText } from '../app/dom.js';
import { RULES, SUSTAIN_MAX_SEC } from './constants.js';
import { describeRule } from './model.js';
import { createMessage, numberField, uid } from './ui.js';
import { validateSustain, validateThreshold } from './validate.js';

/** `85°C · 30초`, `90% · 바로`, `0단계(정상이 아니면 경고) · 바로` @param {typeof RULES[number]} meta */
export function formatDefault(meta) {
  const value = meta.unit === '단계' ? `${meta.threshold}단계(정상이 아니면 경고)` : `${meta.threshold}${meta.unit}`;
  return `${value} · ${meta.sustainSec === 0 ? '바로' : `${meta.sustainSec}초`}`;
}

/**
 * @param {{ops: ReturnType<typeof import('./ops.js').createOps>, say: (text: string) => void, refresh: () => Promise<void>}} ctx
 * @param {typeof RULES[number]} meta
 */
function createRuleRow(ctx, meta) {
  const titleId = uid('ruletitle');
  const defaultsText = `기본값 ${formatDefault(meta)}`;
  const summary = h('p', { class: 'fd-set-rule-summary' });
  const readout = h('p', { class: 'fd-set-rule-readout' });
  const thr = numberField({
    label: '기준값',
    unit: meta.unit === '단계' ? '단계 (0 정상 · 1 주의 · 2 고장)' : meta.unit,
    min: meta.min, max: meta.max,
    inputMode: meta.integer ? 'numeric' : 'decimal',
  });
  const sus = numberField({ label: '지속 시간', unit: '초 (0 = 바로)', min: 0, max: SUSTAIN_MAX_SEC, inputMode: 'numeric' });
  const saveBtn = h('button', { class: 'fd-set-btn fd-set-btn-primary', attrs: { type: 'submit' }, text: '저장' });
  const resetBtn = h('button', { class: 'fd-set-btn', attrs: { type: 'button' }, text: '기본값으로 되돌리기', data: { action: 'reset' } });
  const msg = createMessage();
  const form = h('form', { class: 'fd-set-rule-form', attrs: { novalidate: '' } },
    h('div', { class: 'fd-set-rule-fields' }, thr.el, sus.el),
    h('div', { class: 'fd-set-actions' }, saveBtn, resetBtn));
  const el = h('li', { class: 'fd-set-rule', data: { rule: meta.id }, attrs: { 'aria-labelledby': titleId } },
    h('div', { class: 'fd-set-rule-head' },
      h('h4', { class: 'fd-set-h4', attrs: { id: titleId }, text: meta.title }),
      h('span', { class: 'fd-set-rule-default', text: defaultsText })),
    summary, readout, form, msg.el);

  let dirty = false;
  let saved = /** @type {null|{threshold:number, sustainSec:number}} */ (null);
  let editable = false;
  let busy = false;

  function draftValues() {
    const t = validateThreshold(meta.id, thr.input.value);
    const s = validateSustain(sus.input.value);
    return { t, s };
  }
  function refreshState() {
    const { t, s } = draftValues();
    thr.setError(dirty && !t.ok ? t.message : null);
    sus.setError(dirty && !s.ok ? s.message : null);
    const changed = saved !== null && t.ok && s.ok && (t.value !== saved.threshold || s.value !== saved.sustainSec);
    saveBtn.disabled = busy || !editable || !dirty || !t.ok || !s.ok || !changed;
    resetBtn.disabled = busy || !editable || (saved !== null && saved.threshold === meta.threshold && saved.sustainSec === meta.sustainSec && !dirty);
    // the sentence follows what is typed as long as it is valid; otherwise the saved values
    const use = t.ok && s.ok ? { threshold: t.value, sustainSec: s.value } : saved;
    setText(summary, use ? describeRule(meta, use) : '이 규칙의 값을 불러오지 못했습니다.');
  }
  for (const f of [thr, sus]) {
    f.input.addEventListener('input', () => {
      dirty = true;
      msg.clear();
      refreshState();
    });
    f.input.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !dirty) return;
      e.preventDefault();
      e.stopPropagation();
      dirty = false;
      if (saved) {
        thr.input.value = String(saved.threshold);
        sus.input.value = String(saved.sustainSec);
      }
      refreshState();
    });
  }

  /** @param {Promise<any>} promise */
  async function act(promise, okText) {
    busy = true;
    refreshState();
    const r = await promise;
    busy = false;
    if (!r.ok) {
      if ('invalid' in r) msg.problem(r.invalid);
      else if (r.error.hubOnly) msg.clear();
      else {
        msg.error(r.error);
        if (r.error.reread) ctx.refresh();
      }
      refreshState();
      return;
    }
    dirty = false;
    msg.info(okText);
    ctx.say(`${meta.title}: ${okText}`);
    await ctx.refresh();
    refreshState();
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (saveBtn.disabled) return;
    act(ctx.ops.saveRule(meta.id, thr.input.value, sus.input.value), '저장했습니다.');
  });
  resetBtn.addEventListener('click', () => {
    if (resetBtn.disabled) return;
    act(ctx.ops.resetRule(meta.id), `기본값(${formatDefault(meta)})으로 되돌렸습니다.`);
  });

  return {
    el,
    /** @param {any} rule the model rule */
    update(rule) {
      editable = rule.editable;
      saved = rule.current;
      if (saved) {
        if (!dirty) {
          thr.input.value = String(saved.threshold);
          sus.input.value = String(saved.sustainSec);
        }
        setText(readout, `지금 기준: ${saved.threshold}${meta.unit === '단계' ? '단계' : meta.unit} · 지속 ${saved.sustainSec === 0 ? '바로' : `${saved.sustainSec}초`}`);
      } else setText(readout, '');
      form.hidden = !rule.editable;
      readout.hidden = rule.editable || !saved;
      summary.hidden = false;
      el.classList.toggle('is-readonly', !rule.editable);
      refreshState();
    },
  };
}

/** @param {{ops: any, say: (text: string) => void, refresh: () => Promise<void>}} ctx */
export function createRulesSection(ctx) {
  const titleId = uid('rulestitle');
  const rows = new Map(RULES.map((m) => [m.id, createRuleRow(ctx, m)]));
  const list = h('ul', { class: 'fd-set-rules', attrs: { 'aria-label': '경고 규칙' } });
  setChildren(list, ...[...rows.values()].map((r) => r.el));
  const el = h('section', { class: 'fd-set-section', attrs: { 'aria-labelledby': titleId }, data: { section: 'rules' } },
    h('h3', { class: 'fd-set-h3', attrs: { id: titleId }, text: '경고 기준' }),
    h('p', { class: 'fd-set-lead', text: '경고 규칙은 아래 다섯 가지로 정해져 있고, 기준값과 지속 시간만 바꿀 수 있습니다. 경고는 이 화면에만 표시되고 밖으로 알림을 보내지 않습니다.' }),
    list);
  return {
    el,
    /** @param {any[]} rules */
    update(rules) {
      for (const r of rules) rows.get(r.id)?.update(r);
    },
  };
}
