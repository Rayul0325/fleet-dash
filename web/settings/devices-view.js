// The device list of the settings screen (browser): one row per device, updated in place from the model
// (so a name being typed or a focused button survives a status change). A row offers change controls only
// when the model gives it `controls` (the read-only switch is in model.js).

import { h, setChildren, setText } from '../app/dom.js';
import { DISPLAY_NAME_MAX, PALETTE } from './constants.js';
import { confirmDialog } from './dialog.js';
import { setIcon } from './icons.js';
import { createMessage, copyLine, statusBadge, uid } from './ui.js';
import { nameLength, validateDisplayName } from './validate.js';

/**
 * What a row needs from the screen.
 * @typedef {{
 *   ops: ReturnType<typeof import('./ops.js').createOps>,
 *   say: (text: string) => void,
 *   refresh: () => Promise<void>,
 *   getModel: () => ReturnType<typeof import('./model.js').buildSettingsModel>,
 *   focusList: () => void,
 * }} RowContext
 */

/** @param {string} kind @returns {'online'|'connecting'|'away'|'bad'} */
function statusKind(row) {
  if (row.bad) return 'bad';
  if (row.status === 'online') return 'online';
  if (row.status === 'connecting') return 'connecting';
  return 'away';
}

/**
 * @param {RowContext} ctx @param {string} id
 */
