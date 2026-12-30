// Test helpers for hub/config tests (not a test file itself; not shipped to runtime code).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { openConfig, ConfigError } from './index.js';
import { ERROR_CODES } from '../contract.js';

/** Host names the fake SSH configuration "defines". */
export const HOSTS = ['m01', 'm02', 'm03', 'win1', 'win2', 'win3', 'newbox', 'otherbox'];

export function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  const fn = () => t;
  fn.advance = (ms) => { t += ms; };
  return fn;
}

/** A manual scheduler: `fire()` runs the pending callback as if its delay had elapsed. */
export function fakeTimers() {
  const pending = new Map();
  let next = 1;
  const timers = {
    pending,
    setTimeout(cb, ms) { const id = next++; pending.set(id, { cb, ms }); return { id, unref() {} }; },
    clearTimeout(h) { if (h) pending.delete(h.id); },
    fire() { const all = [...pending.values()]; pending.clear(); for (const p of all) p.cb(); return all.length; },
  };
  return timers;
}

/** Open a config in a fresh temp directory that is removed when the test ends. */
export function open(t, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-config-'));
  const path = join(dir, 'settings.json');
  const clock = over.now ?? fakeClock();
  const timers = over.timers ?? fakeTimers();
  const errors = [];
  const hostNames = Object.hasOwn(over, 'hostNames') ? over.hostNames : () => HOSTS;
  // Registered before opening: a test that expects `openConfig` to throw must not leave the directory behind.
  /** @type {ReturnType<typeof openConfig> | null} */
  let cfg = null;
  t.after(() => {
    try { cfg?.close(); } catch { /* the directory may already be broken on purpose */ }
    rmSync(dir, { recursive: true, force: true });
  });
  cfg = openConfig({ path, now: clock, timers, onError: (e) => errors.push(e), ...over, hostNames });
  return { cfg, path, dir, clock, timers, errors, reopen: (o = {}) => openConfig({ path, now: clock, timers, onError: (e) => errors.push(e), hostNames, ...o }) };
}

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Assert that `fn` throws a ConfigError with exactly this contract code and a Korean message. */
export function expectCode(fn, code) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ConfigError, `expected ConfigError, got ${e?.name}: ${e?.message}`);
    assert.equal(e.code, code, `code (message: ${e.message})`);
    assert.ok(Object.hasOwn(ERROR_CODES, e.code), 'code is one of the contract codes');
    assert.equal(e.status, ERROR_CODES[code]);
    assert.match(e.message, /[가-힣]/, 'message is Korean');
    return e;
  }
  return assert.fail(`expected ConfigError ${code}, nothing was thrown`);
}

export function goodView(over = {}) {
  return {
    name: '내 보기',
    deviceIds: 'all',
    chips: ['cpu', 'gpu'],
    mode: 'by-device',
    range: 'live',
    forms: { 'm01:cpu': 'line', 'm01:gpu': 'meter' },
    ...over,
  };
}
