// The warning bell, the warning list and the warning marks on cards and tiles (spec 8).
//
// The list is kept here as data (`warnings-model.js`): it starts from the open warnings of
// `/api/state`, follows the live `warning` events, and a fetch of `/api/warnings` fills in the past
// ones every time the list is opened. Everything the owner reads is built with textContent / DOM
// attribute APIs only; device-sent names (volumes, sensors, display names) never become markup.

import { actions } from '../app/store.js';
import { h, setChildren, setText, toggleClass } from '../app/dom.js';
import { findTile, getLayout, getSlot, markedTileKeys, onTilesChanged, setTileMark } from '../app/extensions.js';
import { canonicalChips, selectedDevices } from '../app/selection.js';
import { activeIcon, bellIcon, clearedIcon, closeIcon, unknownIcon } from './icons.js';
import { openLayer, placeNear } from './modal.js';
import {
  MAX_PAST_ROWS, markText, mergeFetched, mergeWarning, normalizeWarning, openByDevice, openSummary, periodSteps, reconcileOpen,
  rowModel, sinceFor, splitWarnings, tileMark, warningChip, warningKey,
} from './warnings-model.js';

/** A live event this recent keeps its warning even if `/api/state` (read a moment earlier) does not list it yet. */
const RECENT_MS = 2500;
const FLASH_MS = 1800;

/**
 * @param {{store:any, api:any, bus:any, clock:{now():number}}} fd
 * @returns {{destroy():void, open(o?:{deviceId?:string, opener?:HTMLElement}):void, getList():readonly any[]}}
 */
