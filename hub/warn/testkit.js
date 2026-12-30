// Test helpers for hub/warn tests (not a test file itself; not used by runtime code).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../store/index.js';
import { DEFAULT_RULES } from '../contract.js';
import { createWarningEngine } from './index.js';

/** A moment that is a whole number of days after the epoch, so seconds are easy to add by hand. */
export const BASE = 1_700_006_400_000;
/** @param {number} sec seconds after BASE @returns {number} ms timestamp */
export const at = (sec) => BASE + Math.round(sec * 1000);

/**
 * A stand-in for hub/config with only what the engine uses: `getSettings()` and `on('settings')`.
 * @param {ReadonlyArray<{id:string,target:string,op:string,threshold:number,sustainSec:number}>} [rules]
 */
export function fakeConfig(rules = DEFAULT_RULES) {
  let current = rules.map((r) => ({ ...r }));
  const listeners = new Set();
  return {
    getSettings: () => ({ warningRules: current.map((r) => ({ ...r })), retentionDays: 30 }),
    on(event, fn) {
      if (event !== 'settings') throw new Error(`fake config: unexpected event ${event}`);
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** change one rule and announce it like the real config does */
    edit(id, patch) {
      current = current.map((r) => (r.id === id ? { ...r, ...patch } : r));
      for (const fn of [...listeners]) fn();
    },
    listenerCount: () => listeners.size,
  };
}

/**
 * A fresh temporary directory + real store + engine. Everything is removed when the test ends.
 * @param {import('node:test').TestContext} t
 * @param {{rules?: any[], config?: any, engine?: Record<string, unknown>, file?: string, dir?: string}} [opts]
 */
export function setup(t, opts = {}) {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fleetdash-t7-'));
  const file = opts.file ?? path.join(dir, 'history.db');
  const clock = { t: BASE };
  const stores = [];
  const openIt = () => {
    const s = openStore(file, { now: () => clock.t, autoMaintain: false });
    stores.push(s);
    return s;
  };
  const env = {
    dir,
    file,
    clock,
    store: openIt(),
    config: opts.config ?? fakeConfig(opts.rules),
    events: /** @type {any[]} */ ([]),
    errors: /** @type {any[]} */ ([]),
    engine: /** @type {any} */ (null),
    /** (re)create the engine on the current store, collecting its events */
    makeEngine(extra = {}) {
      const engine = createWarningEngine({
        store: env.store,
        config: env.config,
        now: () => clock.t,
        onError: (e) => env.errors.push(e),
        ...opts.engine,
        ...extra,
      });
      engine.on('warning', (w) => env.events.push(w));
      env.engine = engine;
      return engine;
    },
    /** close the store (a "restart"), reopen the same file and hand back a fresh store */
    reopenStore() {
      env.engine?.dispose();
      env.store.close();
      env.store = openIt();
      return env.store;
    },
    /** feed one sample at `sec` seconds after BASE */
    s(deviceId, sec, values, failed = []) {
      clock.t = Math.max(clock.t, at(sec));
      return env.engine.sample(deviceId, at(sec), values, failed);
    },
    /** feed `name = value` every `step` seconds from `from` to `to` (both included) */
    run(deviceId, from, to, values, step = 2) {
      for (let sec = from; sec <= to + 1e-9; sec += step) env.s(deviceId, sec, values);
    },
    /** all warnings in the store, oldest id first */
    all() {
      return env.store.warningsSince(0).sort((a, b) => a.id - b.id);
    },
    /** events reduced to `state@id` strings for compact assertions */
    trail() {
      return env.events.map((e) => `${e.state}#${e.id}`);
    },
  };
  t.after(() => {
    env.engine?.dispose();
    for (const s of stores) {
      try {
        s.close();
      } catch {
        /* already closed */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  env.makeEngine();
  return env;
}
