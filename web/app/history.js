// Data behind the charts: the rolling 10-minute live windows and the cache of /api/history answers.
// No DOM. The API client and the clock are injected.

import { LIVE_WINDOW_MS } from './contract.js';
import { appendLive, mergePoints } from './series.js';

/** How often a non-live range is refetched (ms). Live ranges follow the stream instead. */
export const REFRESH_MS = Object.freeze({ live: 0, '1h': 30_000, '24h': 120_000, '7d': 300_000, '30d': 600_000 });

/** The hub's clock as seen from this browser (the hub stamps every value; the browser clock may differ). */
export class HubClock {
  constructor(localNow = () => Date.now()) {
    this.localNow = localNow;
    this.offset = 0;
  }

  /** @param {number|null} hubNow time reported by `/api/state` */
  sync(hubNow) {
    if (Number.isFinite(hubNow)) this.offset = /** @type {number} */ (hubNow) - this.localNow();
  }

  /** @returns {number} ms, hub time */
  now() {
    return this.localNow() + this.offset;
  }
}

const key = (deviceId, name) => `${deviceId}\u0000${name}`;

/**
 * Rolling windows of the live range: one list of points per watched (device, value name).
 * A watched series is seeded from `/api/history?range=live` once and then follows `sample` events.
 */
export class LiveBuffers {
  /**
   * @param {{api:{history:(q:any)=>Promise<any>}, windowMs?:number}} o
   */
  constructor(o) {
    this.api = o.api;
    this.windowMs = o.windowMs ?? LIVE_WINDOW_MS;
    /** @type {Map<string, {points:import('./series.js').Point[], refs:number, seeded:boolean}>} */
    this.map = new Map();
    /** @type {Set<(deviceId:string)=>void>} */
    this.listeners = new Set();
    this.step = 2000;
  }

  /** @param {(deviceId:string)=>void} fn @returns {()=>void} */
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Start keeping these series. Returns a release function (call it when the tile goes away).
   * Series that were not kept before are seeded from the hub in one request per device.
   * @param {string} deviceId @param {string[]} names
   * @returns {{release:()=>void, ready:Promise<void>}}
   */
  watch(deviceId, names) {
    const fresh = [];
    for (const n of names) {
      let e = this.map.get(key(deviceId, n));
      if (!e) {
        e = { points: [], refs: 0, seeded: false };
        this.map.set(key(deviceId, n), e);
      }
      e.refs++;
      if (!e.seeded) {
        e.seeded = true;
        fresh.push(n);
      }
    }
    const ready = fresh.length ? this.seed(deviceId, fresh) : Promise.resolve();
    let released = false;
    return {
      ready,
      release: () => {
        if (released) return;
        released = true;
        for (const n of names) {
          const e = this.map.get(key(deviceId, n));
          if (e && --e.refs <= 0) this.map.delete(key(deviceId, n));
        }
      },
    };
  }

  /**
   * Fetch the live window of every watched series again and merge it into what the browser has, for
   * after a reconnect or a long time hidden: the hub kept recording meanwhile, so only gaps the hub has
   * too stay. Same-timestamp points are replaced, none are made up. Never throws.
   * @returns {Promise<void>}
   */
  async reseed() {
    /** @type {Map<string, string[]>} */
    const byDevice = new Map();
    for (const k of this.map.keys()) {
      const [deviceId, name] = k.split('\u0000');
      if (!byDevice.has(deviceId)) byDevice.set(deviceId, []);
      /** @type {string[]} */ (byDevice.get(deviceId)).push(name);
    }
    await Promise.all([...byDevice].map(([deviceId, names]) => this.seed(deviceId, names, true)));
  }

  /** @param {string} deviceId @param {string[]} names @param {boolean} [again] a re-seed: a failure keeps the series seeded */
  async seed(deviceId, names, again = false) {
    try {
      const res = await this.api.history({ device: deviceId, names, range: 'live' });
      if (Number.isFinite(res?.step) && res.step > 0) this.step = res.step;
      for (const n of names) {
        const e = this.map.get(key(deviceId, n));
        const pts = res?.series?.[n];
        if (!e || !Array.isArray(pts)) continue;
        const newest = Math.max(e.points.at(-1)?.[0] ?? 0, pts.at(-1)?.[0] ?? 0);
        mergePoints(e.points, pts, newest - this.windowMs);
      }
    } catch {
      // The live window then simply starts from now; tiles keep working from the stream.
      if (again) return; // a re-seed that failed leaves the window as it was, and tells nobody
      for (const n of names) {
        const e = this.map.get(key(deviceId, n));
        if (e) e.seeded = false; // try again the next time something watches it
      }
    }
    this.emit(deviceId);
  }

  /**
   * Take one `sample` event. Only watched names are kept; a failed read (name in `f`, no number)
   * adds no point, so it shows as a gap.
   * @param {{deviceId:string, ts:number, v:Record<string,number>}} s
   */
  apply(s) {
    let touched = false;
    for (const [name, v] of Object.entries(s.v ?? {})) {
      const e = this.map.get(key(s.deviceId, name));
      if (!e || typeof v !== 'number' || !Number.isFinite(v)) continue;
      appendLive(e.points, s.ts, v, this.windowMs);
      touched = true;
    }
    if (touched) this.emit(s.deviceId);
  }

  /** @param {string} deviceId @param {string} name @returns {import('./series.js').Point[]} do not modify */
  points(deviceId, name) {
    return this.map.get(key(deviceId, name))?.points ?? [];
  }

  /** Forget everything of a device (a new session started). @param {string} deviceId */
  emit(deviceId) {
    for (const l of [...this.listeners]) l(deviceId);
  }
}

/**
 * Can a page that was hidden this long have missed a live sample? (A sample comes every `stepMs`; a
 * missed one makes the neighbours more than 1.5 steps apart, which draws as a break.)
 * @param {number} hiddenMs @param {number} stepMs
 */
export function hiddenLongEnoughToMissSamples(hiddenMs, stepMs) {
  return Number.isFinite(hiddenMs) && hiddenMs >= stepMs;
}

/** Cache of `/api/history` answers for the non-live ranges, shared by tiles that ask the same thing. */
export class HistoryCache {
  /**
   * @param {{api:{history:(q:any)=>Promise<any>}, now?:()=>number}} o
   */
  constructor(o) {
    this.api = o.api;
    this.now = o.now ?? (() => Date.now());
    /** @type {Map<string, {at:number, promise:Promise<{step:number, series:Record<string, any[]>}>}>} */
    this.entries = new Map();
  }

  /**
   * @param {string} deviceId @param {string[]} names @param {string} range
   * @param {{force?:boolean}} [opts]
   * @returns {Promise<{step:number, series:Record<string, import('./series.js').Point[]>}>}
   */
  get(deviceId, names, range, opts = {}) {
    const k = `${deviceId}|${range}|${[...names].sort().join(',')}`;
    const ttl = (REFRESH_MS[/** @type {keyof typeof REFRESH_MS} */ (range)] ?? 30_000) * 0.8;
    const hit = this.entries.get(k);
    if (hit && !opts.force && this.now() - hit.at < ttl) return hit.promise;
    const promise = this.api.history({ device: deviceId, names, range });
    const entry = { at: this.now(), promise };
    this.entries.set(k, entry);
    promise.catch(() => {
      if (this.entries.get(k) === entry) this.entries.delete(k); // do not cache a failure
    });
    return promise;
  }

  clear() {
    this.entries.clear();
  }
}