export function installWarnings(fd) {
  const { store, api, bus, clock } = fd;

  /** @type {readonly import('./warnings-model.js').Warning[]} */
  let list = reconcileOpen([], store.getState().warnings, new Set());
  /** @type {Map<string, number>} id -> when a live event last changed it */
  const recent = new Map();
  /** ids changed by live events while a fetch is in flight */
  let fetchTouched = new Set();
  let inFlight = false;
  let seq = 0;
  /** @type {{status:'idle'|'loading'|'error'|'done', code?:string}} */
  let fetchState = { status: 'idle' };
  let loadedDays = 0;
  let destroyed = false;
  let scheduled = false;
  let lastTotal = null;

  // ---------------------------------------------------------------- top-bar bell

  const badge = h('span', { class: 'pn-badge', attrs: { 'aria-hidden': 'true' } });
  badge.hidden = true;
  const bell = h('button', { class: 'icon-btn pn-bell', attrs: { type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, data: { panels: 'bell' } },
    bellIcon(16), badge);
  const live = h('span', { class: 'pn-sr', attrs: { role: 'status', 'aria-live': 'polite' } });
  const slot = getSlot('bell');
  const slotBefore = slot ? [...slot.childNodes] : [];
  if (slot) slot.replaceChildren(bell, live);
  bell.addEventListener('click', () => (panel ? panel.close({ restoreFocus: true }) : openPanel({ opener: bell })));

  // ---------------------------------------------------------------- panel

  /** @type {null|{close:(o?:{restoreFocus?:boolean})=>void, el:HTMLElement}} */
  let panel = null;
  /** @type {null|ReturnType<typeof buildPanel>} */
  let ui = null;

  function buildPanel() {
    const title = h('h2', { class: 'pn-panel-title', text: '경고' });
    const count = h('span', { class: 'pn-panel-count' });
    const closeBtn = h('button', { class: 'icon-btn pn-close', attrs: { type: 'button', 'aria-label': '경고 목록 닫기' }, title: '닫기 (Esc)' }, closeIcon(14));
    const head = h('header', { class: 'pn-panel-head' }, title, count, closeBtn);

    const openTitle = h('h3', { class: 'pn-section-title' });
    const openEmpty = h('p', { class: 'pn-empty', text: '지금 진행 중인 경고가 없습니다.' });
    const openUl = h('ul', { class: 'pn-rows', data: { list: 'open' } });
    const pastTitle = h('h3', { class: 'pn-section-title' });
    const pastEmpty = h('p', { class: 'pn-empty' });
    const pastUl = h('ul', { class: 'pn-rows', data: { list: 'past' } });
    const pastCap = h('p', { class: 'pn-empty pn-cap' });
    const status = h('p', { class: 'pn-status', attrs: { role: 'status' } });
    const retry = h('button', { class: 'pn-btn', attrs: { type: 'button' }, text: '다시 시도' });
    const older = h('button', { class: 'pn-btn', attrs: { type: 'button' } });
    const more = h('div', { class: 'pn-more' }, status, retry, older);
    const body = h('div', { class: 'pn-panel-body' }, h('section', { class: 'pn-section' }, openTitle, openEmpty, openUl),
      h('section', { class: 'pn-section' }, pastTitle, pastEmpty, pastUl, pastCap, more));
    const el = h('section', { class: 'pn-panel pn-warnings' }, head, body);
    closeBtn.addEventListener('click', () => panel?.close({ restoreFocus: true }));
    retry.addEventListener('click', () => load(Math.max(loadedDays, periodSteps(store.getState().settings.retentionDays)[0])));
    older.addEventListener('click', () => {
      const steps = periodSteps(store.getState().settings.retentionDays);
      const next = steps.find((d) => d > loadedDays);
      if (next) load(next);
    });
    return { el, count, openTitle, openEmpty, openUl, pastTitle, pastEmpty, pastUl, pastCap, status, retry, older, body, rows: new Map() };
  }

  /** @param {{opener?:HTMLElement|null, deviceId?:string}} [o] */
  function openPanel(o = {}) {
    if (panel) return;
    ui = buildPanel();
    const opener = o.opener ?? bell;
    panel = openLayer({
      el: ui.el, opener, label: '경고 목록', ignoreOutside: [bell],
      initialFocus: ui.el.querySelector('.pn-close'),
      onClose: () => {
        panel = null;
        ui = null;
        bell.setAttribute('aria-expanded', 'false');
      },
    });
    bell.setAttribute('aria-expanded', 'true');
    placeNear(ui.el, bell, { align: 'right' });
    renderPanel();
    load(Math.max(loadedDays, periodSteps(store.getState().settings.retentionDays)[0]));
    if (o.deviceId) {
      const first = ui.el.querySelector(`.pn-row[data-device="${CSS.escape(o.deviceId)}"] .pn-row-btn`);
      if (first) /** @type {HTMLElement} */ (first).focus({ preventScroll: false });
    }
  }

  async function load(days) {
    const token = ++seq;
    inFlight = true;
    fetchTouched = new Set();
    fetchState = { status: 'loading' };
    renderPanel();
    try {
      const body = await api.warnings(sinceFor(clock.now(), days));
      if (destroyed || token !== seq) return;
      list = mergeFetched(list, body, fetchTouched);
      loadedDays = Math.max(loadedDays, days);
      fetchState = { status: 'done' };
    } catch (err) {
      if (destroyed || token !== seq) return;
      fetchState = { status: 'error', code: /** @type {any} */ (err)?.code ?? 'network' };
    } finally {
      if (token === seq) inFlight = false;
    }
    changed();
  }

  // ---------------------------------------------------------------- rendering

  function deviceIdSet() {
    return new Set(store.getState().devices.map((d) => d.id));
  }

  function changed() {
    if (scheduled || destroyed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (destroyed) return;
      renderBell();
      renderPanel();
      applyMarks();
    });
  }

  function renderBell() {
    const sum = openSummary(list, deviceIdSet());
    const total = sum.total;
    badge.hidden = total === 0;
    setText(badge, total > 99 ? '99+' : total === 0 ? '' : String(total));
    toggleClass(badge, 'is-unknown', sum.active === 0 && sum.unknown > 0);
    const words = total === 0 ? '진행 중인 경고 없음'
      : `경고 ${total}건${sum.unknown ? ` (상태 모름 ${sum.unknown}건 포함)` : ''}`;
    bell.setAttribute('aria-label', `경고 목록 열기 · ${words}`);
    bell.title = total === 0 ? '경고 목록' : `${words} — 눌러서 목록 보기`;
    if (lastTotal !== null && lastTotal !== total) setText(live, total === 0 ? '진행 중인 경고가 모두 사라졌습니다' : `진행 중인 경고가 ${total}건이 되었습니다`);
    lastTotal = total;
  }

  function makeRow() {
    const dot = h('span', { class: 'pn-dot' });
    const dev = h('span', { class: 'pn-dev' });
    const gone = h('span', { class: 'pn-gone', text: '삭제된 기기' });
    const stateText = h('span', { class: 'pn-state-text' });
    const state = h('span', { class: 'pn-state' });
    const top = h('span', { class: 'pn-row-top' }, dot, dev, gone, state);
    const title = h('span', { class: 'pn-row-title' });
    const meta = h('span', { class: 'pn-row-meta' });
    const note = h('span', { class: 'pn-row-note' });
    const btn = h('button', { class: 'pn-row-btn', attrs: { type: 'button' } }, top, title, meta, note);
    const li = h('li', { class: 'pn-row' }, btn);
    return { li, btn, dot, dev, gone, state, stateText, title, meta, note, shape: '' };
  }

  /** @param {ReturnType<typeof makeRow>} r @param {ReturnType<typeof rowModel>} m */
  function updateRow(r, m) {
    r.li.dataset.key = m.key;
    r.li.dataset.device = m.deviceId;
    r.li.dataset.state = m.state;
    r.dot.style.setProperty('--c', m.color ?? 'transparent');
    toggleClass(r.dot, 'is-none', m.removed);
    setText(r.dev, m.deviceName);
    r.dev.title = m.deviceName;
    r.gone.hidden = !m.removed;
    if (r.shape !== m.state) {
      r.shape = m.state;
      setChildren(r.state, m.state === 'active' ? activeIcon(13) : m.state === 'unknown' ? unknownIcon(13) : clearedIcon(13), r.stateText);
    }
    setText(r.stateText, m.stateLabel);
    setText(r.title, m.title);
    r.title.title = m.title;
    const bits = [`${m.peakLabel} ${m.peakText}`, m.startText];
    if (m.endText) bits.push(m.endText);
    bits.push(m.durationText);
    setText(r.meta, bits.join(' · '));
    setText(r.note, m.explanation ?? '');
    r.note.hidden = !m.explanation;
    r.btn.disabled = m.removed;
    r.btn.setAttribute('aria-label', `${m.deviceName}: ${m.title}. ${m.stateLabel}. ${m.peakLabel} ${m.peakText}. ${m.startText}. ${m.durationText}${m.removed ? '' : '. 눌러서 화면에서 보기'}`);
  }

  function renderPanel() {
    if (!ui || !panel) return;
    const state = store.getState();
    const byId = new Map(state.devices.map((d) => [d.id, d]));
    const now = clock.now();
    const { open, past } = splitWarnings(list, new Set(byId.keys()));
    const shownPast = past.slice(0, MAX_PAST_ROWS);

    const keep = document.activeElement instanceof HTMLElement ? document.activeElement.closest('.pn-row')?.getAttribute('data-key') ?? null : null;
    const seen = new Set();
    /** @param {HTMLElement} ul @param {import('./warnings-model.js').Warning[]} items */
    const sync = (ul, items) => {
      items.forEach((w, i) => {
        const k = warningKey(w);
        seen.add(k);
        let r = ui?.rows.get(k);
        if (!r) {
          r = makeRow();
          r.btn.addEventListener('click', () => reveal(w.deviceId, w.series));
          ui?.rows.set(k, r);
        }
        updateRow(r, rowModel(w, byId.get(w.deviceId), now));
        if (ul.children[i] !== r.li) ul.insertBefore(r.li, ul.children[i] ?? null);
      });
    };
    sync(ui.openUl, open);
    sync(ui.pastUl, shownPast);
    for (const [k, r] of [...ui.rows]) {
      if (!seen.has(k)) {
        r.li.remove();
        ui.rows.delete(k);
      }
    }
    setText(ui.count, open.length ? `진행 중 ${open.length}건` : '진행 중인 경고 없음');
    setText(ui.openTitle, `진행 중 ${open.length}건`);
    ui.openEmpty.hidden = open.length > 0;
    ui.openUl.hidden = open.length === 0;
    setText(ui.pastTitle, '지난 경고');
    ui.pastUl.hidden = shownPast.length === 0;
    const days = loadedDays || periodSteps(state.settings.retentionDays)[0];
    const canTell = fetchState.status === 'done' || shownPast.length > 0;
    ui.pastEmpty.hidden = shownPast.length > 0 || !canTell;
    setText(ui.pastEmpty, `최근 ${days}일 동안 해소된 경고가 없습니다.`);
    ui.pastCap.hidden = past.length <= MAX_PAST_ROWS;
    setText(ui.pastCap, `오래된 ${past.length - MAX_PAST_ROWS}건은 줄여서 보이지 않습니다. 가장 최근 ${MAX_PAST_ROWS}건만 보여 드립니다.`);

    const steps = periodSteps(state.settings.retentionDays);
    const next = steps.find((d) => d > loadedDays);
    const loading = fetchState.status === 'loading';
    const failed = fetchState.status === 'error';
    if (failed) setText(ui.status, `지난 경고를 불러오지 못했습니다${fetchState.code ? ` (${fetchState.code})` : ''}. 위 목록은 이 화면이 받은 것까지만 보입니다.`);
    else if (loading) setText(ui.status, '지난 경고를 불러오는 중…');
    else if (fetchState.status === 'done') setText(ui.status, next ? `최근 ${days}일 동안의 지난 경고입니다.` : `보관 기간(${days}일) 안의 지난 경고를 모두 보여 드렸습니다.`);
    else setText(ui.status, '');
    ui.retry.hidden = !failed;
    ui.older.hidden = !next || failed;
    ui.older.disabled = loading;
    if (next) setText(ui.older, `더 오래된 경고 불러오기 (${next}일 전까지)`);

    if (keep && !ui.el.contains(document.activeElement)) {
      const again = ui.rows.get(keep);
      if (again && !again.btn.disabled) again.btn.focus({ preventScroll: true });
    }
  }

  // ---------------------------------------------------------------- marks on cards and tiles

  /** @param {HTMLElement} slotEl @param {string} deviceId @param {string} name @param {{total:number, active:number, unknown:number}|undefined} c */
  function renderCardMark(slotEl, deviceId, name, c) {
    let btn = /** @type {HTMLElement|null} */ (slotEl.querySelector('.pn-card-mark'));
    if (!c) {
      btn?.remove();
      return;
    }
    const mt = markText(c);
    if (!btn) {
      btn = h('button', { class: 'pn-card-mark', attrs: { type: 'button', 'aria-haspopup': 'dialog' } });
      const b = btn;
      btn.addEventListener('click', () => (panel ? panel.close({ restoreFocus: false }) : openPanel({ opener: b, deviceId })));
      slotEl.appendChild(btn);
    }
    const sig = `${mt.shape}|${mt.text}`;
    if (btn.dataset.sig !== sig) {
      btn.dataset.sig = sig;
      btn.dataset.shape = mt.shape;
      setChildren(btn, mt.shape === 'active' ? activeIcon(13) : unknownIcon(13), h('span', { class: 'pn-mark-text', text: mt.text }));
    }
    btn.title = `${mt.title} — 눌러서 목록 보기`;
    btn.setAttribute('aria-label', `${name}: ${mt.title}. 눌러서 경고 목록 보기`);
  }

  /** One mark node per tile key, kept and updated in place; the skeleton puts it into the tile (`setTileMark`). @type {Map<string, HTMLElement>} */
  const tileNodes = new Map();

  /** @param {string} key @param {{total:number, active:number, unknown:number}|null} c */
  function renderTileMark(key, c) {
    if (!c) {
      // only take back a mark this module put there: the registry holds one mark per key, and another module may own it
      if (tileNodes.has(key)) {
        setTileMark(key, null);
        tileNodes.delete(key);
      }
      return;
    }
    const mt = markText(c);
    let mark = tileNodes.get(key);
    if (!mark) {
      mark = h('span', { class: 'pn-tile-mark' });
      tileNodes.set(key, mark);
    }
    const sig = `${mt.shape}|${mt.text}`;
    if (mark.dataset.sig !== sig) {
      mark.dataset.sig = sig;
      mark.dataset.shape = mt.shape;
      setChildren(mark, mt.shape === 'active' ? activeIcon(12) : unknownIcon(12), h('span', { class: 'pn-mark-text', text: mt.text }));
    }
    mark.title = mt.title;
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', mt.title);
    setTileMark(key, { node: mark, shape: mt.shape });
  }

  function applyMarks() {
    const screenEl = document.getElementById('screen');
    if (!screenEl) return;
    const state = store.getState();
    const ids = deviceIdSet();
    const perDevice = openByDevice(list, ids);
    const names = new Map(state.devices.map((d) => [d.id, d.displayName]));
    for (const card of screenEl.querySelectorAll('[data-device-card]')) {
      const id = /** @type {HTMLElement} */ (card).dataset.deviceCard ?? '';
      const slotEl = /** @type {HTMLElement|null} */ (card.querySelector('[data-card-slot="warnings"]'));
      if (slotEl) renderCardMark(slotEl, id, names.get(id) ?? id, perDevice.get(id));
    }
    const selected = new Set(selectedDevices(state.selection, state.devices).map((d) => d.id));
    const keys = new Set(getLayout().tiles.map((t) => t.key));
    for (const key of keys) renderTileMark(key, tileMark(key, list, selected));
    // marks of tiles that left the screen are dropped (the registry would keep them otherwise)
    for (const key of markedTileKeys()) if (!keys.has(key) && tileNodes.has(key)) renderTileMark(key, null);
  }

  // ---------------------------------------------------------------- choosing a row

  /** @param {string} deviceId @param {string} series */
  function findTarget(deviceId, series) {
    const chip = warningChip(series);
    return (chip ? findTile(`${deviceId}:${chip}`) ?? findTile(`*:${chip}`) : null)
      ?? /** @type {HTMLElement|null} */ (document.querySelector(`[data-device-card="${CSS.escape(deviceId)}"]`));
  }

  /** @param {string} deviceId @param {string} series */
  async function reveal(deviceId, series) {
    panel?.close({ restoreFocus: false });
    let target = findTarget(deviceId, series);
    if (!target) {
      // the device or the metric is not on this screen: add it to the selection, then look again
      const st = store.getState();
      const sel = st.selection;
      const chip = warningChip(series);
      const deviceIds = sel.deviceIds !== 'all' && !sel.deviceIds.includes(deviceId) ? [...sel.deviceIds, deviceId] : sel.deviceIds;
      const chips = chip && !sel.chips.includes(chip) ? canonicalChips([...sel.chips, chip]) : sel.chips;
      if (deviceIds !== sel.deviceIds || chips !== sel.chips) store.dispatch(actions.selectionSet({ ...sel, deviceIds, chips }));
      for (let i = 0; i < 20 && !target; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (destroyed) return;
        target = findTarget(deviceId, series);
      }
    }
    if (!target) return;
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    target.classList.add('pn-flash');
    const t = target;
    setTimeout(() => t.classList.remove('pn-flash'), FLASH_MS);
  }

  // ---------------------------------------------------------------- wiring

  const offBus = bus.on('warning', (data) => {
    const w = normalizeWarning(data);
    if (!w) return;
    const k = warningKey(w);
    recent.set(k, Date.now());
    if (inFlight) fetchTouched.add(k);
    const next = mergeWarning(list, w);
    if (next !== list) {
      list = next;
      changed();
    }
  });
  const offStore = store.subscribe((state, prev, action) => {
    if (action.type === 'state/loaded') {
      const now = Date.now();
      for (const [k, t] of recent) if (now - t > RECENT_MS) recent.delete(k);
      list = reconcileOpen(list, state.warnings, new Set(recent.keys()));
      changed();
    } else if (state.devices !== prev.devices || state.selection !== prev.selection) {
      changed();
    }
  });
  const screenEl = document.getElementById('screen');
  // cards are drawn by the skeleton into #screen: their warning slot is filled after every redraw
  const observer = screenEl && typeof MutationObserver === 'function' ? new MutationObserver(() => changed()) : null;
  if (screenEl && observer) observer.observe(screenEl, { childList: true });
  const offTiles = onTilesChanged(() => changed());
  changed();

  return {
    getList: () => list,
    open: (o = {}) => openPanel(o),
    destroy() {
      destroyed = true;
      offBus();
      offStore();
      offTiles();
      observer?.disconnect();
      panel?.close({ restoreFocus: false });
      if (slot) slot.replaceChildren(...slotBefore);
      for (const key of [...tileNodes.keys()]) renderTileMark(key, null);
      for (const el of document.querySelectorAll('.pn-card-mark')) el.remove();
    },
  };
}
