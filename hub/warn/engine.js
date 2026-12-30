// Warning engine (spec section 8, with the warning rules of section 11).
//
// Fed per device with samples, status changes and removal; decides when a warning starts and
// ends, writes the log through the store and announces every change. See README.md.
import { DEVICE_STATUS, RULE_OPS, ruleMatches } from '../contract.js';

/** A peak that moved by less than this (in the value's own unit: °C, %, ...) is not announced. */
export const DEFAULT_PEAK_STEP = 1;

/**
 * How far below its threshold a value must fall before a warning of a `>=` rule without a sustain
 * time ends (in the value's own unit). Without it a disk hovering around the threshold opens and
 * closes a warning at every crossing. Rules with a sustain time wait before they start and need none.
 */
export const CLEAR_MARGIN = 2;

/**
 * @typedef {import('../store/store.js').Warning} Warning
 * @typedef {{id:string,target:string,op:'>='|'!=',threshold:number,sustainSec:number}} Rule
 *
 * @typedef {Object} WarningEngineOptions
 * @property {{openWarnings: Function, addWarning: Function, updateWarning: Function}} store
 *   the history store (hub/store); the warning log lives there
 * @property {{getSettings: () => {warningRules: Rule[]}, on: (event: 'settings', fn: () => void) => () => void}} config
 *   the settings (hub/config); the rules are read from it and re-read when it announces `settings`
 * @property {() => number} [now] clock in ms, used only where no timestamp is passed in (start-up
 *   clean-up, `removeDevice` without a time). Default `Date.now`
 * @property {number} [peakStep] smallest growth of a peak that is stored and announced. Default 1
 * @property {string[]} [removedDeviceIds] devices that are removed right now: their open warnings
 *   left over in the store are closed at start, and nothing is evaluated for them until `restoreDevice`
 * @property {(err: unknown) => void} [onError] receives exceptions thrown by event listeners and by a
 *   failed re-read of the rules
 *
 * @typedef {Object} DeviceState
 * @property {boolean} removed
 * @property {number} lastTs timestamp of the newest sample taken in
 * @property {Map<string, Entry>} entries
 *
 * @typedef {Object} Entry one (device, rule, value name) that is pending or open
 * @property {string} ruleId
 * @property {string} series
 * @property {'pending'|'active'|'unknown'} phase pending = condition holds but has not yet lasted
 *   `sustainSec` (no log record yet); active/unknown = the record `id` is open in the log
 * @property {number} runStart time of the first observed-true sample of the unbroken run
 * @property {number|null} peak most extreme value seen in the run (in memory, exact)
 * @property {number|null} persistedPeak the peak as last written to the log
 * @property {number|null} id log record id (null while pending)
 * @property {number|undefined} threshold the rule's threshold the value last met
 */

const keyOf = (ruleId, series) => `${ruleId}\u0000${series}`;

/** @param {unknown} r @returns {r is Rule} */
function isRule(r) {
  return (
    typeof r === 'object' && r !== null &&
    typeof r.id === 'string' && typeof r.target === 'string' &&
    RULE_OPS.includes(r.op) &&
    Number.isFinite(r.threshold) && Number.isFinite(r.sustainSec) && r.sustainSec >= 0
  );
}

/** How far a value is "into" the warning: the value itself for `>=`, the distance from the threshold for `!=`. */
function extremity(rule, v) {
  return rule.op === '>=' ? v : Math.abs(v - rule.threshold);
}

export class WarningEngine {
  #store;
  #config;
  #now;
  #peakStep;
  #onError;
  /** @type {Rule[]} */ #rules = [];
  /** @type {Map<string, Rule[]>} value name -> rules covering it (cleared when the rules change) */
  #matchCache = new Map();
  /** @type {Map<string, DeviceState>} */ #devices = new Map();
  /** @type {Set<(w: Warning) => void>} */ #listeners = new Set();
  #unsubscribe = () => {};