export function createDeviceRow(ctx, id) {
  const el = h('li', { class: 'fd-set-row', data: { device: id }, attrs: { tabindex: '-1' } });
  const dot = h('span', { class: 'fd-set-dot', attrs: { 'aria-hidden': 'true' } });
  const nameEl = h('strong', { class: 'fd-set-name' });
  const idEl = h('code', { class: 'fd-set-id' });
  const selfTag = h('span', { class: 'fd-set-tag', text: '본체' });
  const statusHost = h('div', { class: 'fd-set-status-host' });
  const kindEl = h('dd');
  const lastEl = h('dd');
  const helperText = h('span', { class: 'fd-set-helper-text' });
  const helperDetail = h('span', { class: 'fd-set-helper-detail' });
  const helperEl = h('dd', { class: 'fd-set-helper' }, helperText, helperDetail);
  const guidanceEl = h('div', { class: 'fd-set-guidance' });
  guidanceEl.hidden = true;
  const msg = createMessage();
  const editHost = h('div', { class: 'fd-set-edit-host' });

  setChildren(el,
    h('div', { class: 'fd-set-row-head' },
      dot,
      h('div', { class: 'fd-set-names' }, nameEl, idEl, selfTag),
      statusHost),
    h('dl', { class: 'fd-set-facts' },
      h('div', null, h('dt', { text: '종류' }), kindEl),
      h('div', null, h('dt', { text: '마지막 응답' }), lastEl),
      h('div', { class: 'fd-set-fact-helper' }, h('dt', { text: '보조 프로그램' }), helperEl)),
    guidanceEl,
    editHost,
    msg.el);

  /** @type {null|ReturnType<typeof buildEdit>} */
  let edit = null;
  let statusKey = '';
  let guidanceKey = '';
  let current = /** @type {any} */ (null);

  /** @param {import('./errors.js').Explained} e */
  function showError(e) {
    // hub_only: the screen switches to the read-only notice instead of showing a raw error
    if (e.hubOnly) {
      msg.clear();
      return;
    }
    msg.error(e);
    if (e.reread) ctx.refresh();
  }

  function buildEdit() {
    const nameInputId = uid('name');
    const counterId = uid('count');
    const errId = uid('nameerr');
    const nameInput = h('input', { class: 'fd-set-input fd-set-name-input', attrs: { id: nameInputId, type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': `${counterId} ${errId}` } });
    const counter = h('span', { class: 'fd-set-counter', attrs: { id: counterId } });
    const nameErr = h('p', { class: 'fd-set-field-error', attrs: { id: errId } });
    nameErr.hidden = true;
    const saveBtn = h('button', { class: 'fd-set-btn', attrs: { type: 'submit' }, text: '이름 저장' });
    const renameForm = h('form', { class: 'fd-set-rename', attrs: { novalidate: '' } },
      h('label', { class: 'fd-set-label', attrs: { for: nameInputId }, text: '표시 이름' }),
      h('div', { class: 'fd-set-input-row' }, nameInput, saveBtn),
      h('div', { class: 'fd-set-rename-meta' }, counter, nameErr));
    let dirty = false;

    // ---- colour
    const swatchNow = h('span', { class: 'fd-set-swatch', attrs: { 'aria-hidden': 'true' } });
    const colorToggle = h('button', { class: 'fd-set-btn', attrs: { type: 'button', 'aria-expanded': 'false' } }, swatchNow, h('span', { text: '색 바꾸기' }));
    const paletteId = uid('palette');
    const palette = h('div', { class: 'fd-set-palette', attrs: { id: paletteId, role: 'radiogroup' } });
    palette.hidden = true;
    colorToggle.setAttribute('aria-controls', paletteId);
    const swatches = PALETTE.map((p) => {
      const b = h('button', { class: 'fd-set-swatch-btn', attrs: { type: 'button', role: 'radio', 'aria-checked': 'false', 'aria-label': p.name, title: p.name, tabindex: '-1' }, data: { color: p.color } },
        h('span', { class: 'fd-set-swatch-fill', attrs: { 'aria-hidden': 'true' } }, setIcon('check', 14)));
      b.style.setProperty('--c', p.color);
      b.addEventListener('click', () => pickColor(p.color));
      return b;
    });
    setChildren(palette, ...swatches);
    palette.addEventListener('keydown', (e) => {
      const i = swatches.indexOf(/** @type {any} */ (document.activeElement));
      if (i < 0) return;
      let n = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (i + 1) % swatches.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (i - 1 + swatches.length) % swatches.length;
      else if (e.key === 'Home') n = 0;
      else if (e.key === 'End') n = swatches.length - 1;
      else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        togglePalette(false);
        colorToggle.focus();
        return;
      }
      if (n < 0) return;
      e.preventDefault();
      for (const [k, s] of swatches.entries()) s.tabIndex = k === n ? 0 : -1;
      swatches[n].focus();
    });
    function togglePalette(open) {
      palette.hidden = !open;
      colorToggle.setAttribute('aria-expanded', String(open));
      if (open) {
        const checked = swatches.findIndex((s) => s.getAttribute('aria-checked') === 'true');
        const target = checked >= 0 ? checked : 0;
        for (const [k, s] of swatches.entries()) s.tabIndex = k === target ? 0 : -1;
        swatches[target].focus();
      }
    }
    colorToggle.addEventListener('click', () => togglePalette(palette.hidden));

    // ---- move, reinstall, remove
    const upBtn = h('button', { class: 'fd-set-btn fd-set-btn-icon', attrs: { type: 'button' }, data: { move: 'up' } }, setIcon('up'));
    const downBtn = h('button', { class: 'fd-set-btn fd-set-btn-icon', attrs: { type: 'button' }, data: { move: 'down' } }, setIcon('down'));
    const moveGroup = h('div', { class: 'fd-set-move', attrs: { role: 'group' } }, upBtn, downBtn);
    const removeBtn = h('button', { class: 'fd-set-btn fd-set-btn-quiet-danger', attrs: { type: 'button' }, text: '삭제', data: { action: 'remove' } });
    const selfReason = h('p', { class: 'fd-set-note' });
    const reinstallBtn = h('button', { class: 'fd-set-btn fd-set-btn-small', attrs: { type: 'button' }, text: '다시 설치', data: { action: 'reinstall' } });

    const tools = h('div', { class: 'fd-set-tools' }, colorToggle, moveGroup, removeBtn, selfReason);
    const root = h('div', { class: 'fd-set-edit' }, renameForm, tools, palette);

    function validateNow() {
      const v = validateDisplayName(nameInput.value);
      setText(counter, `${nameLength(nameInput.value)} / ${DISPLAY_NAME_MAX}`);
      const unchanged = current && nameInput.value.normalize('NFC').trim() === current.displayName;
      saveBtn.disabled = !dirty || !v.ok || unchanged;
      if (dirty && !v.ok) {
        nameErr.hidden = false;
        nameErr.textContent = v.message;
        nameInput.setAttribute('aria-invalid', 'true');
      } else {
        nameErr.hidden = true;
        nameErr.textContent = '';
        nameInput.setAttribute('aria-invalid', 'false');
      }
    }
    nameInput.addEventListener('input', () => {
      dirty = true;
      msg.clear();
      validateNow();
    });
    nameInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !dirty) return;
      // a half-typed name is thrown away first; the panel stays open
      e.preventDefault();
      e.stopPropagation();
      dirty = false;
      nameInput.value = current?.displayName ?? '';
      validateNow();
    });
    renameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (saveBtn.disabled) return;
      busy(true, '이름을 저장하는 중입니다.');
      const r = await ctx.ops.renameDevice(id, nameInput.value);
      busy(false);
      if (!r.ok) {
        if ('invalid' in r) msg.problem(r.invalid);
        else showError(r.error);
        return;
      }
      dirty = false;
      msg.info('이름을 저장했습니다.');
      ctx.say(`이름을 저장했습니다: ${validateDisplayName(nameInput.value).value ?? ''}`);
      await ctx.refresh();
    });

    async function pickColor(color) {
      busy(true, '색을 바꾸는 중입니다.');
      const r = await ctx.ops.setColor(id, color);
      busy(false);
      if (!r.ok) {
        if ('invalid' in r) msg.problem(r.invalid);
        else showError(r.error);
        return;
      }
      togglePalette(false);
      colorToggle.focus();
      msg.info('색을 바꿨습니다.');
      ctx.say('색을 바꿨습니다.');
      await ctx.refresh();
    }

    /** @param {number} delta */
    async function move(delta) {
      const focusedDir = delta < 0 ? 'up' : 'down';
      busy(true, '순서를 바꾸는 중입니다.');
      const devices = ctx.getModel().devices.map((d) => ({ id: d.id, order: d.order }));
      const r = await ctx.ops.moveDevice(devices, id, delta);
      busy(false);
      if (!r.ok) {
        if ('invalid' in r) msg.problem(r.invalid);
        else showError(r.error);
        return;
      }
      await ctx.refresh();
      const now = ctx.getModel().devices.find((d) => d.id === id);
      if (now) ctx.say(`${now.displayName}을(를) ${now.position}번째로 옮겼습니다.`);
      // the row moved in the list: keep the keyboard on the same kind of button (or the other one at an end)
      const want = focusedDir === 'up' ? upBtn : downBtn;
      (want.disabled ? (focusedDir === 'up' ? downBtn : upBtn) : want).focus();
    }
    upBtn.addEventListener('click', () => move(-1));
    downBtn.addEventListener('click', () => move(1));

    removeBtn.addEventListener('click', async () => {
      const row = ctx.getModel().devices.find((d) => d.id === id);
      if (!row) return;
      const labelId = uid('rmtitle');
      const yes = await confirmDialog({
        title: `‘${row.displayName}’ 기기를 삭제할까요?`,
        paragraphs: row.removeInfo,
        confirmLabel: `‘${row.displayName}’ 삭제`,
        cancelLabel: '취소',
        labelId,
        opener: removeBtn,
        danger: true,
      });
      if (!yes) return;
      busy(true, '삭제하는 중입니다.');
      const r = await ctx.ops.removeDevice(id);
      busy(false);
      if (!r.ok) {
        if ('error' in r) showError(r.error);
        return;
      }
      ctx.say(`‘${row.displayName}’ 기기를 삭제했습니다.`);
      await ctx.refresh();
      ctx.focusList();
    });

    reinstallBtn.addEventListener('click', async () => {
      busy(true, '보조 프로그램을 설치하는 중입니다. 몇 분 걸릴 수 있습니다.');
      const r = await ctx.ops.reinstallHelper(id);
      busy(false);
      if (!r.ok) {
        if ('error' in r) showError(r.error);
        return;
      }
      if (r.data.ok) msg.info(r.data.message);
      else msg.problem(r.data.message);
      ctx.say(r.data.message);
      await ctx.refresh();
    });

    /** @param {boolean} on @param {string} [text] */
    function busy(on, text) {
      root.classList.toggle('is-busy', on);
      for (const b of [saveBtn, colorToggle, upBtn, downBtn, removeBtn, reinstallBtn, ...swatches]) {
        if (on) b.dataset.wasDisabled = String(b.disabled);
        b.disabled = on ? true : b.dataset.wasDisabled === 'true';
      }
      if (on && text) msg.info(text);
      if (!on) {
        // buttons get their real state from the next update; recompute the rename one now
        validateNow();
        if (current) applyControls(current);
      }
    }

    /** @param {any} row */
    function applyControls(row) {
      const c = row.controls;
      if (!c) return;
      upBtn.disabled = !c.move.up;
      downBtn.disabled = !c.move.down;
      upBtn.setAttribute('aria-label', `${row.displayName} 위로 옮기기`);
      downBtn.setAttribute('aria-label', `${row.displayName} 아래로 옮기기`);
      moveGroup.setAttribute('aria-label', `${row.displayName} 순서`);
      // The hub's own device has no remove control at all (not merely hidden): it is taken out of the row.
      if (c.remove.available) { if (!removeBtn.isConnected) tools.insertBefore(removeBtn, selfReason); } else removeBtn.remove();
      removeBtn.setAttribute('aria-label', `${row.displayName} 삭제`);
      selfReason.hidden = c.remove.available;
      setText(selfReason, c.remove.reason ?? '');
      reinstallBtn.setAttribute('aria-label', `${row.displayName} 보조 프로그램 다시 설치`);
      colorToggle.setAttribute('aria-label', `${row.displayName} 색 바꾸기`);
      palette.setAttribute('aria-label', `${row.displayName} 색 고르기`);
      for (const s of swatches) s.setAttribute('aria-checked', String(s.dataset.color === row.color));
      swatchNow.style.setProperty('--c', row.color);
    }

    return {
      root, nameInput, reinstallBtn, upBtn, downBtn,
      isDirty: () => dirty,
      /** @param {any} row */
      update(row) {
        if (!dirty && nameInput.value !== row.displayName) nameInput.value = row.displayName;
        nameInput.setAttribute('aria-label', `${row.displayName}의 표시 이름`);
        validateNow();
        applyControls(row);
      },
    };
  }

  return {
    el,
    id,
    /** @param {any} row the model row @param {number} total */
    update(row) {
      current = row;
      el.style.setProperty('--c', row.color);
      setText(nameEl, row.displayName);
      nameEl.title = row.displayName;
      setText(idEl, row.id);
      selfTag.hidden = !row.local;
      el.dataset.status = row.status;
      el.classList.toggle('is-away', row.away);
      const sk = `${statusKind(row)}|${row.statusLabel}`;
      if (sk !== statusKey) {
        statusKey = sk;
        setChildren(statusHost, statusBadge(statusKind(row), row.statusLabel));
      }
      setText(kindEl, row.kindLabel);
      setText(lastEl, row.lastResponse);
      // helper
      const parts = [row.helper.label];
      setText(helperText, parts.join(''));
      el.dataset.helper = row.helper.state;
      const detail = [];
      if (row.helper.reason) detail.push(row.helper.reason);
      if (row.helper.leftover) detail.push('기기에 예전 보조 프로그램 파일이 남아 있습니다.');
      setText(helperDetail, detail.join(' '));
      helperDetail.hidden = detail.length === 0;
      // sign-in guidance
      const gk = row.guidance ? `${row.id}|${row.reasonCode}` : '';
      if (gk !== guidanceKey) {
        guidanceKey = gk;
        if (row.guidance) {
          setChildren(guidanceEl,
            h('strong', { class: 'fd-set-guidance-title', text: row.guidance.title }),
            h('p', { text: row.guidance.text }),
            row.guidance.command ? copyLine({ label: `${row.displayName} 확인 명령`, text: row.guidance.command }, ctx.say) : null);
        } else setChildren(guidanceEl);
      }
      guidanceEl.hidden = !row.guidance;
      // change controls: only when the model carries them
      if (row.controls) {
        if (!edit) {
          edit = buildEdit();
          setChildren(editHost, edit.root);
        }
        edit.update(row);
        // the reinstall button lives in the helper line
        if (row.controls.reinstall) {
          if (edit.reinstallBtn.parentNode !== helperEl) helperEl.appendChild(edit.reinstallBtn);
        } else edit.reinstallBtn.remove();
      } else if (edit) {
        edit.reinstallBtn.remove();
        setChildren(editHost);
        edit = null;
        msg.clear();
      }
      editHost.hidden = !row.controls;
    },
    focusName() {
      el.focus();
    },
    hasUnsavedName: () => edit?.isDirty() === true,
  };
}

