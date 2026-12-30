// One edit session: drag and resize the tiles on the 12-column grid with the vendored gridstack.
//
// How it stays calm while live data keeps flowing: gridstack does NOT move the real tiles. It runs on
// a transparent layer laid exactly over the screen's hand-made grid; the layer holds one frame per
// tile. While a frame is held (dragging or resizing) the real tiles and their charts are not touched
// at all; when it is let go, the new positions go into the store (`actions.setLayout`) and the screen
// places the tiles there (the screen draws hand-made layouts from `state.tiles.layout`).
//
// Frame geometry equals the screen's CSS grid: gridstack cell = row height + gap, item margin = gap / 2,
// and the layer reaches gap / 2 beyond the grid on every side.
//
// Every label and name is put on the page as text.

import { actions } from '../app/store.js';
import { CHIPS } from '../app/contract.js';
import { getLayout, onTilesChanged } from '../app/extensions.js';
import { h } from '../app/dom.js';
import { layoutForSave } from '../views/model.js';
import { MIN_H, MIN_W, collectLayout, compactBoxes, describeBox, diffItems, keyboardEdit, sameLayout } from './grid-model.js';

let sessionCount = 0;
const SUB_LABEL = { rx: '받기', tx: '보내기' };

/**
 * Load the vendored gridstack once (a classic script that defines `window.GridStack`).
 * @returns {Promise<any>}
 */
export function loadGridStack() {
  const w = /** @type {any} */ (globalThis);
  if (w.GridStack) return Promise.resolve(w.GridStack);
  return new Promise((resolve, reject) => {
    const src = new URL('../vendor/gridstack/gridstack-all.js', import.meta.url).href;
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => (w.GridStack ? resolve(w.GridStack) : reject(new Error('gridstack did not define GridStack')));
    s.onerror = () => reject(new Error('could not load gridstack'));
    document.head.appendChild(s);
  });
}

export class EditSession {
  /**
   * @param {{store:any, GridStack:any, controller:ReturnType<typeof import('../views/controller.js').createViewController>,
   *   screenRoot:HTMLElement, onChange?:()=>void}} deps
   */
  constructor({ store, GridStack, controller, screenRoot, onChange }) {
    this.store = store;
    this.GridStack = GridStack;
    this.controller = controller;
    this.screenRoot = screenRoot;
    this.onChange = onChange ?? (() => {});
    this.id = ++sessionCount;
    /** layout from before editing: null = automatic (restored by `discard`) */
    this.before = null;
    this.touched = false;
    this.holding = false;
    this.applying = false;
    this.destroyed = false;
    this.pendingSync = false;
    this.grid = null;
    /** @type {ResizeObserver|null} */ this.ro = null;
    /** @type {MutationObserver|null} */ this.mo = null;
    /** @type {Array<()=>void>} */ this.cleanups = [];
    this.hintId = `fe-hint-${this.id}`;
    this.live = h('div', { class: 'fe-live', attrs: { role: 'status', 'aria-live': 'polite' } });
    this.hint = h('p', { class: 'fe-sr', attrs: { id: this.hintId }, text: '이 칸을 옮기려면 Alt와 방향키를, 크기를 바꾸려면 Alt와 Shift와 방향키를 누르세요. 맥에서는 Alt가 Option 키입니다.' });
    this.container = h('div', { class: 'grid-stack fe-grid' });
    this.layer = h('div', { class: 'fe-layer', attrs: { 'data-edit-layer': 'true' } }, this.container, this.live, this.hint);
  }

  // ---------------------------------------------------------------- numbers from the page

  /** Row height and gap of the screen's grid, read from the design tokens. */
  metrics() {
    const cs = getComputedStyle(document.documentElement);
    const px = (name, dflt) => {
      const v = Number.parseFloat(cs.getPropertyValue(name));
      return Number.isFinite(v) ? v : dflt;
    };
    return { row: px('--row-h', 72), gap: px('--gap', 12) };
  }

