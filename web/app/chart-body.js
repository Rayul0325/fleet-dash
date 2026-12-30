// The line-chart form of a tile: uPlot (vendored, canvas) plus an HTML legend and hover readout.
// Draws only while the tile is visible. Gaps in the data are gaps in the line (series.alignSeries).

import uPlot from '/vendor/uplot/uPlot.esm.js';
import { LIVE_WINDOW_MS, RANGES } from './contract.js';
import { h, setChildren, setText, toggleClass, icon } from './dom.js';
import { LineData } from './line-data.js';
import { alignSeries, isolatedIndices, nearestPoint, seriesMax } from './series.js';
import { formatClock, formatTick, formatWithUnit, niceMax } from './format.js';
import { VARIANT_DASH, withAlpha } from './color.js';
import { emitTimeSelect } from './extensions.js';
import { displayState, legendFlag } from './legend.js';
import { COLLECTING_TEXT, isCollecting } from './collecting.js';

const FONT = '11px -apple-system, "Apple SD Gothic Neo", "Pretendard Variable", "Malgun Gothic", sans-serif';

/**
 * One drawn line, resolved by the tile (colour, label and the current value state).
 * @typedef {{id:string, deviceId:string, names:string[], agg:'single'|'sum'|'max', label:string, color:string, variant:number,
 *   unit:string, band:boolean, value:import('./tile-model.js').LineValue, deviceName:string, away?:{text:string}|null, failing?:string[]}} LineItem
 */

export class LineBody {
  /**
   * @param {any} env shared services (see screen.js)
   * @param {{tileKey:string, chip:string, deviceId:string|null, onMax?:()=>void, showLegend?:boolean}} opts
   */
  constructor(env, opts) {
    this.env = env;
    this.opts = opts;
    this.legend = h('ul', { class: 'legend' });
    this.plot = h('div', { class: 'chart-plot' });
    this.tip = h('div', { class: 'chart-tip', attrs: { 'aria-hidden': 'true' } });
    this.note = h('div', { class: 'chart-note' });
    this.wrap = h('div', { class: 'chart-wrap' }, this.plot, this.tip, this.note);
    this.el = h('div', { class: 'line-body' }, opts.showLegend === false ? null : this.legend, this.wrap);
    /** @type {LineItem[]} */
    this.items = [];
    this.range = 'live';
    this.unit = '%';
    this.sharedMax = null;
    this.visible = false;
    this.dirty = true;
    this.queued = false;
    this.destroyed = false;
    this.u = null;
    this.uSig = '';
    this.lastPoints = [];
    this.lastAligned = null;
    this.ownMax = null;
    this.hasData = false;
    this.legendSig = '';
    this.legendEls = new Map();
    this.hoverTimer = null;
    this.lastHoverTs = null;
    this.data = new LineData(env, () => this.requestDraw());
    this.ro = new ResizeObserver(() => {
      if (this.u) {
        const { w, hgt } = this.size();
        if (w > 0 && hgt > 0) this.u.setSize({ width: w, height: hgt });
      } else this.requestDraw();
    });
    this.ro.observe(this.plot);
  }

  /** @private */
  size() {
    return { w: Math.floor(this.plot.clientWidth), hgt: Math.floor(this.plot.clientHeight) };
  }

  /**
   * @param {{items:LineItem[], range:string, unit:string, sharedMax?:number|null}} m
   */
  update(m) {
    this.items = m.items;
    this.range = m.range;
    this.unit = m.unit;
    if (m.sharedMax !== undefined) this.sharedMax = m.sharedMax;
    this.data.configure({ range: m.range, items: m.items.map((i) => ({ id: i.id, deviceId: i.deviceId, names: i.names, agg: i.agg, failing: i.failing })) });
    this.updateLegend();
    this.requestDraw();
  }

  /** @param {boolean} v */
  setVisible(v) {
    this.visible = v;
    this.data.setActive(v);
    if (v) this.requestDraw();
  }

  /** @param {number|null} max */
  setSharedMax(max) {
    if (max === this.sharedMax) return;
    this.sharedMax = max;
    this.requestDraw();
  }

