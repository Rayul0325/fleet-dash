// The top bar: device chips, metric chips, view modes, ranges, connection hint, theme switch.
// The skeleton (rows and slots) is in index.html; this file fills and updates it from the store.
// Chips are created once and updated in place, so keyboard focus survives a state change.

import { CHIPS, CHIP_KEYS, MODES, RANGES } from './contract.js';
import { actions } from './store.js';
import { h, icon, setChildren, setText, toggleClass } from './dom.js';
import { rangeAllowed } from './selection.js';
import { deviceNotice } from './classify.js';
import { openSpecCard } from './extensions.js';
import { deviceInk } from './color.js';

const HOVER_MS = 700;
const LONG_PRESS_MS = 550;

export class TopBar {
  /** @param {any} env @param {{devices:HTMLElement, metrics:HTMLElement, modes:HTMLElement, ranges:HTMLElement, conn:HTMLElement, theme:HTMLElement}} els */
  constructor(env, els) {
    this.env = env;
    this.els = els;
    /** @type {Map<string, {btn:HTMLButtonElement, dot:HTMLElement, name:HTMLElement, status:HTMLElement}>} */
    this.deviceChips = new Map();
    this.allChip = null;
    this.metricChips = new Map();
    this.modeBtns = new Map();
    this.rangeBtns = new Map();
  }

  start() {
    this.buildStatic();
    this.env.store.subscribe((state, prev, action) => {
      if (action.type === 'sample/received') return;
      if (action.type === 'connection/changed') return this.updateConnection(state);
      if (action.type === 'theme/set') {
        this.updateTheme(state);
        this.update(state); // the device dots are drawn for the theme's card colour
        return;
      }
      this.update(state);
    });
    this.update(this.env.store.getState());
    this.updateConnection(this.env.store.getState());
    this.updateTheme(this.env.store.getState());
    setInterval(() => this.updateStatusTexts(), 10_000);
  }

  /** @private */
  buildStatic() {
    const { store } = this.env;
    this.allChip = h('button', { class: 'chip chip-all', attrs: { type: 'button', 'aria-pressed': 'true' }, on: { click: () => store.dispatch(actions.selectAllDevices()) } },
      h('span', { class: 'chip-text', text: '전체' }));
    setChildren(this.els.devices, this.allChip);

    for (const key of CHIP_KEYS) {
      const b = h('button', { class: 'chip', attrs: { type: 'button', 'aria-pressed': 'false' }, data: { chip: key }, on: { click: () => store.dispatch(actions.toggleChip(key)) } },
        h('span', { class: 'chip-text', text: CHIPS[key].label }));
      this.metricChips.set(key, b);
    }
    setChildren(this.els.metrics, ...this.metricChips.values());

    for (const [key, label] of Object.entries(MODES)) {
      const b = h('button', { class: 'seg-btn', attrs: { type: 'button', role: 'radio', 'aria-checked': 'false' }, data: { mode: key }, text: label, on: { click: () => store.dispatch(actions.setMode(key)) } });
      this.modeBtns.set(key, b);
    }
    setChildren(this.els.modes, ...this.modeBtns.values());

    for (const [key, r] of Object.entries(RANGES)) {
      const b = h('button', { class: 'seg-btn', attrs: { type: 'button', role: 'radio', 'aria-checked': 'false' }, data: { range: key }, text: r.label, on: { click: () => store.dispatch(actions.setRange(key)) } });
      this.rangeBtns.set(key, b);
    }
    setChildren(this.els.ranges, ...this.rangeBtns.values());

    this.els.theme.addEventListener('click', () => {
      const next = store.getState().theme === 'dark' ? 'light' : 'dark';
      store.dispatch(actions.setTheme(next));
    });
  }

