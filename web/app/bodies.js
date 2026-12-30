// The non-chart forms of a tile: meter rows, big number with a small chart, per-core bars, and
// the extra readouts. DOM only; every string goes in through textContent (dom.js).

import { LIVE_WINDOW_MS, RANGES } from './contract.js';
import { h, svg, setChildren, setText, toggleClass, icon } from './dom.js';
import { formatWithUnit, niceMax, splitValue } from './format.js';
import { barFraction, displayState, legendFlag } from './legend.js';
import { LineData } from './line-data.js';
import { sparkPaths } from './spark.js';

/**
 * @typedef {{id:string, label:string, color:string, variant?:number, unit:string,
 *   value:import('./tile-model.js').LineValue, detail?:string, deviceName?:string, away?:{text:string}|null}} MeterRow
 * @typedef {{id:string, label:string, text:string, state:string}} ExtraItem
 */

/** Set the state classes that make the value states look different. @param {Element} el @param {string} state */
export function applyStateClasses(el, state) {
  toggleClass(el, 'is-failed', state === 'failed');
  toggleClass(el, 'is-unsupported', state === 'unsupported' || state === 'never' || state === 'kind');
  toggleClass(el, 'is-pending', state === 'pending');
}

/** The small flag (shape + words) of a value state. @param {HTMLElement} el @param {import('./tile-model.js').LineValue} value @param {number} now @param {{text:string}|null} [away] */
export function renderFlag(el, value, now, away = null) {
  const f = legendFlag(value, now, away);
  if (!f.flagText) {
    if (el.firstChild) setChildren(el);
    el.removeAttribute('title');
    return;
  }
  el.title = f.flagTitle ?? '';
  if (el.textContent !== f.flagText) setChildren(el, f.icon ? icon(f.icon, 12) : null, f.flagText);
}

// ---------------------------------------------------------------- meter

export class MeterBody {
  constructor() {
    this.el = h('div', { class: 'meter-body' });
    this.sig = '';
    /** @type {Map<string, any>} */
    this.rows = new Map();
  }

  /** @param {{rows:MeterRow[], now:number, emptyText?:string}} m */
  update(m) {
    const sig = m.rows.map((r) => `${r.id}|${r.label}|${r.color}`).join('\n');
    if (sig !== this.sig) {
      this.sig = sig;
      this.rows.clear();
      const els = m.rows.map((r) => {
        const label = h('span', { class: 'm-label', text: r.label, title: r.label });
        const fill = h('span', { class: 'm-fill', style: { '--c': r.color } });
        const track = h('span', { class: 'm-track' }, fill);
        const value = h('span', { class: 'm-value' });
        const flag = h('span', { class: 'm-flag' });
        const detail = h('span', { class: 'm-detail' });
        const row = h('div', { class: 'meter-row' }, label, track, value, h('div', { class: 'm-sub' }, flag, detail));
        this.rows.set(r.id, { row, fill, value, flag, detail });
        return row;
      });
      setChildren(this.el, ...els);
    }
    // One scale for rows that are not percentages (e.g. rates): the largest current value.
    const nonPct = m.rows.filter((r) => r.unit !== '%' && r.value.value !== null).map((r) => /** @type {number} */ (r.value.value));
    const scale = nonPct.length ? niceMax(Math.max(...nonPct), m.rows.find((r) => r.unit !== '%')?.unit ?? '') : 1;
    for (const r of m.rows) {
      const e = this.rows.get(r.id);
      if (!e) continue;
      const v = r.value.value;
      const max = r.unit === '%' ? 100 : r.unit === '°C' ? Math.max(100, scale) : scale;
      applyStateClasses(e.row, displayState(r.value, r.away));
      toggleClass(e.row, 'is-away', !!r.away);
      const frac = barFraction(v, max);
      toggleClass(e.row, 'is-barless', frac === null); // no number: no bar (a real 0 keeps its stub)
      e.fill.style.setProperty('--v', String(frac ?? 0));
      setText(e.value, v === null ? '' : formatWithUnit(r.unit, v));
      renderFlag(e.flag, r.value, m.now, r.away);
      setText(e.detail, r.detail ?? '');
    }
  }

  destroy() {}
}

// ---------------------------------------------------------------- big number

export class NumberBody {
  /** @param {any} env @param {{tileKey:string}} opts */
  constructor(env, opts) {
    this.env = env;
    this.opts = opts;
    this.num = h('span', { class: 'big-num' });
    this.unit = h('span', { class: 'big-unit' });
    this.label = h('span', { class: 'big-label' });
    this.flag = h('span', { class: 'big-flag' });
    this.head = h('div', { class: 'big-head' }, h('div', { class: 'big-line' }, this.num, this.unit), this.label, this.flag);
    this.sparkSvg = svg('svg', { class: 'spark', attrs: { viewBox: '0 0 100 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' } });
    this.sparkWrap = h('div', { class: 'spark-wrap' }, this.sparkSvg);
    this.others = h('ul', { class: 'big-others' });
    this.el = h('div', { class: 'number-body' }, this.head, this.sparkWrap, this.others);
    this.data = new LineData(env, () => this.draw());
    this.item = null;
    this.range = 'live';
    this.visible = false;
    this.otherSig = '';
    /** @type {Map<string, any>} */
    this.otherEls = new Map();
  }

