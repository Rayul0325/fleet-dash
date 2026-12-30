// The saved-view list in the top bar (slot `views`): which views exist, which one is open, whether
// this screen has unsaved changes, and the actions 저장 / 다른 이름으로 저장 / 이름 바꾸기 / 지우기.
// Every name (view names come from people) is put on the page as text only.

import { h, icon, setChildren } from '../app/dom.js';
import { viewSummary } from './model.js';
import { askName, confirmDialog, describeSaveError } from './dialogs.js';
import { showToast } from './toast.js';

let menuCount = 0;

/**
 * @param {{controller:ReturnType<typeof import('./controller.js').createViewController>, store:any}} deps
 * @returns {{el:HTMLElement, destroy():void, close():void}}
 */
export function mountViewsMenu({ controller, store }) {
  const popId = `fv-pop-${++menuCount}`;
  let isOpen = false;
  /** @type {{text:string, code:string}|null} */
  let message = null;
  let listSig = '';

  const trigger = h('button', {
    class: 'fv-trigger',
    attrs: { type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': popId },
  });
  const note = h('p', { class: 'fv-note', attrs: { role: 'status' } });
  const saveBtn = h('button', { class: 'fv-btn fv-btn-primary', attrs: { type: 'button' }, text: '저장' });
  const saveAsBtn = h('button', { class: 'fv-btn', attrs: { type: 'button' }, text: '다른 이름으로 저장' });
  const list = h('ul', { class: 'fv-list' });
  const empty = h('p', { class: 'fv-empty', text: '저장한 보기가 아직 없습니다. 지금 화면을 「다른 이름으로 저장」해 보세요.' });
  const pop = h('div', { class: 'fv-pop', attrs: { id: popId, role: 'group', 'aria-label': '내 보기 목록' } },
    note, h('div', { class: 'fv-actions' }, saveBtn, saveAsBtn), list, empty);
  pop.hidden = true;
  const el = h('div', { class: 'fv-menu', data: { module: 'views' } }, trigger, pop);

  // ---------------------------------------------------------------- drawing

  /** @param {import('./controller.js').ViewStatus} st @returns {string} */
  function badgeText(st) {
    if (!st.open && !st.detached) return '';
    if (st.remoteChanged) return '저장본이 바뀜';
    if (st.dirty || st.detached) return '저장 안 됨';
    return '';
  }

  /** @param {import('./controller.js').ViewStatus} st */
  function drawTrigger(st) {
    const name = st.open?.name ?? null;
    const badge = badgeText(st);
    setChildren(trigger,
      name ? h('span', { class: 'fv-kicker', text: '내 보기' }) : null,
      h('span', { class: 'fv-trigger-name', text: name ?? '내 보기' }),
      badge ? h('span', { class: 'fv-badge', text: badge }) : null,
      icon('chevron', 12));
    trigger.setAttribute('aria-label', `내 보기${name ? `: ${name}` : ''}${badge ? `, ${badge}` : ''}`);
    trigger.title = st.locked ?? (name ? `내 보기 「${name}」 열려 있음` : '저장한 보기 목록');
    trigger.setAttribute('aria-disabled', String(!!st.locked));
    trigger.classList.toggle('is-disabled', !!st.locked);
    trigger.classList.toggle('is-open-view', !!name);
    trigger.classList.toggle('is-dirty', !!badge);
  }

  /** The one sentence that says what state the screen is in. @param {import('./controller.js').ViewStatus} st */
  function stateSentence(st) {
    if (st.remoteChanged) return '이 보기가 다른 화면에서 바뀌었습니다. 저장하면 지금 화면의 내용이 남습니다.';
    if (st.open && st.dirty) return `「${st.open.name}」에서 바뀐 내용이 아직 저장되지 않았습니다.`;
    if (st.detached) return '열어 둔 보기가 다른 화면에서 지워졌습니다. 지금 화면은 저장되지 않은 상태입니다.';
    return '';
  }

  /** @param {import('./controller.js').ViewStatus} st */
  function drawPop(st) {
    const views = store.getState().views;
    const sentence = message?.text ?? stateSentence(st);
    setChildren(note, sentence, message?.code ? h('span', { class: 'fv-code', text: ` 오류 코드: ${message.code}` }) : null);
    note.classList.toggle('is-on', !!sentence);
    note.classList.toggle('is-error', !!message);
    note.setAttribute('role', message ? 'alert' : 'status');

    const canSave = !!st.open && (st.dirty || st.remoteChanged) && !st.writing;
    saveBtn.disabled = !canSave;
    saveBtn.setAttribute('aria-disabled', String(!canSave));
    saveBtn.title = !st.open ? '열어 둔 보기가 없습니다' : canSave ? `지금 화면을 「${st.open.name}」에 저장` : '저장할 변경이 없습니다';
    saveAsBtn.disabled = st.writing;

    const sig = JSON.stringify([views.map((v) => [v.id, v.name, v.mode, v.range, v.updatedAt]), st.open?.id ?? null, st.dirty, st.remoteChanged, st.writing]);
    if (sig === listSig) return;
    listSig = sig;
    const focusKey = pop.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.focusKey : undefined;
    setChildren(list, ...views.map((v) => row(v, st)));
    empty.hidden = views.length > 0;
    if (focusKey) /** @type {HTMLElement|null} */ (list.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`))?.focus();
  }

  /** @param {import('../app/store.js').SavedView} v @param {import('./controller.js').ViewStatus} st */
  function row(v, st) {
    const isCurrent = st.open?.id === v.id;
    const mark = isCurrent ? (st.remoteChanged ? '열려 있음 · 저장본이 바뀜' : st.dirty ? '열려 있음 · 저장 안 됨' : '열려 있음') : '';
    const openBtn = h('button', {
      class: 'fv-open', attrs: { type: 'button', 'aria-current': isCurrent ? 'true' : null }, data: { focusKey: `open:${v.id}` },
      on: { click: () => openView(v) },
    },
    h('span', { class: 'fv-open-name', text: v.name, title: v.name }),
    h('span', { class: 'fv-open-meta', text: mark ? `${viewSummary(v)} · ${mark}` : viewSummary(v) }));
    openBtn.setAttribute('aria-label', `「${v.name}」 열기${mark ? `, ${mark}` : ''}`);
    const renameBtn = h('button', {
      class: 'fv-mini', attrs: { type: 'button', 'aria-label': `「${v.name}」 이름 바꾸기` }, data: { focusKey: `rename:${v.id}` }, text: '이름 바꾸기',
      on: { click: () => renameView(v) },
    });
    const deleteBtn = h('button', {
      class: 'fv-mini fv-mini-danger', attrs: { type: 'button', 'aria-label': `「${v.name}」 지우기` }, data: { focusKey: `delete:${v.id}` }, text: '지우기',
      on: { click: () => deleteView(v) },
    });
    return h('li', { class: `fv-row${isCurrent ? ' is-current' : ''}`, data: { viewId: v.id } }, openBtn, h('div', { class: 'fv-row-actions' }, renameBtn, deleteBtn));
  }

  function draw() {
    const st = controller.status();
    drawTrigger(st);
    if (isOpen) drawPop(st);
  }

  // ---------------------------------------------------------------- open / close

  function placePop() {
    const r = trigger.getBoundingClientRect();
    const width = Math.min(380, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    pop.style.setProperty('--fv-left', `${left}px`);
    pop.style.setProperty('--fv-top', `${r.bottom + 6}px`);
    pop.style.setProperty('--fv-width', `${width}px`);
  }

  function openPop() {
    if (isOpen || controller.status().locked) return;
    isOpen = true;
    message = null;
    listSig = '';
    pop.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    placePop();
    draw();
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange);
  }

  /** @param {boolean} [giveFocus] */
  function closePop(giveFocus = false) {
    if (!isOpen) return;
    isOpen = false;
    pop.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange);
    if (giveFocus) trigger.focus();
  }

  /** @param {Event} e */
  function onOutside(e) {
    if (!el.contains(/** @type {Node} */ (e.target))) closePop();
  }
  function onViewportChange() {
    closePop();
  }

  trigger.addEventListener('click', () => {
    if (isOpen) closePop(true);
    else openPop();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) {
      e.stopPropagation();
      closePop(true);
    }
  });

  // ---------------------------------------------------------------- actions

  /** @param {any} err */
  function fail(err) {
    message = { text: describeSaveError(err), code: typeof err?.code === 'string' ? err.code : '' };
    draw();
  }

  saveBtn.addEventListener('click', async () => {
    message = null;
    try {
      const saved = await controller.save();
      showToast(`「${saved.name}」에 저장했습니다.`);
      closePop(true);
    } catch (err) {
      fail(err);
    }
  });

  saveAsBtn.addEventListener('click', async () => {
    closePop();
    const done = await askName({
      title: '내 보기로 저장', description: '지금 화면(기기·항목·보기 방식·기간·칸 모양과 배치)을 이름을 붙여 저장합니다. 저장한 보기는 다른 화면에서도 보입니다.',
      label: '보기 이름', submitText: '저장', returnFocus: trigger, submit: (name) => controller.saveAs(name),
    });
    if (done) showToast(`「${done.result.name}」으로 저장했습니다.`);
  });

  /** @param {import('../app/store.js').SavedView} v */
  async function openView(v) {
    const st = controller.status();
    if (st.dirty) {
      closePop();
      const ok = await confirmDialog({
        title: `「${v.name}」 보기를 열까요?`, body: '지금 화면에 저장하지 않은 변경이 있습니다. 열면 그 변경은 사라집니다.',
        confirmText: '열기', returnFocus: trigger,
      });
      if (!ok) return;
    }
    try {
      controller.open(v.id);
      closePop(true);
    } catch (err) {
      openPop();
      fail(err);
    }
  }

  /** @param {import('../app/store.js').SavedView} v */
  async function renameView(v) {
    closePop();
    const done = await askName({
      title: '보기 이름 바꾸기', description: '이름만 바뀌고, 저장된 내용은 그대로입니다.', label: '새 이름', value: v.name,
      submitText: '바꾸기', returnFocus: trigger, submit: (name) => controller.rename(v.id, name),
    });
    if (done) showToast(`이름을 「${done.result.name}」(으)로 바꿨습니다.`);
  }

  /** @param {import('../app/store.js').SavedView} v */
  async function deleteView(v) {
    const wasOpen = controller.status().open?.id === v.id;
    closePop();
    const ok = await confirmDialog({
      title: `「${v.name}」 보기를 지울까요?`,
      body: `지운 보기는 되돌릴 수 없고, 다른 화면에서도 사라집니다.${wasOpen ? ' 지금 화면은 그대로 남습니다.' : ''}`,
      confirmText: '지우기', danger: true, returnFocus: trigger,
    });
    if (!ok) return;
    try {
      await controller.remove(v.id);
      showToast(`「${v.name}」 보기를 지웠습니다.`);
    } catch (err) {
      openPop();
      fail(err);
    }
  }

  const off = controller.subscribe(draw);
  draw();

  return {
    el,
    close: () => closePop(),
    destroy() {
      off();
      closePop();
      el.remove();
    },
  };
}
