// Edit mode ("편집", spec 7.5, 7.6): the button in the top-bar slot `edit`, the editor over the
// screen (editor.js) and the two ways out: `내 보기로 저장` or `버리기`.
//
//   import { install } from '/edit/index.js';
//   const uninstall = install(window.fleetDash);
//
// Loads its own stylesheets (`/edit/edit.css`, `/views/views.css`, the vendored gridstack css) and the
// vendored gridstack script on first use; nothing has to be added to index.html. It uses the saved-view
// controller of `/views/` (shared with the views menu) for saving, and does not need the menu installed.
// On a phone (640px and below) there is no edit entry at all.

import { getSlot, getLayout, onTilesChanged } from '../app/extensions.js';
import { h } from '../app/dom.js';
import { ensureStylesheet, PHONE_QUERY } from '../views/assets.js';
import { acquireController } from '../views/registry.js';
import { askName, describeSaveError } from '../views/dialogs.js';
import { showToast, clearToast } from '../views/toast.js';
import { EditSession, loadGridStack } from './editor.js';

/**
 * @param {{store:any, api:any}} fleetDash the object `window.fleetDash`
 * @returns {() => void} uninstall
 */
export function install(fleetDash) {
  const slot = getSlot('edit');
  const screenRoot = document.getElementById('screen');
  if (!slot || !screenRoot) throw new Error('the page has no `edit` slot or no #screen');
  for (const css of ['../vendor/gridstack/gridstack.min.css', '../views/views.css', './edit.css']) {
    ensureStylesheet(new URL(css, import.meta.url).href);
  }
  const { controller, release } = acquireController(fleetDash);
  const placeholder = [...slot.childNodes];
  const phone = window.matchMedia(PHONE_QUERY);

  /** @type {EditSession|null} */
  let session = null;
  let starting = false;
  let saving = false;
  /** @type {(()=>void)|null} */
  let unlock = null;
  let disposed = false;

  const toggle = h('button', { class: 'fv-btn fe-toggle', attrs: { type: 'button', 'aria-pressed': 'false' }, text: '편집' });
  const stateLabel = h('span', { class: 'fe-state', text: '편집 중' });
  const saveBtn = h('button', { class: 'fv-btn fv-btn-primary', attrs: { type: 'button' }, text: '내 보기로 저장' });
  const discardBtn = h('button', { class: 'fv-btn', attrs: { type: 'button' }, text: '버리기' });
  const bar = h('div', { class: 'fe-bar', attrs: { role: 'group', 'aria-label': '편집 중' } }, stateLabel, saveBtn, discardBtn);
  const error = h('p', { class: 'fe-error', attrs: { role: 'alert' } });
  const banner = h('div', { class: 'fe-banner', attrs: { role: 'region', 'aria-label': '편집 안내' } },
    h('p', { class: 'fe-banner-text', text: '칸을 끌어 옮기고, 오른쪽 아래 모서리를 끌어 크기를 바꿉니다. 키보드로는 칸을 고른 뒤 Alt(맥은 Option)+방향키로 옮기고, Alt+Shift+방향키로 크기를 바꿉니다. 끝나면 「내 보기로 저장」이나 「버리기」를 눌러 주세요.' }),
    error);

  // ---------------------------------------------------------------- the slot

  function hasTiles() {
    return getLayout().tiles.length > 0;
  }

  function drawIdle() {
    if (phone.matches) {
      slot.replaceChildren(); // spec 7.6: no drag editing on a phone, the entry is absent
      return;
    }
    const can = hasTiles() && !controller.status().writing;
    toggle.disabled = !can || starting;
    toggle.setAttribute('aria-disabled', String(toggle.disabled));
    toggle.title = hasTiles() ? '칸을 끌어 옮기고 크기를 바꿉니다' : '편집할 칸이 없습니다';
    slot.replaceChildren(toggle);
  }

  function drawEditing() {
    slot.replaceChildren(bar);
    saveBtn.disabled = saving;
    discardBtn.disabled = saving;
    const open = controller.status().open;
    saveBtn.title = open ? `「${open.name}」에 저장하고 편집을 마칩니다` : '이름을 붙여 저장하고 편집을 마칩니다';
  }

  function draw() {
    if (disposed) return;
    if (session) drawEditing();
    else drawIdle();
  }

  function setError(text) {
    error.textContent = text;
    error.classList.toggle('is-on', !!text);
  }

  // ---------------------------------------------------------------- enter and leave

  async function enter() {
    if (session || starting || phone.matches) return;
    starting = true;
    draw();
    try {
      const GridStack = await loadGridStack();
      const s = new EditSession({ store: fleetDash.store, GridStack, controller, screenRoot, onChange: () => {} });
      if (!s.start()) {
        s.destroy();
        return;
      }
      session = s;
      unlock = controller.lock('편집 중에는 다른 보기를 열 수 없습니다. 편집을 마친 뒤에 열어 주세요.');
      screenRoot.before(banner);
      setError('');
      draw();
      s.layer.querySelector('.fe-frame')?.focus({ preventScroll: true });
    } catch (err) {
      showToast('편집을 시작하지 못했습니다. 화면을 새로 고친 뒤 다시 시도해 주세요.');
      console.error('edit mode could not start', err);
    } finally {
      starting = false;
      draw();
    }
  }

  function leave() {
    unlock?.();
    unlock = null;
    banner.remove();
    session = null;
    setError('');
    draw();
    toggle.focus();
  }

  discardBtn.addEventListener('click', () => {
    if (!session || saving) return;
    session.discard();
    leave();
    showToast('편집한 내용을 버리고 이전 배치로 돌렸습니다.');
  });

  saveBtn.addEventListener('click', async () => {
    if (!session || saving) return;
    const s = session;
    saving = true;
    setError('');
    draw();
    try {
      const open = controller.status().open;
      if (open) {
        const saved = await controller.save(s.saveOptions());
        s.finishAfterSave();
        leave();
        showToast(`「${saved.name}」에 저장했습니다.`);
      } else {
        const done = await askName({
          title: '내 보기로 저장', description: '편집한 배치를 포함해 지금 화면을 이름을 붙여 저장합니다. 저장한 보기는 다른 화면에서도 보입니다.',
          label: '보기 이름', submitText: '저장', returnFocus: saveBtn, submit: (name) => controller.saveAs(name, s.saveOptions()),
        });
        if (done) {
          s.finishAfterSave();
          leave();
          showToast(`「${done.result.name}」으로 저장했습니다.`);
        }
      }
    } catch (err) {
      setError(describeSaveError(err));
    } finally {
      saving = false;
      draw();
    }
  });

  toggle.addEventListener('click', enter);

  // ---------------------------------------------------------------- follow the page

  /** A phone-sized screen: drag editing is not offered. An edit that is still open ends and keeps its layout as an unsaved change. */
  function onPhone() {
    if (phone.matches && session) {
      session.keep();
      leave();
      showToast('화면이 좁아져 편집을 마쳤습니다. 바꾼 배치는 저장되지 않은 상태로 남아 있습니다.');
    }
    draw();
  }
  phone.addEventListener('change', onPhone);
  const offTiles = onTilesChanged(() => { if (!session) drawIdle(); });
  const offStatus = controller.subscribe(() => { if (!session) drawIdle(); });
  draw();

  return function uninstall() {
    disposed = true;
    phone.removeEventListener('change', onPhone);
    offTiles();
    offStatus();
    if (session) {
      session.discard();
      unlock?.();
      banner.remove();
      session = null;
    }
    slot.replaceChildren(...placeholder);
    release();
    clearToast();
  };
}