  /**
   * @param {{primary:import('./chart-body.js').LineItem, others:MeterRow[], range:string, now:number}} m
   */
  update(m) {
    this.item = m.primary;
    this.range = m.range;
    const p = m.primary;
    applyStateClasses(this.head, p.value.state);
    if (p.value.value === null) {
      setText(this.num, '—');
      setText(this.unit, '');
    } else {
      const s = splitValue(p.unit, p.value.value);
      setText(this.num, s.num);
      setText(this.unit, s.unit);
    }
    setText(this.label, p.label);
    renderFlag(this.flag, p.value, m.now);
    this.sparkSvg.style.setProperty('--c', p.color);
    this.data.configure({ range: m.range, items: [{ id: p.id, deviceId: p.deviceId, names: p.names, agg: p.agg, failing: p.failing }] });
    this.updateOthers(m.others, m.now);
    this.draw();
  }

  /** @private */
  updateOthers(others, now) {
    const sig = others.map((o) => `${o.id}|${o.label}`).join('\n');
    if (sig !== this.otherSig) {
      this.otherSig = sig;
      this.otherEls.clear();
      setChildren(this.others, ...others.map((o) => {
        const value = h('span', { class: 'bo-value' });
        const flag = h('span', { class: 'bo-flag' });
        const li = h('li', { class: 'big-other' }, h('span', { class: 'bo-label', text: o.label, title: o.label }), value, flag);
        this.otherEls.set(o.id, { li, value, flag });
        return li;
      }));
    }
    for (const o of others) {
      const e = this.otherEls.get(o.id);
      if (!e) continue;
      applyStateClasses(e.li, o.value.state);
      setText(e.value, o.value.value === null ? '' : formatWithUnit(o.unit, o.value.value));
      renderFlag(e.flag, o.value, now);
    }
  }

  /** @param {boolean} v */
  setVisible(v) {
    this.visible = v;
    this.data.setActive(v);
    if (v) this.draw();
  }

  /** @private */
  draw() {
    if (!this.visible || !this.item) return;
    const clockNow = this.env.clock.now();
    const live = this.range === 'live';
    const xMax = clockNow;
    const xMin = clockNow - (live ? LIVE_WINDOW_MS : RANGES[/** @type {keyof typeof RANGES} */ (this.range)].ms);
    const pts = this.data.points({ id: this.item.id, deviceId: this.item.deviceId, names: this.item.names, agg: this.item.agg, failing: this.item.failing });
    let max = 0;
    for (const p of pts) if (p[1] > max) max = p[1];
    const yMax = this.item.unit === '%' ? 100 : niceMax(max * 1.05, this.item.unit);
    const paths = sparkPaths(pts, { step: this.data.gapStep(this.item), xMin, xMax, yMax, width: 100, height: 30 });
    setChildren(this.sparkSvg, ...paths.map((d) => svg('path', { class: 'spark-line', attrs: { d } })));
  }

  destroy() {
    this.data.destroy();
  }
}

// ---------------------------------------------------------------- per-core bars

export class CoresBody {
  constructor() {
    this.el = h('div', { class: 'cores-body' });
    this.sig = '';
    /** @type {Map<string, any>} */
    this.cores = new Map();
  }

  /** @param {{cores:Array<{id:string, label:string, value:import('./tile-model.js').LineValue}>, color:string, now:number}} m */
  update(m) {
    const sig = m.cores.map((c) => c.id).join('|') + m.color;
    if (sig !== this.sig) {
      this.sig = sig;
      this.cores.clear();
      setChildren(this.el, ...m.cores.map((c, i) => {
        const fill = h('span', { class: 'core-fill', style: { '--c': m.color } });
        const cell = h('div', { class: 'core', attrs: { role: 'img' } }, h('span', { class: 'core-bar' }, fill), h('span', { class: 'core-idx', text: String(i) }));
        this.cores.set(c.id, { cell, fill });
        return cell;
      }));
    }
    for (const c of m.cores) {
      const e = this.cores.get(c.id);
      if (!e) continue;
      const v = c.value.value;
      applyStateClasses(e.cell, c.value.state);
      const frac = barFraction(v, 100);
      toggleClass(e.cell, 'is-barless', frac === null);
      e.fill.style.setProperty('--v', String(frac ?? 0));
      const f = legendFlag(c.value, m.now);
      const text = v === null ? '' : formatWithUnit('%', v);
      const label = `${c.label}: ${text}${f.flagText ? ` (${f.flagText})` : ''}`;
      e.cell.setAttribute('aria-label', label);
      e.cell.title = label;
    }
  }

  destroy() {}
}

// ---------------------------------------------------------------- extras

/** A small list of label / value readouts under a tile's main content. */
export class ExtrasList {
  constructor() {
    this.el = h('dl', { class: 'extras' });
    this.sig = '';
    /** @type {Map<string, any>} */
    this.items = new Map();
  }

  /** @param {ExtraItem[]} extras */
  update(extras) {
    const shown = extras.filter((e) => e.state !== 'unsupported' && e.state !== 'never');
    const sig = shown.map((e) => `${e.id}|${e.label}`).join('\n');
    if (sig !== this.sig) {
      this.sig = sig;
      this.items.clear();
      setChildren(this.el, ...shown.map((e) => {
        const dd = h('dd', { class: 'ex-value' });
        const wrap = h('div', { class: 'extra' }, h('dt', { class: 'ex-label', text: e.label, title: e.label }), dd);
        this.items.set(e.id, { wrap, dd });
        return wrap;
      }));
    }
    for (const e of shown) {
      const it = this.items.get(e.id);
      if (!it) continue;
      applyStateClasses(it.wrap, e.state);
      setText(it.dd, e.state === 'failed' ? `${e.text || '—'} · 읽기 실패` : e.state === 'pending' ? '…' : e.text);
    }
    toggleClass(this.el, 'is-empty', shown.length === 0);
  }
}
