// The screen area: lays tiles out from the selection (layout.js), keeps one TileView per tile key,
// draws the device cards / metric sections around them, and only lets tiles that are on screen
// (and in a visible tab) draw. Layout positions are data; this file turns them into CSS variables.

import { CHIPS } from './contract.js';
import { h, setChildren, setText, toggleClass, icon } from './dom.js';
import { applyTheme } from './theme.js';
import { deviceInk } from './color.js';
import { computeLayout, applySavedLayout, readingOrder } from './layout.js';
import { selectedDevices } from './selection.js';
import { TileView } from './tile.js';
import { classifyValue, deviceNotice } from './classify.js';
import { specSummary } from './format.js';
import { uptimeView } from './uptime.js';
import { specAccessDevices } from './spec-access.js';
import { onTileMarkChanged, openSpecCard, publishLayout } from './extensions.js';

const TICK_MS = 5000;

export class Screen {
  /**
   * @param {any} env
   * @param {HTMLElement} root
   */
  constructor(env, root) {
    this.env = env;
    this.root = root;
    /** @type {Map<string, TileView>} */
    this.tiles = new Map();
    /** @type {Map<string, CardHeader>} */
    this.cards = new Map();
    this.intersecting = new Set();
    /** @type {WeakMap<Element, TileView>} */
    this.byEl = new WeakMap();
    this.io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
        for (const e of entries) {
          const t = this.byEl.get(e.target);
          if (!t) continue;
          if (e.isIntersecting) this.intersecting.add(t);
          else this.intersecting.delete(t);
          this.applyVisibility(t);
        }
      }, { rootMargin: '160px 0px' })
      : null;
    this.mode = 'by-device';
    this.timer = null;
    this.messageEl = h('div', { class: 'screen-message' });
  }

  start() {
    this.env.store.subscribe((state, prev, action) => this.onStore(state, prev, action));
    document.addEventListener('visibilitychange', () => {
      for (const t of this.tiles.values()) this.applyVisibility(t);
    });
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.offMarks = onTileMarkChanged((key) => this.tiles.get(key)?.applyMark());
    this.render();
  }

  /** @private */
  onStore(state, prev, action) {
    switch (action.type) {
      case 'sample/received': {
        const id = action.sample.deviceId;
        for (const t of this.tiles.values()) if (t.visible && t.concerns(id)) t.update();
        break;
      }
      case 'status/changed': {
        const id = action.status.deviceId;
        this.cards.get(id)?.update();
        for (const t of this.tiles.values()) if (t.concerns(id)) (t.visible ? t.update() : null);
        break;
      }
      case 'connection/changed':
      case 'warning/received':
      case 'views/replaced':
        break;
      case 'theme/set':
        // the page must carry the new theme before the chart colours are read (main.js applies it too, but later)
        applyTheme(this.env.store.getState().theme);
        this.env.invalidateColors();
        this.render();
        break;
      default:
        this.render();
    }
  }

  /** @private @param {TileView} t */
  applyVisibility(t) {
    t.setVisible(this.intersecting.has(t) && !document.hidden);
  }

  /** @private */
  tick() {
    if (document.hidden) return;
    for (const c of this.cards.values()) c.update();
    for (const t of this.tiles.values()) t.tick();
  }

  /** Full re-layout from the store. Existing tile views are reused (their charts survive). */
  render() {
    const state = this.env.store.getState();
    const sel = state.selection;
    const devices = selectedDevices(sel, state.devices);
    this.mode = sel.mode;

    if (!state.loaded) return this.showMessage('불러오는 중…');
    if (state.devices.length === 0) return this.showMessage('등록된 기기가 없습니다. 설정에서 기기를 추가해 주세요.');
    if (sel.chips.length === 0) return this.showMessage('보고 싶은 항목을 위에서 골라 주세요.');
    if (devices.length === 0) return this.showMessage('고른 기기가 지금 목록에 없습니다. 기기 칩을 다시 골라 주세요.');

    const layout = computeLayout({ mode: sel.mode, devices, chips: sel.chips, forms: state.tiles.forms });
    const handMade = !!state.tiles.layout;
    /** @type {any[]} */
    const tiles = handMade ? applySavedLayout(layout.tiles, state.tiles.layout) : layout.tiles;
    publishLayout({ layout, tiles, handMade });

    const titleMode = handMade ? (sel.mode === 'compare' ? 'chip' : 'both') : sel.mode === 'by-metric' ? 'device' : sel.mode === 'by-device' ? 'none' : 'chip';
    const wanted = new Set(tiles.map((t) => t.key));
    for (const [key, view] of [...this.tiles]) {
      if (!wanted.has(key)) {
        this.intersecting.delete(view);
        if (this.io) this.io.unobserve(view.el);
        view.destroy();
        this.tiles.delete(key);
      }
    }
    for (const t of tiles) {
      let view = this.tiles.get(t.key);
      if (!view) {
        view = new TileView(this.env, { ...t, titleMode });
        this.tiles.set(t.key, view);
        this.byEl.set(view.el, view);
        this.io?.observe(view.el);
      } else view.setDescriptor({ ...t, titleMode });
    }

    // ---- containers
    const frag = [];
    const used = new Set();
    const place = (view, t, sectionY, headerRows, grid) => {
      const row = handMade ? t.y + 1 : t.y - sectionY - headerRows + 1;
      view.el.style.setProperty('--x', String(t.x + 1));
      view.el.style.setProperty('--w', String(t.w));
      view.el.style.setProperty('--row', String(row));
      view.el.style.setProperty('--h', String(t.h));
      grid.appendChild(view.el);
    };

    if (handMade) {
      const grid = h('div', { class: 'grid grid-free', data: { section: 'free' } });
      for (const t of readingOrder(tiles)) place(/** @type {TileView} */ (this.tiles.get(t.key)), t, 0, 0, grid);
      // no card headers here: one button per device opens its spec card (a hand-made by-device layout)
      const access = specAccessDevices({ mode: sel.mode, handMade, tiles, devices });
      if (access.length) frag.push(this.specRow(access, devices, state.theme));
      frag.push(grid);
    } else {
      for (const s of layout.sections) {
        const grid = h('div', { class: 'grid' });
        for (const t of readingOrder(tiles.filter((x) => x.section === s.id))) place(/** @type {TileView} */ (this.tiles.get(t.key)), t, s.y, s.headerRows, grid);
        if (s.kind === 'device') {
          let card = this.cards.get(/** @type {string} */ (s.deviceId));
          if (!card) {
            card = new CardHeader(this.env, /** @type {string} */ (s.deviceId));
            this.cards.set(/** @type {string} */ (s.deviceId), card);
          }
          used.add(/** @type {string} */ (s.deviceId));
          card.update();
          frag.push(h('section', { class: 'card', data: { deviceCard: /** @type {string} */ (s.deviceId), section: s.id } }, card.el, grid));
        } else if (s.kind === 'metric') {
          frag.push(h('section', { class: 'section', data: { section: s.id } },
            h('h2', { class: 'section-title', text: CHIPS[/** @type {string} */ (s.chip)]?.label ?? '' }), grid));
        } else {
          frag.push(h('section', { class: 'section section-compare', data: { section: s.id } }, grid));
        }
      }
    }
    for (const id of [...this.cards.keys()]) if (!used.has(id)) this.cards.delete(id);
    queueMicrotask(() => { for (const c of this.cards.values()) c.update(); });
    toggleClass(this.root, 'is-hand-made', handMade);
    this.root.dataset.mode = sel.mode;
    setChildren(this.root, ...frag);
    // Sections after a mode change must not keep a stale shared scale.
    for (const t of this.tiles.values()) {
      if (sel.mode !== 'by-metric') t.setSharedMax(null);
      t.update();
      this.applyVisibility(t);
    }
    // IntersectionObserver reports again after re-parenting; nothing more to do here.
  }

  /**
   * The row of spec buttons above a hand-made by-device layout.
   * @private @param {string[]} ids @param {any[]} devices @param {'light'|'dark'} theme
   */
  specRow(ids, devices, theme) {
    const buttons = ids.map((id) => {
      const dev = devices.find((d) => d.id === id);
      const dot = h('span', { class: 'chip-dot' });
      dot.style.setProperty('--c', deviceInk(dev.color, theme));
      const label = `${dev.displayName} 사양 보기`;
      const btn = h('button', {
        class: 'chip spec-open', title: label, attrs: { type: 'button', 'aria-label': label }, data: { device: id },
      }, dot, h('span', { class: 'chip-name', text: dev.displayName }), h('span', { class: 'chip-status', text: '사양' }));
      btn.addEventListener('click', () => openSpecCard(id, btn));
      return btn;
    });
    return h('div', { class: 'spec-row', data: { specRow: '' } }, ...buttons);
  }

  /** @private */
  showMessage(text) {
    setText(this.messageEl, text);
    setChildren(this.root, this.messageEl);
  }

  /** Called by a chart when its own data maximum changed: tiles of one by-metric section share the scale. @param {TileView} tile */
  onChartMax(tile) {
    if (this.mode !== 'by-metric') return;
    const sec = tile.desc.section;
    const group = [...this.tiles.values()].filter((t) => t.desc.section === sec && t.bodyKind === 'line');
    let max = null;
    for (const t of group) {
      const m = t.currentMax();
      if (m !== null && (max === null || m > max)) max = m;
    }
    for (const t of group) t.setSharedMax(max);
  }

  destroy() {
    if (this.timer) clearInterval(this.timer);
    this.offMarks?.();
    for (const t of this.tiles.values()) t.destroy();
    this.tiles.clear();
    this.io?.disconnect();
  }
}