/**
 * The list: keyed rows in the order of the model.
 * @param {RowContext} ctx
 */
export function createDevicesList(ctx) {
  const list = h('ul', { class: 'fd-set-rows', attrs: { 'aria-label': '기기 목록' } });
  const empty = h('p', { class: 'fd-set-empty', text: '등록된 기기가 없습니다.' });
  empty.hidden = true;
  /** @type {Map<string, ReturnType<typeof createDeviceRow>>} */
  const rows = new Map();
  return {
    el: h('div', { class: 'fd-set-list-wrap' }, list, empty),
    rows,
    /** @param {any[]} deviceRows */
    update(deviceRows) {
      const active = /** @type {HTMLElement|null} */ (document.activeElement);
      const ids = new Set(deviceRows.map((d) => d.id));
      for (const [id, r] of [...rows]) {
        if (!ids.has(id)) {
          r.el.remove();
          rows.delete(id);
        }
      }
      let prev = /** @type {Element|null} */ (null);
      for (const d of deviceRows) {
        let r = rows.get(d.id);
        if (!r) {
          r = createDeviceRow(ctx, d.id);
          rows.set(d.id, r);
        }
        const expectedPrev = prev;
        if (r.el.parentNode !== list || r.el.previousElementSibling !== expectedPrev) {
          if (expectedPrev) expectedPrev.after(r.el);
          else list.prepend(r.el);
        }
        prev = r.el;
        r.update(d);
      }
      empty.hidden = deviceRows.length > 0;
      // moving a node can drop keyboard focus: put it back where it was
      if (active && active.isConnected && document.activeElement !== active && !(/** @type {any} */ (active).disabled)) active.focus();
    },
  };
}