  /** @param {WarningEngineOptions} options */
  constructor(options) {
    if (!options || typeof options !== 'object') throw new TypeError('options are required');
    const { store, config } = options;
    if (!store || typeof store.openWarnings !== 'function') throw new TypeError('options.store must be a history store');
    if (!config || typeof config.getSettings !== 'function' || typeof config.on !== 'function') throw new TypeError('options.config must be a config object');
    this.#store = store;
    this.#config = config;
    this.#now = options.now ?? Date.now;
    this.#peakStep = options.peakStep ?? DEFAULT_PEAK_STEP;
    this.#onError = options.onError ?? (() => {});
    this.#loadRules();
    this.#unsubscribe = config.on('settings', () => {
      try {
        this.#loadRules();
      } catch (err) {
        this.#onError(err);
      }
    });
    for (const id of options.removedDeviceIds ?? []) this.#device(id).removed = true;
    this.#recover();
  }

  // ------------------------------------------------------------------ public API

  /**
   * Subscribe to warning events. The listener gets the full warning record
   * `{id, deviceId, ruleId, series, state, startedAt, endedAt, peak}` (its own copy) every time a
   * warning is created, changes state, or its peak has grown by at least `peakStep`.
   * A listener that throws is reported to `onError` and never disturbs evaluation.
   * @param {'warning'} event
   * @param {(warning: Warning) => void} listener
   * @returns {() => void} unsubscribe
   * @throws {TypeError} unknown event name, or a listener that is not a function
   */
  on(event, listener) {
    if (event !== 'warning') throw new TypeError(`unknown event: ${String(event)} (use 'warning')`);
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Take in one sample of one device.
   *
   * Only names in `values` that are finite numbers and not in `failed` are looked at. A name that
   * failed, is absent, or is not a number neither starts, sustains nor clears a warning. A sample
   * is also proof that the device answered. A sample older than the newest one already taken in for
   * this device, and any sample of a removed device, is ignored.
   * @param {string} deviceId
   * @param {number} ts sample time, ms since the epoch (the hub's receive time)
   * @param {Record<string, number>} values value name -> number, hub-computed names included
   * @param {string[]} [failed] names whose read failed this round
   * @returns {void}
   * @throws {TypeError} bad arguments; the store's error when the log cannot be written (the
   *   in-memory state is then unchanged for that warning and the next sample tries again)
   */
  sample(deviceId, ts, values, failed = []) {
    if (typeof deviceId !== 'string' || deviceId === '') throw new TypeError('deviceId must be a non-empty string');
    if (!Number.isFinite(ts)) throw new TypeError('ts must be a finite number');
    if (typeof values !== 'object' || values === null || Array.isArray(values)) throw new TypeError('values must be an object');
    if (!Array.isArray(failed)) throw new TypeError('failed must be an array of names');
    const dev = this.#device(deviceId);
    if (dev.removed || ts < dev.lastTs) return;
    dev.lastTs = ts;
    const failedSet = new Set(failed);
    for (const name of Object.keys(values)) {
      const v = values[name];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue; // not a number this round: moves nothing
      if (failedSet.has(name)) continue; // read failed this round: moves nothing
      for (const rule of this.#rulesFor(name)) this.#evaluate(dev, deviceId, rule, name, v, ts);
    }
  }

  /**
   * A device changed status. Leaving `online` (any other status) turns its `active` warnings into
   * `unknown` and discards conditions that were still waiting out their sustain time. Going `online`
   * itself resolves nothing: `unknown` warnings are resolved by the next measured value.
   * @param {string} deviceId
   * @param {'connecting'|'online'|'unreachable'|'auth_failed'|'unsupported'} status
   * @returns {void}
   * @throws {TypeError} unknown status; the store's error when the log cannot be written
   */
  status(deviceId, status) {
    if (typeof deviceId !== 'string' || deviceId === '') throw new TypeError('deviceId must be a non-empty string');
    if (!Object.hasOwn(DEVICE_STATUS, status)) throw new TypeError(`unknown device status: ${String(status)}`);
    const dev = this.#device(deviceId);
    if (dev.removed || status === 'online') return;
    for (const [key, e] of [...dev.entries]) {
      if (e.phase === 'pending') {
        dev.entries.delete(key);
      } else if (e.phase === 'active') {
        const rec = this.#store.updateWarning(/** @type {number} */ (e.id), { state: 'unknown', peak: e.peak ?? undefined });
        if (rec === null) {
          dev.entries.delete(key);
          continue;
        }
        e.phase = 'unknown';
        e.persistedPeak = rec.peak;
        this.#emit(rec);
      }
    }
  }

  /**
   * The device was removed: close its `active` and `unknown` warnings as `cleared` with `endedAt`
   * = `ts`, forget pending conditions, and evaluate nothing for it until `restoreDevice`.
   * Safe to call for a device never seen, and twice.
   * @param {string} deviceId
   * @param {number} [ts] removal time in ms. Default: the clock
   * @returns {void}
   * @throws {TypeError} bad arguments; the store's error when the log cannot be written
   */
  removeDevice(deviceId, ts = this.#now()) {
    if (typeof deviceId !== 'string' || deviceId === '') throw new TypeError('deviceId must be a non-empty string');
    if (!Number.isFinite(ts)) throw new TypeError('ts must be a finite number');
    const dev = this.#device(deviceId);
    dev.removed = true;
    const byId = new Map([...dev.entries.values()].filter((e) => e.id !== null).map((e) => [e.id, e]));
    dev.entries.clear();
    for (const open of this.#store.openWarnings(deviceId)) {
      const rec = this.#store.updateWarning(open.id, { state: 'cleared', endedAt: ts, peak: byId.get(open.id)?.peak ?? undefined });
      if (rec) this.#emit(rec);
    }
  }

  /**
   * The device exists again (re-added after removal): evaluate it again, from scratch.
   * Not needed for devices that were never removed.
   * @param {string} deviceId
   * @returns {void}
   */
  restoreDevice(deviceId) {
    if (typeof deviceId !== 'string' || deviceId === '') throw new TypeError('deviceId must be a non-empty string');
    const dev = this.#device(deviceId);
    dev.removed = false;
    dev.lastTs = -Infinity;
    dev.entries.clear();
  }

  /**
   * The currently open warnings (`active` and `unknown`), never those of removed devices.
   * @param {string} [deviceId] only this device's
   * @returns {Warning[]} oldest log id first
   */
  openWarnings(deviceId) {
    return this.#store.openWarnings(deviceId).filter((w) => !this.#devices.get(w.deviceId)?.removed);
  }

  /**
   * How many warnings are open right now, for the counter on screen (removed devices excluded).
   * @returns {{total: number, active: number, unknown: number}}
   */
  openCount() {
    const open = this.openWarnings();
    const active = open.filter((w) => w.state === 'active').length;
    return { total: open.length, active, unknown: open.length - active };
  }

  /**
   * Stop listening to the config and drop all listeners. The engine takes no more input afterwards
   * that matters; it holds no timers.
   * @returns {void}
   */
  dispose() {
    this.#unsubscribe();
    this.#unsubscribe = () => {};
    this.#listeners.clear();
  }

  // ------------------------------------------------------------------ internals

  /** @returns {DeviceState} */
  #device(id) {
    let d = this.#devices.get(id);
    if (!d) {
      d = { removed: false, lastTs: -Infinity, entries: new Map() };
      this.#devices.set(id, d);
    }
    return d;
  }

  #loadRules() {
    const raw = this.#config.getSettings().warningRules;
    this.#rules = Array.isArray(raw) ? raw.filter(isRule).map((r) => ({ id: r.id, target: r.target, op: r.op, threshold: r.threshold, sustainSec: r.sustainSec })) : [];
    this.#matchCache.clear();
  }

  /** @returns {Rule[]} the rules whose target covers this value name */
  #rulesFor(name) {
    let hit = this.#matchCache.get(name);
    if (!hit) {
      hit = this.#rules.filter((r) => ruleMatches(r.target, name));
      if (this.#matchCache.size >= 10_000) this.#matchCache.clear();
      this.#matchCache.set(name, hit);
    }
    return hit;
  }

  /** @param {Warning} rec */
  #emit(rec) {
    for (const fn of [...this.#listeners]) {
      try {
        fn({ ...rec });
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  /** Hub start: what the log still lists as open from the previous run begins as `unknown` (spec 11). */
  #recover() {
    /** @type {Map<string, Warning[]>} */
    const groups = new Map();
    for (const w of this.#store.openWarnings()) {
      const k = `${w.deviceId}\u0000${keyOf(w.ruleId, w.series)}`;
      const g = groups.get(k);
      if (g) g.push(w);
      else groups.set(k, [w]);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.id - b.id);
      const keep = group[group.length - 1];
      const dev = this.#device(keep.deviceId);
      // one open warning at most per key: close older duplicates, and everything of a removed device
      for (const w of dev.removed ? group : group.slice(0, -1)) {
        this.#store.updateWarning(w.id, { state: 'cleared', endedAt: Math.max(this.#now(), w.startedAt) });
      }
      if (dev.removed) continue;
      const rec = keep.state === 'active' ? this.#store.updateWarning(keep.id, { state: 'unknown' }) ?? keep : keep;
      dev.entries.set(keyOf(rec.ruleId, rec.series), {
        ruleId: rec.ruleId, series: rec.series, phase: 'unknown', runStart: rec.startedAt,
        peak: rec.peak, persistedPeak: rec.peak, id: rec.id,
        threshold: this.#rules.find((r) => r.id === rec.ruleId)?.threshold,
      });
    }
  }

  /**
   * Apply one measured value to one rule.
   * @param {DeviceState} dev @param {string} deviceId @param {Rule} rule @param {string} name
   * @param {number} v @param {number} ts
   */
  #evaluate(dev, deviceId, rule, name, v, ts) {
    const key = keyOf(rule.id, name);
    let e = dev.entries.get(key);
    // An open warning of a `>=` rule without a sustain time holds on until CLEAR_MARGIN below the
    // threshold, but not below a threshold that was edited since: the new one counts at once.
    const held = e !== undefined && e.phase !== 'pending' && rule.sustainSec === 0 && e.threshold === rule.threshold;
    const holds = rule.op === '>=' ? v >= rule.threshold - (held ? CLEAR_MARGIN : 0) : v !== rule.threshold;

    if (!holds) {
      if (!e) return;
      if (e.phase === 'pending') {
        dev.entries.delete(key); // observed false: the unbroken run is over
        return;
      }
      const rec = this.#store.updateWarning(/** @type {number} */ (e.id), { state: 'cleared', endedAt: ts, peak: e.peak ?? undefined });
      dev.entries.delete(key);
      if (rec) this.#emit(rec);
      return;
    }

    if (!e) {
      e = { ruleId: rule.id, series: name, phase: 'pending', runStart: ts, peak: v, persistedPeak: null, id: null, threshold: rule.threshold };
      dev.entries.set(key, e);
    } else if (e.peak === null || extremity(rule, v) > extremity(rule, e.peak)) {
      e.peak = v;
    }
    e.threshold = rule.threshold;

    if (e.phase === 'pending') {
      if (ts - e.runStart < rule.sustainSec * 1000) return; // not held long enough yet
      // if the log cannot be written this throws and the run stays pending: the next sample tries again
      const rec = this.#store.addWarning({ deviceId, ruleId: rule.id, series: name, state: 'active', startedAt: e.runStart, peak: e.peak });
      e.phase = 'active';
      e.id = rec.id;
      e.persistedPeak = rec.peak;
      this.#emit(rec);
    } else if (e.phase === 'unknown') {
      // the device answers again and the value is still true: same record, same startedAt
      const rec = this.#store.updateWarning(/** @type {number} */ (e.id), { state: 'active', peak: e.peak ?? undefined });
      if (rec === null) {
        dev.entries.delete(key);
        return;
      }
      e.phase = 'active';
      e.persistedPeak = rec.peak;
      this.#emit(rec);
    } else if (e.peak !== null && (e.persistedPeak === null || extremity(rule, e.peak) - extremity(rule, e.persistedPeak) >= this.#peakStep)) {
      const rec = this.#store.updateWarning(/** @type {number} */ (e.id), { peak: e.peak });
      if (rec === null) {
        dev.entries.delete(key);
        return;
      }
      e.persistedPeak = rec.peak;
      this.#emit(rec);
    }
  }
}

/**
 * Create the warning engine.
 * @param {WarningEngineOptions} options
 * @returns {WarningEngine}
 */
export function createWarningEngine(options) {
  return new WarningEngine(options);
}