/** Header of a device card (by-device mode): colour, name, status, uptime, spec summary. */
class CardHeader {
  /** @param {any} env @param {string} deviceId */
  constructor(env, deviceId) {
    this.env = env;
    this.id = deviceId;
    this.dot = h('span', { class: 'dev-dot' });
    this.name = h('h2', { class: 'card-name' });
    this.status = h('span', { class: 'card-status' });
    this.uptimeText = h('span', { class: 'up-value' });
    this.uptimeFlag = h('span', { class: 'up-flag' });
    this.uptime = h('span', { class: 'card-uptime' }, this.uptimeText, this.uptimeFlag);
    this.uptime.hidden = true;
    this.spec = h('button', { class: 'card-spec', attrs: { type: 'button' }, on: { click: () => openSpecCard(this.id, this.spec) } });
    this.extra = h('span', { class: 'card-extra', data: { cardSlot: 'warnings' } });
    this.el = h('header', { class: 'card-head' },
      h('div', { class: 'card-head-main' }, this.dot, this.name, this.status, this.extra),
      h('div', { class: 'card-head-sub' }, this.uptime, this.spec));
  }

  update() {
    const state = this.env.store.getState();
    const dev = state.devices.find((d) => d.id === this.id);
    if (!dev) return;
    const now = this.env.clock.now();
    this.dot.style.setProperty('--c', deviceInk(dev.color, state.theme));
    setText(this.name, dev.displayName);
    this.name.title = dev.displayName;
    const n = deviceNotice(dev, now);
    const online = n.kind === 'online';
    this.el.dataset.status = dev.status;
    setChildren(this.status, online ? null : icon(n.kind === 'auth_failed' ? 'warn' : 'ring', 12), n.text);
    this.status.title = n.detail ? `${n.text} · ${n.detail}` : n.text;
    toggleClass(this.status, 'is-bad', n.kind === 'auth_failed');
    const parent = this.el.parentElement;
    if (parent) toggleClass(parent, 'is-offline', n.dim);
    // uptime: same value-state rule as the tiles; not shown at all while the device is away (the notice above says so)
    const up = uptimeView(online, classifyValue(dev, state.latest[dev.id], 'uptime/main/seconds'));
    this.uptime.hidden = up.state === 'hidden';
    toggleClass(this.uptime, 'is-failed', up.state === 'failed');
    setText(this.uptimeText, up.text);
    if (this.uptimeFlag.textContent !== up.flag) setChildren(this.uptimeFlag, up.flag ? icon('warn', 12) : null, up.flag);
    this.uptime.title = up.flag ? '켜진 시간을 이번에 읽지 못했습니다. 보이는 시간은 마지막으로 읽은 값입니다' : '';
    const summary = specSummary(dev.spec);
    setText(this.spec, summary);
    this.spec.title = `${summary} — 눌러서 사양 보기`;
    toggleClass(this.spec, 'is-unknown', summary === '사양 알 수 없음');
  }
}