  /** @param {{key:string, deviceId:string|null, chip:string, sub?:string}} t */
  labelOf(t) {
    const chip = CHIPS[t.chip]?.label ?? t.chip;
    const sub = t.sub ? ` ${SUB_LABEL[/** @type {'rx'|'tx'} */ (t.sub)] ?? t.sub}` : '';
    if (t.deviceId === null) return `${chip}${sub} (비교)`;
    const dev = this.store.getState().devices.find((d) => d.id === t.deviceId);
    return `${dev?.displayName ?? t.deviceId} · ${chip}${sub}`;
  }

  // ---------------------------------------------------------------- start

  /** @returns {boolean} false when there is nothing to edit */
  start() {
    const state = this.store.getState();
    const tiles = getLayout().tiles;
    if (tiles.length === 0) return false;
    this.before = state.tiles.layout;
    if (!state.tiles.layout) {
      // the automatic layout becomes a hand-made one, starting from what is on screen now
      this.store.dispatch(actions.setLayout(compactBoxes(getLayout().tiles)));
    }
    const effective = getLayout().tiles;
    this.screenRoot.classList.add('is-editing');
    document.body.appendChild(this.layer);

    const { row, gap } = this.metrics();
    this.grid = this.GridStack.init({
      column: 12,
      cellHeight: row + gap,
      margin: gap / 2,
      float: true,
      animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      acceptWidgets: false,
      removable: false,
      resizable: { handles: 'e,se,s' },
      alwaysShowResizeHandle: true,
      minRow: 1,
    }, this.container);

    this.applying = true;
    this.grid.batchUpdate();
    for (const t of effective) this.addFrame(t);
    this.grid.batchUpdate(false);
    this.applying = false;

    const grid = this.grid;
    grid.on('dragstart resizestart', () => { this.holding = true; });
    grid.on('dragstop resizestop', () => {
      this.holding = false;
      this.commit(true);
      if (this.pendingSync) this.syncFromScreen();
    });
    grid.on('change', () => { if (!this.applying) this.commit(true); });

    this.cleanups.push(onTilesChanged(() => this.syncFromScreen()));
    this.ro = new ResizeObserver(() => this.place());
    this.ro.observe(document.body);
    this.mo = new MutationObserver(() => this.place());
    this.mo.observe(this.screenRoot, { childList: true });
    const onResize = () => this.place();
    window.addEventListener('resize', onResize);
    this.cleanups.push(() => window.removeEventListener('resize', onResize));

    this.place();
    // a hand-made layout from before may overlap: make the layer and the store agree
    this.commit(false);
    return true;
  }

  // ---------------------------------------------------------------- frames

  /** @param {any} t an effective tile of the screen */
  addFrame(t) {
    const label = this.labelOf(t);
    const content = h('div', {
      class: 'grid-stack-item-content fe-frame',
      attrs: { tabindex: 0, role: 'group', 'aria-roledescription': '옮기고 크기를 바꿀 수 있는 칸', 'aria-label': label, 'aria-describedby': this.hintId },
      data: { key: t.key },
    });
    const el = h('div', {
      class: 'grid-stack-item',
      attrs: { 'gs-id': t.key, 'gs-x': t.x, 'gs-y': t.y, 'gs-w': t.w, 'gs-h': t.h, 'gs-min-w': MIN_W, 'gs-min-h': MIN_H },
    }, content);
    this.container.appendChild(el);
    this.grid.makeWidget(el);
    content.addEventListener('keydown', (e) => this.onKey(e, el, label));
    content.addEventListener('focus', () => this.announce(describeBox(label, this.boxOf(el), 'focus')));
    return el;
  }

  /** @param {HTMLElement} el */
  boxOf(el) {
    const n = /** @type {any} */ (el).gridstackNode;
    return { x: n.x, y: n.y, w: n.w, h: n.h };
  }

  /** @param {KeyboardEvent} e @param {HTMLElement} el @param {string} label */
  onKey(e, el, label) {
    const r = keyboardEdit(this.boxOf(el), e);
    if (!r) return;
    e.preventDefault();
    e.stopPropagation();
    this.applying = true;
    this.grid.update(el, r.box);
    this.applying = false;
    this.commit(true);
    this.announce(describeBox(label, this.boxOf(el), r.kind));
  }

