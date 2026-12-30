// Test helpers shared by the store tests (not a test file itself).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from './index.js';

/** A time that is a multiple of 1 s, 2 s, 10 s, 60 s and 1 day, so bucket edges are easy to compute by hand. */
export const BASE = 1_700_006_400_000; // = 19676 days exactly
export const DAY = 86_400_000;

/**
 * Open a store in a fresh temporary directory with a controllable clock. Everything is removed
 * again when the test ends.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} [opts] store options (the clock is added)
 */
export function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetdash-t1-'));
  const file = path.join(dir, 'history.db');
  const clock = { t: BASE };
  const open = [];
  const make = (o = {}) => {
    const s = openStore(file, { now: () => clock.t, ...opts, ...o });
    open.push(s);
    return s;
  };
  const env = {
    dir,
    file,
    clock,
    store: make(),
    /** open another handle on the same file (the first one stays open) */
    another: make,
    /** feed one sample and move the clock to the sample time when it is later than the clock */
    feed(deviceId, ts, values, failed = []) {
      if (ts > clock.t) clock.t = ts;
      return env.store.ingest(deviceId, ts, values, failed);
    },
  };
  t.after(() => {
    for (const s of open) {
      try {
        s.close();
      } catch {
        /* already closed */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return env;
}

/** Deterministic pseudo random numbers (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
