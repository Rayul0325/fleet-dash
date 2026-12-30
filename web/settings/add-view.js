// "기기 추가": the owner picks one of the connection names the hub offers (`GET /api/host-names`). There is no
// free-text entry. Shown only when the model carries `add` (hub machine).

import { h, setChildren, setText } from '../app/dom.js';
import { createMessage, uid } from './ui.js';

/**
 * @param {{
 *   ops: ReturnType<typeof import('./ops.js').createOps>,
 *   say: (text: string) => void,
 *   refresh: () => Promise<void>,
 *   reloadNames: () => Promise<void>,
 *   focusDevice: (id: string) => void,
 * }} ctx
 */
export function createAddSection(ctx) {
  const titleId = uid('addtitle');
  const selectId = uid('addselect');
  const hintId = uid('addhint');
  const select = h('select', { class: 'fd-set-select', attrs: { id: selectId, 'aria-describedby': hintId } });
  const addBtn = h('button', { class: 'fd-set-btn fd-set-btn-primary', attrs: { type: 'submit', disabled: '' }, text: '추가' });
  const reloadBtn = h('button', { class: 'fd-set-btn', attrs: { type: 'button' }, text: '목록 새로 고침' });
  const form = h('form', { class: 'fd-set-add-form', attrs: { novalidate: '' } },
    h('label', { class: 'fd-set-label', attrs: { for: selectId }, text: '추가할 접속 이름' }),
    h('div', { class: 'fd-set-input-row' }, select, addBtn),
    h('p', { class: 'fd-set-hint', attrs: { id: hintId }, data: { part: 'removed-hint' } }));
  const hint = /** @type {HTMLElement} */ (form.querySelector(`#${hintId}`));
  const emptyBox = h('div', { class: 'fd-set-empty-box' },
    h('p', { text: '지금 추가할 수 있는 접속 이름이 없습니다.' }),
    h('p', { text: '새 기기는 먼저 맥 스튜디오의 SSH 설정에 이름을 넣어야 이 목록에 나타납니다. 이름을 넣은 뒤 아래 버튼으로 목록을 새로 고쳐 주세요.' }));
  const loading = h('p', { class: 'fd-set-hint', text: '접속 이름 목록을 불러오는 중입니다…' });
  const loadError = h('p', { class: 'fd-set-field-error', text: '접속 이름 목록을 불러오지 못했습니다. 아래 버튼으로 다시 시도해 주세요.' });
  const msg = createMessage();
  const el = h('section', { class: 'fd-set-section fd-set-add', attrs: { 'aria-labelledby': titleId }, data: { section: 'add' } },
    h('h3', { class: 'fd-set-h3', attrs: { id: titleId }, text: '기기 추가' }),
    h('p', { class: 'fd-set-lead', text: '맥 스튜디오의 SSH 설정에 있는 이름 중에서 골라 추가합니다. 추가한 기기는 곧바로 연결을 시도하고, 연결되지 않아도 목록에 남아 ‘응답 없음’으로 보입니다.' }),
    loading, loadError, emptyBox, form,
    h('div', { class: 'fd-set-actions' }, reloadBtn),
    msg.el);

  let busy = false;
  let namesKey = '';

  function syncButton() {
    addBtn.disabled = busy || select.value === '';
    const opt = select.selectedOptions[0];
    const removed = opt?.dataset.removed === 'true';
    hint.hidden = !removed;
    setText(hint, removed ? '예전에 삭제한 기기입니다. 다시 추가하면 이름·색·남아 있는 기록이 그대로 돌아옵니다.' : '');
  }
  select.addEventListener('change', () => {
    msg.clear();
    syncButton();
  });

  reloadBtn.addEventListener('click', async () => {
    reloadBtn.disabled = true;
    msg.clear();
    await ctx.reloadNames();
    reloadBtn.disabled = false;
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = select.value;
    if (!id || busy) return;
    busy = true;
    syncButton();
    msg.info('추가하는 중입니다.');
    const r = await ctx.ops.addDevice(id);
    busy = false;
    syncButton();
    if (!r.ok) {
      if ('error' in r) {
        if (r.error.hubOnly) msg.clear();
        else msg.error(r.error);
        if (r.error.reread) await ctx.reloadNames();
      }
      return;
    }
    const text = `‘${id}’ 기기를 추가했습니다. 지금 연결 중이며, 아래 목록에서 상태를 바로 볼 수 있습니다.`;
    msg.info(text);
    ctx.say(text);
    await ctx.refresh();
    await ctx.reloadNames();
    ctx.focusDevice(id);
  });

  return {
    el,
    /** @param {{status:string, names:Array<{name:string, removed:boolean}>, empty:boolean}} add */
    update(add) {
      loading.hidden = add.status !== 'loading' && add.status !== 'idle';
      loadError.hidden = add.status !== 'error';
      emptyBox.hidden = !add.empty;
      form.hidden = !(add.status === 'ready' && !add.empty);
      const key = add.names.map((n) => `${n.name}:${n.removed}`).join('|');
      if (key !== namesKey) {
        namesKey = key;
        const keep = select.value;
        const first = h('option', { attrs: { value: '' }, text: '접속 이름을 고르세요' });
        const opts = add.names.map((n) => h('option', {
          attrs: { value: n.name }, data: { removed: String(n.removed) },
          text: n.removed ? `${n.name} — 예전에 삭제한 기기` : n.name,
        }));
        setChildren(select, first, ...opts);
        if (keep && add.names.some((n) => n.name === keep)) select.value = keep;
        syncButton();
      }
    },
  };
}
