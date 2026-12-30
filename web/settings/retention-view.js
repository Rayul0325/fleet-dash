// "기록 보관 기간": the number of days history is kept. Raising applies at once. Lowering first shows what would
// be erased (from the hub's `confirm_required` answer) and waits for a button that says what it does; cancelling
// changes nothing. The sequence itself is retention-flow.js; this file draws it.

import { h, setChildren, setText } from '../app/dom.js';
import { RETENTION_MAX, RETENTION_MIN } from './constants.js';
import { createRetentionFlow, previewText } from './retention-flow.js';
import { createMessage, numberField, uid } from './ui.js';
import { validateRetention } from './validate.js';

/**
 * @param {{ops: ReturnType<typeof import('./ops.js').createOps>, say: (text: string) => void, refresh: () => Promise<void>}} ctx
 */
export function createRetentionSection(ctx) {
  const titleId = uid('rettitle');
  const previewTitleId = uid('retpreview');
  const field = numberField({ label: '보관 기간', unit: `일 (${RETENTION_MIN}~${RETENTION_MAX})`, min: RETENTION_MIN, max: RETENTION_MAX, inputMode: 'numeric' });
  const applyBtn = h('button', { class: 'fd-set-btn fd-set-btn-primary', attrs: { type: 'submit', disabled: '' }, text: '보관 기간 바꾸기' });
  const readout = h('p', { class: 'fd-set-rule-readout' });
  const form = h('form', { class: 'fd-set-retention-form', attrs: { novalidate: '' } }, field.el, h('div', { class: 'fd-set-actions' }, applyBtn));
  const previewTitle = h('strong', { class: 'fd-set-preview-title', attrs: { id: previewTitleId, tabindex: '-1' } });
  const previewLines = h('div', { class: 'fd-set-preview-lines' });
  const confirmBtn = h('button', { class: 'fd-set-btn fd-set-btn-danger', attrs: { type: 'button' }, data: { action: 'confirm-erase' } });
  const cancelBtn = h('button', { class: 'fd-set-btn', attrs: { type: 'button' }, data: { action: 'cancel-erase' } });
  const preview = h('div', { class: 'fd-set-preview', attrs: { role: 'group', 'aria-labelledby': previewTitleId }, data: { part: 'preview' } },
    previewTitle, previewLines, h('div', { class: 'fd-set-actions' }, cancelBtn, confirmBtn));
  preview.hidden = true;
  const msg = createMessage();
  const el = h('section', { class: 'fd-set-section', attrs: { 'aria-labelledby': titleId }, data: { section: 'retention' } },
    h('h3', { class: 'fd-set-h3', attrs: { id: titleId }, text: '기록 보관 기간' }),
    h('p', { class: 'fd-set-lead', text: '측정 기록을 며칠 동안 남겨 둘지 정합니다. 늘리면 바로 적용됩니다. 줄이면 지워질 기록을 먼저 보여 드리고, 확인한 뒤에만 지웁니다.' }),
    readout, form, preview, msg.el);

  let savedDays = /** @type {number|null} */ (null);
  let editable = false;
  let dirty = false;

  const flow = createRetentionFlow({
    request: (body) => ctx.ops.putRetention(body),
    onChange: (s) => render(s),
  });

  /** @param {import('./retention-flow.js').FlowState} s */
  function render(s) {
    const applying = s.phase === 'applying';
    const showPreview = s.phase === 'preview' || (applying && s.preview !== null);
    preview.hidden = !showPreview;
    form.hidden = showPreview || !editable;
    field.input.disabled = applying;
    if (s.preview && s.days !== null) {
      const t = previewText(s.preview, s.days);
      setText(previewTitle, t.headline);
      setChildren(previewLines, ...t.lines.map((l) => h('p', { text: l })));
      setText(confirmBtn, t.confirmLabel);
      setText(cancelBtn, t.cancelLabel);
    }
    confirmBtn.disabled = applying;
    cancelBtn.disabled = applying;
    if (applying) msg.info('바꾸는 중입니다.');
    else if (s.phase === 'error' && s.error) {
      if (s.error.hubOnly) msg.clear();
      else msg.error(s.error);
    }
    if (s.phase === 'idle' && s.invalid) field.setError(s.invalid);
    syncApply(applying);
  }

  /** @param {boolean} [applying] */
  function syncApply(applying = flow.state.phase === 'applying') {
    const v = validateRetention(field.input.value);
    applyBtn.disabled = applying || !editable || !dirty || !v.ok || v.value === savedDays;
  }

  field.input.addEventListener('input', () => {
    dirty = true;
    msg.clear();
    const v = validateRetention(field.input.value);
    field.setError(v.ok ? null : v.message);
    syncApply();
  });
  field.input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !dirty) return;
    // a half-typed number is thrown away first; the panel stays open
    e.preventDefault();
    e.stopPropagation();
    dirty = false;
    field.input.value = String(savedDays ?? '');
    field.setError(null);
    syncApply();
  });

  function cancelPreview() {
    flow.cancel();
    dirty = false;
    field.input.value = String(savedDays ?? '');
    field.setError(null);
    const text = '취소했습니다. 보관 기간은 바뀌지 않았습니다.';
    msg.info(text);
    ctx.say(text);
    syncApply();
    field.input.focus();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (applyBtn.disabled) return;
    msg.clear();
    const s = await flow.submit(field.input.value);
    if (s.phase === 'preview') {
      previewTitle.focus();
      ctx.say('지워질 기록을 확인하는 단계입니다. 아래에서 확인하거나 취소해 주세요.');
    } else if (s.phase === 'applied') {
      dirty = false;
      const text = `보관 기간을 ${s.applied?.retentionDays}일로 바꿨습니다.`;
      flow.reset();
      await ctx.refresh();
      msg.info(text);
      ctx.say(text);
    }
  });
  confirmBtn.addEventListener('click', async () => {
    const s = await flow.confirm();
    if (s.phase === 'applied') {
      dirty = false;
      const text = `보관 기간을 ${s.applied?.retentionDays}일로 바꾸고 오래된 기록을 지웠습니다.`;
      flow.reset();
      await ctx.refresh();
      msg.info(text);
      ctx.say(text);
      field.input.focus();
    }
  });
  cancelBtn.addEventListener('click', cancelPreview);
  preview.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || flow.state.phase !== 'preview') return;
    e.preventDefault();
    e.stopPropagation();
    cancelPreview();
  });

  return {
    el,
    flow,
    /** @param {{days:number, editable:boolean}} model */
    update(model) {
      savedDays = model.days;
      editable = model.editable;
      setText(readout, `지금 보관 기간: ${model.days}일`);
      if (!dirty && flow.state.phase !== 'preview') field.input.value = String(model.days);
      if (flow.state.phase === 'preview' && !editable) flow.cancel();
      render(flow.state);
    },
  };
}
