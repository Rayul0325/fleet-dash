// The data of one tile's lines: the live window while the range is `live`, the cached
// `/api/history` answer for the other ranges. No DOM, no uPlot. Shared by the chart and the
// big-number sparkline.

import { REFRESH_MS } from './history.js';
import { aggregatePoints, gapStepOf } from './series.js';

/**
 * @typedef {{id:string, deviceId:string, names:string[], agg:'single'|'sum'|'max', failing?:string[]}} DataItem
 * @typedef {import('./series.js').Point} Point
 */

export class LineData {
  /**
   * @param {{live:import('./history.js').LiveBuffers, history:import('./history.js').HistoryCache}} env
   * @param {()=>void} onChange called when new data is available
   */
  constructor(env, onChange) {
    this.env = env;
    this.onChange = onChange;
    this.range = 'live';
    /** @type {DataItem[]} */
    this.items = [];
    this.sig = '';
    /** @type {Record<string, {step:number, series:Record<string,Point[]>}>} */
    this.hist = {};
    this.stepMs = 2000;
    this.failed = false;
    this.loaded = false;
    this.active = false;
    /** @type {Array<()=>void>} */
    this.releases = [];
    this.unsub = null;
    this.timer = null;
    this.destroyed = false;
    this.generation = 0;
  }

  /** @param {{range:string, items:DataItem[]}} cfg */
  configure(cfg) {
    const sig = `${cfg.range}|${cfg.items.map((i) => `${i.deviceId}:${i.agg}:${i.names.join('\u0001')}`).join('|')}`;
    this.items = cfg.items;
    if (sig === this.sig) return;
    this.teardown();
    this.sig = sig;
    this.range = cfg.range;
    this.generation++;
    this.loaded = false;
    this.failed = false;
    if (this.range === 'live') this.startLive();
    else if (this.active) this.startPolling();
  }

  /** Visible and the tab shown: only then history is fetched and refreshed. @param {boolean} active */
  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    if (this.range === 'live') return;
    if (active) this.startPolling();
    else this.stopTimer();
  }

  /** @returns {number} ms between points of the current data */
  get step() {
    return this.stepMs;
  }

  /**
   * The step a line of this item is cut by: the chart step, widened to the measuring interval of its values.
   * @param {DataItem} item @returns {number} ms
   */
  gapStep(item) {
    return gapStepOf(item.names, this.stepMs);
  }

  /** @param {DataItem} item @returns {Point[]} */
  points(item) {
    const live = this.range === 'live';
    const lists = item.names.map((n) => (live
      ? this.env.live.points(item.deviceId, n)
      : this.hist[item.deviceId]?.series?.[n] ?? []));
    return item.agg === 'single' || lists.length === 1 ? lists[0] ?? [] : aggregatePoints(item.agg, lists, item.names.map((n) => !!item.failing?.includes(n)));
  }

  /** @private */
  startLive() {
    /** @type {Map<string, Set<string>>} */
    const byDevice = new Map();
    for (const it of this.items) {
      if (!byDevice.has(it.deviceId)) byDevice.set(it.deviceId, new Set());
      for (const n of it.names) /** @type {Set<string>} */ (byDevice.get(it.deviceId)).add(n);
    }
    const gen = this.generation;
    for (const [deviceId, names] of byDevice) {
      const w = this.env.live.watch(deviceId, [...names]);
      this.releases.push(w.release);
      w.ready.then(() => {
        if (gen === this.generation && !this.destroyed) {
          this.stepMs = this.env.live.step;
          this.loaded = true;
          this.onChange();
        }
      });
    }
    this.unsub = this.env.live.subscribe((deviceId) => {
      if (!byDevice.has(deviceId)) return;
      // a re-seed can bring wider-spaced points: for ten minutes after a hub restart the hub answers the live
      // window with 10 s points, and cut by the old 2 s step each of them would stand alone
      this.stepMs = this.env.live.step;
      this.onChange();
    });
    if (byDevice.size === 0) this.loaded = true;
  }

  /** @private */
  startPolling() {
    this.stopTimer();
    this.load(false);
    const ms = REFRESH_MS[/** @type {keyof typeof REFRESH_MS} */ (this.range)];
    if (ms > 0) this.timer = setInterval(() => this.load(true), ms);
  }

  /** @private @param {boolean} force */
  load(force) {
    const gen = this.generation;
    /** @type {Map<string, Set<string>>} */
    const byDevice = new Map();
    for (const it of this.items) {
      if (!byDevice.has(it.deviceId)) byDevice.set(it.deviceId, new Set());
      for (const n of it.names) /** @type {Set<string>} */ (byDevice.get(it.deviceId)).add(n);
    }
    let pending = byDevice.size;
    if (pending === 0) {
      this.loaded = true;
      this.onChange();
      return;
    }
    for (const [deviceId, names] of byDevice) {
      this.env.history.get(deviceId, [...names], this.range, { force }).then((res) => {
        if (gen !== this.generation || this.destroyed) return;
        this.hist[deviceId] = res;
        if (Number.isFinite(res.step) && res.step > 0) this.stepMs = res.step;
        this.failed = false;
      }, () => {
        if (gen === this.generation && !this.destroyed) this.failed = true;
      }).finally(() => {
        if (gen !== this.generation || this.destroyed) return;
        if (--pending === 0) {
          this.loaded = true;
          this.onChange();
        }
      });
    }
  }

  /** @private */
  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** @private */
  teardown() {
    this.stopTimer();
    for (const r of this.releases) r();
    this.releases = [];
    this.unsub?.();
    this.unsub = null;
    this.hist = {};
  }

  destroy() {
    this.destroyed = true;
    this.teardown();
  }
}