  /** @param {string} text */
  announce(text) {
    this.live.textContent = '';
    window.setTimeout(() => { if (!this.destroyed) this.live.textContent = text; }, 30);
  }

  // ---------------------------------------------------------------- layer <-> screen

  /** Lay the layer exactly over the screen's hand-made grid. */
  place() {
    if (this.destroyed) return;
    const grid = this.screenRoot.querySelector('.grid-free');
    if (!grid) {
      this.layer.hidden = true;
      return;
    }
    this.layer.hidden = false;
    const { gap } = this.metrics();
    const r = grid.getBoundingClientRect();
    const half = gap / 2;
    this.layer.style.setProperty('--fe-left', `${r.left + window.scrollX - half}px`);
    this.layer.style.setProperty('--fe-top', `${r.top + window.scrollY - half}px`);
    this.layer.style.setProperty('--fe-width', `${r.width + gap}px`);
    this.layer.style.setProperty('--fe-height', `${r.height + gap}px`);
  }

  /** The screen's tiles changed (selection, remote adoption, our own commit): make the frames match. */
  syncFromScreen() {
    if (this.destroyed || !this.grid) return;
    if (this.holding) {
      this.pendingSync = true;
      return;
    }
    this.pendingSync = false;
    const target = getLayout().tiles;
    const nodes = this.grid.engine.nodes;
    const current = new Map(nodes.map((n) => [n.id, { x: n.x, y: n.y, w: n.w, h: n.h }]));
    const d = diffItems(current, target);
    if (d.add.length || d.remove.length || d.move.length) {
      this.applying = true;
      this.grid.batchUpdate();
      for (const key of d.remove) {
        const n = nodes.find((x) => x.id === key);
        if (n) this.grid.removeWidget(n.el, true, false);
      }
      for (const t of d.move) {
        const n = nodes.find((x) => x.id === t.key);
        if (n) this.grid.update(n.el, { x: t.x, y: t.y, w: t.w, h: t.h });
      }
      for (const t of d.add) this.addFrame(t);
      this.grid.batchUpdate(false);
      this.applying = false;
    }
    queueMicrotask(() => this.place());
    this.onChange();
  }

  /**
   * Put the frames' positions into the store. Tiles of removed devices that are not on screen keep
   * their entries (views/model.js `layoutForSave`).
   * @param {boolean} byPerson a person moved something (not our own tidying)
   */
  commit(byPerson) {
    if (this.destroyed || !this.grid) return;
    const items = this.grid.engine.nodes.map((n) => ({ key: n.id, x: n.x, y: n.y, w: n.w, h: n.h }));
    const st = this.store.getState();
    const layout = layoutForSave({ tiles: items, layout: st.tiles.layout, knownDeviceIds: new Set(st.devices.map((d) => d.id)) });
    const moved = !sameLayout(collectLayout(items), collectLayout(getLayout().tiles));
    if (!sameLayout(layout, st.tiles.layout)) this.store.dispatch(actions.setLayout(layout));
    if (byPerson && moved) this.touched = true;
    this.onChange();
  }

  // ---------------------------------------------------------------- end

  /** Back to the layout from before editing. */
  discard() {
    const now = this.store.getState().tiles.layout;
    if (!sameLayout(now, this.before)) this.store.dispatch(actions.setLayout(this.before));
    this.destroy();
  }

  /** Leave editing and keep the edited layout on screen (as an unsaved change). */
  keep() {
    this.destroy();
  }

  /** The layout to save with: the edited one, or the one from before when nothing was moved. */
  saveOptions() {
    return this.touched ? {} : { layout: this.before };
  }

  /** After a successful save: nothing moved -> the screen goes back to what it had. */
  finishAfterSave() {
    if (!this.touched) {
      const now = this.store.getState().tiles.layout;
      if (!sameLayout(now, this.before)) this.store.dispatch(actions.setLayout(this.before));
    }
    this.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const c of this.cleanups) c();
    this.ro?.disconnect();
    this.mo?.disconnect();
    try {
      this.grid?.destroy(false);
    } catch {
      // the layer is removed right below anyway
    }
    this.layer.remove();
    this.screenRoot.classList.remove('is-editing');
  }
}