  /** Largest value this tile's own data reaches (for sharing the vertical scale in a section). @returns {number|null} */
  currentMax() {
    return this.ownMax;
  }

  requestDraw() {
    this.dirty = true;
    if (this.queued || this.destroyed || !this.visible) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      if (this.dirty) this.draw();
    });
  }

  // ---------------------------------------------------------------- legend

  /** @private */
  updateLegend() {
    const sig = this.items.map((i) => `${i.id}|${i.color}|${i.variant}|${i.label}`).join('\n');
    if (sig !== this.legendSig) {
      this.legendSig = sig;
      this.legendEls.clear();
      const lis = this.items.map((i) => {
        const key = h('span', { class: 'lg-key', data: { variant: String(i.variant) }, style: { '--c': i.color } });
        const label = h('span', { class: 'lg-label', text: i.label, title: i.label });
        const value = h('span', { class: 'lg-value' });
        const flag = h('span', { class: 'lg-flag' });
        const li = h('li', { class: 'legend-item' }, key, label, value, flag);
        this.legendEls.set(i.id, { li, value, flag });
        return li;
      });
      setChildren(this.legend, ...lis);
    }
    const now = this.env.clock.now();
    for (const i of this.items) {
      const els = this.legendEls.get(i.id);
      if (!els) continue;
      const f = legendFlag(i.value, now, i.away);
      toggleClass(els.li, 'is-away', !!i.away);
      const shown = displayState(i.value, i.away);
      toggleClass(els.li, 'is-failed', shown === 'failed');
      toggleClass(els.li, 'is-unsupported', shown === 'unsupported' || shown === 'never');
      setText(els.value, f.valueText ?? (i.value.value !== null ? formatWithUnit(i.unit, i.value.value) : ''));
      if (f.flagText) {
        els.flag.title = f.flagTitle ?? '';
        if (els.flag.textContent !== f.flagText) setChildren(els.flag, icon(f.icon ?? 'warn', 12), f.flagText);
      } else if (els.flag.firstChild) {
        setChildren(els.flag);
        els.flag.removeAttribute('title');
      }
    }
  }

  // ---------------------------------------------------------------- drawing

  /** @private */
  draw() {
    if (this.destroyed || !this.visible || document.hidden) return;
    const { w, hgt } = this.size();
    if (w < 40 || hgt < 40) return; // not laid out yet: the ResizeObserver asks again
    this.dirty = false;
    const colors = this.env.colors();
    const clockNow = this.env.clock.now();
    const live = this.range === 'live';
    const xMax = clockNow;
    const xMin = clockNow - (live ? LIVE_WINDOW_MS : RANGES[/** @type {keyof typeof RANGES} */ (this.range)].ms);

    const pts = this.items.map((i) => this.data.points(i));
    this.lastPoints = pts;
    const aligned = alignSeries(pts, this.items.map((i) => this.data.gapStep(i)));
    this.lastAligned = aligned;
    const bandItems = this.items.map((it, i) => (it.band && !live ? i : -1)).filter((i) => i >= 0);
    const hasData = pts.some((p) => p.length > 0);
    this.hasData = hasData;
    this.updateNote(hasData, isCollecting(pts, this.range));

    // y range
    let max = null;
    pts.forEach((p, i) => {
      const m = seriesMax(p, bandItems.includes(i));
      if (m !== null && (max === null || m > max)) max = m;
    });
    this.ownMax = max;
    const yMax = this.unit === '%' ? 100 : niceMax(Math.max(max ?? 0, this.sharedMax ?? 0) * 1.05, this.unit);

    const data = [aligned.xs, ...aligned.avg];
    for (const i of bandItems) data.push(aligned.min[i], aligned.max[i]);

    const sig = JSON.stringify([this.items.map((i) => [i.id, i.color, i.variant]), this.unit, live, bandItems, colors.surface, colors.grid]);
    this.xr = [xMin / 1000, xMax / 1000];
    this.yr = [0, yMax];
    if (!this.u || sig !== this.uSig) {
      this.destroyPlot();
      this.uSig = sig;
      this.u = new uPlot(this.options(w, hgt, colors, bandItems), /** @type {any} */ (data), this.plot);
      this.bindPlotEvents();
      this.opts.onMax?.();
      return;
    }
    this.u.setData(/** @type {any} */ (data), true);
    this.opts.onMax?.();
  }

  /** @private */
  updateNote(hasData, collecting = false) {
    let text = '';
    if (!hasData) {
      if (this.data.failed) text = '기록을 불러오지 못했습니다';
      else if (!this.data.loaded) text = '불러오는 중…';
      else text = '표시할 기록이 없습니다';
    } else if (collecting) text = COLLECTING_TEXT;
    setText(this.note, text);
    toggleClass(this.note, 'is-on', !!text);
    toggleClass(this.note, 'is-collecting', collecting && hasData);
  }

  /** @private */
  options(width, height, colors, bandItems) {
    const unit = this.unit;
    const live = this.range === 'live';
    const series = [{ label: '시간' }];
    for (const it of this.items) {
      series.push(/** @type {any} */ ({
        label: it.label,
        stroke: it.color,
        width: 1.75,
        dash: VARIANT_DASH[it.variant] ?? [],
        spanGaps: false,
        // A lone point (a run of one) has no line: draw it as a dot so a single reading is never invisible.
        points: { show: false, size: 5, width: 1.5, stroke: it.color, fill: it.color, filter: loneDots },
      }));
    }
    const bands = [];
    for (const i of bandItems) {
      const base = 1 + this.items.length + bandItems.indexOf(i) * 2;
      const hidden = { stroke: 'rgba(0,0,0,0)', width: 0, points: { show: false }, spanGaps: false };
      series.push(/** @type {any} */ ({ label: 'min', ...hidden }), /** @type {any} */ ({ label: 'max', ...hidden }));
      bands.push({ series: [base + 1, base], fill: withAlpha(this.items[i].color, 0.14), dir: 1 });
    }
    const axisBase = { stroke: colors.text3, font: FONT, ticks: { show: false }, border: { show: false }, grid: { stroke: colors.grid, width: 1 } };
    return {
      width,
      height,
      padding: [6, 8, 0, 0],
      legend: { show: false },
      cursor: {
        drag: { x: false, y: false, setScale: false },
        x: true,
        y: false,
        points: { size: 7, width: 2, stroke: (u, si) => /** @type {any} */ (u.series[si]).stroke, fill: () => colors.surface },
      },
      scales: {
        x: { time: true, range: () => this.xr },
        y: { range: () => this.yr },
      },
      axes: [
        { ...axisBase, size: 26, gap: 4, space: 72, values: (u, splits, _a, _fs, incr) => splits.map((v) => fmtX(v, incr, live)) },
        {
          ...axisBase,
          gap: 4,
          size: (u, values) => (values && values.some((v) => v !== '') ? Math.ceil(Math.max(...values.map((v) => String(v).length)) * 6.2 + 12) : 40),
          splits: unit === '%' ? () => [0, 50, 100] : (u) => {
            const n = height > 170 ? 4 : 2;
            const top = this.yr[1];
            return Array.from({ length: n + 1 }, (_, i) => (top * i) / n);
          },
          // with nothing to draw and no scale shared from the section, the top is unknown (except %): no numbers on the axis
          values: (u, splits) => splits.map((v) => (this.hasData || unit === '%' || (this.sharedMax ?? 0) > 0 ? formatTick(unit, v) : '')),
        },
      ],
      series,
      bands,
      hooks: { setCursor: [(u) => this.onCursor(u)] },
    };
  }

  /** @private */
  bindPlotEvents() {
    const u = /** @type {any} */ (this.u);
    const over = u.over;
    over.addEventListener('mouseleave', () => this.hideTip());
    over.addEventListener('click', () => {
      const ts = this.cursorTs();
      if (ts !== null) this.emitTime(ts, 'tap');
    });
    // Touch: a finger on the chart moves the readout (vertical swipes still scroll the page).
    const touch = (e) => {
      if (e.pointerType !== 'touch' || !this.u) return;
      const r = over.getBoundingClientRect();
      this.u.setCursor({ left: e.clientX - r.left, top: e.clientY - r.top });
    };
    over.addEventListener('pointerdown', touch);
    over.addEventListener('pointermove', touch);
  }

  /** @private @returns {number|null} */
  cursorTs() {
    const u = /** @type {any} */ (this.u);
    const idx = u?.cursor?.idx;
    if (idx === null || idx === undefined || !u.data?.[0]) return null;
    const x = u.data[0][idx];
    return typeof x === 'number' ? x * 1000 : null;
  }

  /** @private */
  onCursor(u) {
    const ts = this.cursorTs();
    if (ts === null || !(u.cursor.left >= 0)) {
      this.hideTip();
      return;
    }
    this.showTip(ts, u.over.offsetLeft + u.cursor.left);
    if (this.range !== 'live' && ts !== this.lastHoverTs) {
      this.lastHoverTs = ts;
      if (this.hoverTimer) clearTimeout(this.hoverTimer);
      this.hoverTimer = setTimeout(() => this.emitTime(ts, 'hover'), 220);
    }
  }

  /** @private @param {number} ts @param {'hover'|'tap'} kind */
  emitTime(ts, kind) {
    if (this.range === 'live') return;
    emitTimeSelect({ ts, tileKey: this.opts.tileKey, chip: this.opts.chip, deviceId: this.opts.deviceId, range: this.range, kind });
  }

  /** @private */
  showTip(ts, left) {
    const rows = [];
    const withDate = this.range !== 'live' && RANGES[/** @type {keyof typeof RANGES} */ (this.range)].ms >= 86_400_000;
    rows.push(h('div', { class: 'tip-time', text: formatClock(ts, { seconds: this.range === 'live', withDate }) }));
    this.items.forEach((it, i) => {
      const p = nearestPoint(this.lastPoints[i] ?? [], ts, this.data.gapStep(it) * 0.75);
      const val = p
        ? formatWithUnit(it.unit, p[1]) + (it.band && this.range !== 'live' && p[2] !== p[3] ? `  (${formatWithUnit(it.unit, p[2])} ~ ${formatWithUnit(it.unit, p[3])})` : '')
        : '기록 없음';
      rows.push(h('div', { class: `tip-row${p ? '' : ' is-gap'}` },
        h('span', { class: 'lg-key', data: { variant: String(it.variant) }, style: { '--c': it.color } }),
        h('span', { class: 'tip-label', text: it.label }),
        h('span', { class: 'tip-value', text: val })));
    });
    setChildren(this.tip, ...rows);
    toggleClass(this.tip, 'is-on', true);
    const wrapW = this.plot.clientWidth;
    const tipW = this.tip.offsetWidth;
    const x = left + 12 + tipW > wrapW - 4 ? left - tipW - 12 : left + 12;
    this.tip.style.setProperty('--tip-x', `${Math.max(4, x)}px`);
  }

  /** @private */
  hideTip() {
    toggleClass(this.tip, 'is-on', false);
    this.lastHoverTs = null;
  }

  /** @private */
  destroyPlot() {
    this.u?.destroy();
    this.u = null;
  }

  destroy() {
    this.destroyed = true;
    if (this.hoverTimer) clearTimeout(this.hoverTimer);
    this.ro.disconnect();
    this.destroyPlot();
    this.data.destroy();
  }
}

/** uPlot point filter: only the lone points (indices of the aligned data) get a dot. */
function loneDots(u, seriesIdx) {
  const idx = isolatedIndices(u.data[seriesIdx]);
  return idx.length ? idx : null;
}

/** Time axis labels: clock times for short spans, month/day for long ones. */
function fmtX(sec, incr, live) {
  const d = new Date(sec * 1000);
  const p2 = (n) => String(n).padStart(2, '0');
  if (incr >= 86400) return `${d.getMonth() + 1}/${d.getDate()}`;
  if (live && incr < 60) return `${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