  /** @private @param {import('./store.js').AppState} state */
  update(state) {
    const sel = state.selection;
    // device chips
    const ids = new Set(state.devices.map((d) => d.id));
    for (const [id, c] of [...this.deviceChips]) {
      if (!ids.has(id)) {
        c.btn.remove();
        this.deviceChips.delete(id);
      }
    }
    const ordered = [...state.devices].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    let prev = /** @type {Element} */ (this.allChip);
    for (const d of ordered) {
      let c = this.deviceChips.get(d.id);
      if (!c) {
        c = this.makeDeviceChip(d.id);
        this.deviceChips.set(d.id, c);
      }
      if (c.btn.previousElementSibling !== prev) prev.after(c.btn);
      prev = c.btn;
      this.updateDeviceChip(c, d, sel, state);
    }
    this.allChip?.setAttribute('aria-pressed', String(sel.deviceIds === 'all'));
    // metric chips
    for (const [key, b] of this.metricChips) b.setAttribute('aria-pressed', String(sel.chips.includes(key)));
    // modes
    for (const [key, b] of this.modeBtns) b.setAttribute('aria-checked', String(sel.mode === key));
    // ranges: longer than the retention are dimmed and cannot be chosen
    for (const [key, b] of this.rangeBtns) {
      const allowed = rangeAllowed(key, state.settings.retentionDays);
      b.setAttribute('aria-checked', String(sel.range === key));
      b.disabled = !allowed;
      b.setAttribute('aria-disabled', String(!allowed));
      b.title = allowed ? '' : `보관 기간(${state.settings.retentionDays}일)보다 길어 고를 수 없습니다`;
      toggleClass(b, 'is-dim', !allowed);
    }
  }

  /** @private @param {string} id */
  makeDeviceChip(id) {
    const dot = h('span', { class: 'chip-dot' });
    const name = h('span', { class: 'chip-name' });
    const status = h('span', { class: 'chip-status' });
    const btn = h('button', { class: 'chip chip-device', attrs: { type: 'button', 'aria-pressed': 'false' }, data: { device: id } }, dot, name, status);
    let hover = null;
    let press = null;
    let swallow = false;
    btn.addEventListener('click', (e) => {
      if (swallow) {
        swallow = false;
        e.preventDefault();
        return;
      }
      this.env.store.dispatch(actions.toggleDevice(id));
    });
    // Spec card: hover (mouse) or long press (touch) opens it in the by-metric and compare layouts.
    const wantsCard = () => this.env.store.getState().selection.mode !== 'by-device';
    btn.addEventListener('mouseenter', () => {
      if (!wantsCard()) return;
      hover = setTimeout(() => openSpecCard(id, btn), HOVER_MS);
    });
    btn.addEventListener('mouseleave', () => hover && clearTimeout(hover));
    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' || !wantsCard()) return;
      press = setTimeout(() => {
        swallow = true;
        openSpecCard(id, btn);
      }, LONG_PRESS_MS);
    });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, () => press && clearTimeout(press));
    return { btn, dot, name, status };
  }

  /** @private */
  updateDeviceChip(c, d, sel, state) {
    const pressed = sel.deviceIds !== 'all' && sel.deviceIds.includes(d.id);
    c.btn.setAttribute('aria-pressed', String(pressed));
    c.dot.style.setProperty('--c', deviceInk(d.color, state.theme));
    setText(c.name, d.displayName);
    const n = deviceNotice(d, this.env.clock.now());
    // Online: a filled dot and no text. Anything else: a hollow ring (shape) and the state in words.
    c.btn.dataset.status = n.kind;
    toggleClass(c.btn, 'is-away', n.kind !== 'online');
    const statusText = n.kind === 'online' ? '' : n.text.split(' · ')[0];
    setText(c.status, statusText);
    c.btn.title = `${d.displayName} — ${n.detail ? `${n.text} · ${n.detail}` : n.text}`;
    c.btn.setAttribute('aria-label', `${d.displayName}, ${n.text}`);
  }

  /** "마지막 응답 N분 전" changes with time: refresh the tooltips of chips that are away. @private */
  updateStatusTexts() {
    const state = this.env.store.getState();
    for (const d of state.devices) {
      const c = this.deviceChips.get(d.id);
      if (c) this.updateDeviceChip(c, d, state.selection, state);
    }
  }

  /** @private */
  updateConnection(state) {
    const down = state.connection === 'disconnected';
    this.els.conn.hidden = !down;
    if (down && !this.els.conn.firstChild) {
      setChildren(this.els.conn, icon('plug', 14), h('span', { text: '본체와 연결이 끊겼습니다' }));
    }
  }

  /** @private */
  updateTheme(state) {
    const dark = state.theme === 'dark';
    setChildren(this.els.theme, icon(dark ? 'sun' : 'moon', 16));
    this.els.theme.setAttribute('aria-label', dark ? '밝은 화면으로 바꾸기' : '어두운 화면으로 바꾸기');
    this.els.theme.title = dark ? '밝은 화면' : '어두운 화면';
  }
}
