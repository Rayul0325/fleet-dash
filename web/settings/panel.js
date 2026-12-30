// The settings panel: one modal <dialog> with the sections, updated in place from the view-model.
// Browser only (the model it draws is built and tested in model.js).

import { h, setText } from '../app/dom.js';
import { createAddSection } from './add-view.js';
import { createDevicesList } from './devices-view.js';
import { createAddressesSection, createNotice } from './extras-view.js';
import { setIcon } from './icons.js';
import { createRetentionSection } from './retention-view.js';
import { createRulesSection } from './rules-view.js';
import { uid } from './ui.js';

/**
 * @param {{
 *   ops: ReturnType<typeof import('./ops.js').createOps>,
 *   refresh: () => Promise<void>,
 *   reloadNames: () => Promise<void>,
 *   getModel: () => ReturnType<typeof import('./model.js').buildSettingsModel>,
 *   requestClose: () => void,
 * }} deps
 */
export function createPanel(deps) {
  const titleId = uid('title');
  const devicesTitleId = uid('devtitle');
  const live = h('div', { class: 'fd-set-live', attrs: { role: 'status', 'aria-live': 'polite' } });
  let sayTimer = 0;
  /** Announce a sentence to screen readers (also when it is the same sentence as before). @param {string} text */
  const say = (text) => {
    live.textContent = '';
    clearTimeout(sayTimer);
    sayTimer = window.setTimeout(() => { live.textContent = text; }, 40);
  };

  const title = h('h2', { class: 'fd-set-title', attrs: { id: titleId, tabindex: '-1' }, text: '설정' });
  const roBadge = h('span', { class: 'fd-set-badge', text: '보기 전용' });
  roBadge.hidden = true;
  const closeBtn = h('button', { class: 'fd-set-btn fd-set-btn-icon fd-set-close', attrs: { type: 'button', 'aria-label': '설정 닫기' }, data: { action: 'close' } }, setIcon('close'));
  closeBtn.addEventListener('click', () => deps.requestClose());

  const notice = createNotice(say);
  const devicesTitle = h('h3', { class: 'fd-set-h3', attrs: { id: devicesTitleId, tabindex: '-1' }, text: '기기' });
  const devicesCount = h('span', { class: 'fd-set-count' });
  const list = createDevicesList({
    ops: deps.ops, say, refresh: deps.refresh, getModel: deps.getModel,
    focusList: () => devicesTitle.focus(),
  });
  const devicesSection = h('section', { class: 'fd-set-section', attrs: { 'aria-labelledby': devicesTitleId }, data: { section: 'devices' } },
    h('div', { class: 'fd-set-section-head' }, devicesTitle, devicesCount),
    h('p', { class: 'fd-set-lead', text: '이름·색·순서를 바꾸면 메인 화면의 기기 칩에도 곧바로 반영됩니다.' }),
    list.el);
  const add = createAddSection({
    ops: deps.ops, say, refresh: deps.refresh, reloadNames: deps.reloadNames,
    focusDevice: (id) => list.rows.get(id)?.focusName(),
  });
  const rules = createRulesSection({ ops: deps.ops, say, refresh: deps.refresh });
  const retention = createRetentionSection({ ops: deps.ops, say, refresh: deps.refresh });
  const addresses = createAddressesSection(say);
  const loading = h('p', { class: 'fd-set-empty', text: '본체에서 설정을 불러오는 중입니다…' });

  const body = h('div', { class: 'fd-set-body' }, loading, notice.el, devicesSection, add.el, rules.el, retention.el, addresses.el);
  const dialog = h('dialog', { class: 'fd-set-dialog fd-set-panel', attrs: { 'aria-labelledby': titleId, 'aria-modal': 'true' }, data: { part: 'settings' } },
    h('header', { class: 'fd-set-header' }, h('div', { class: 'fd-set-header-main' }, title, roBadge), closeBtn),
    body, live);

  return {
    dialog,
    title,
    say,
    /** @param {ReturnType<typeof import('./model.js').buildSettingsModel>} model */
    update(model) {
      loading.hidden = model.loaded;
      for (const s of [devicesSection, rules.el, retention.el, addresses.el]) s.hidden = !model.loaded;
      dialog.dataset.readonly = String(model.readOnly);
      roBadge.hidden = !model.readOnly;
      notice.update(model.loaded ? model.notice : null);
      if (!model.loaded) {
        add.el.hidden = true;
        return;
      }
      setText(devicesCount, `${model.devices.length}대`);
      list.update(model.devices);
      add.el.hidden = model.add === null;
      if (model.add) add.update(model.add);
      rules.update(model.rules);
      retention.update(model.retention);
      addresses.update(model.addresses);
    },
    destroy() {
      clearTimeout(sayTimer);
    },
  };
}
