// The settings file, the device list and the saved views (spec 3.1, 3.3, 3.4, 7.5, 8, 6.1, 11).
import nodeFs from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SELF_DEVICE_ID, DEVICE_PALETTE, isValidDeviceId, settingNames,
} from '../contract.js';
import { ConfigError, ConfigFileError } from './errors.js';
import { atomicWrite, readSettingsText, removeStaleTempFiles } from './fileio.js';
import {
  Invalid, PATCH_CHECKS, RUNTIME_CHECKS, applyRulePatches, buildView, checkRetentionDays,
  defaultData, newDeviceRecord, normalizeViewInput, parseSettingsFile,
} from './schema.js';

/** Events a caller may subscribe to with `on()`. */
export const CONFIG_EVENTS = Object.freeze(['devices', 'views', 'settings']);

/** Default interval between disk writes caused only by runtime-field updates. */
export const DEFAULT_FLUSH_INTERVAL_MS = 60_000;

const NAME_MESSAGE = '기기 이름이 올바르지 않습니다. 영문자나 숫자로 시작하고, 영문자·숫자·점(.)·밑줄(_)·하이픈(-)만 써서 64자 이하로 입력해 주세요.';

const clone = (x) => structuredClone(x);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isPlain = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);

/** @param {Invalid} err */
const badRequest = (err) => new ConfigError('bad_request', `${err.message}`);

/**
 * @typedef {object} Device One device as the rest of the hub sees it (spec 3.1). `status` is NOT part
 *   of it: that is runtime-only and belongs to the connection manager.
 * @property {string} id
 * @property {string} displayName
 * @property {string} color `#rrggbb`
 * @property {number} order
 * @property {'mac'|'windows'|'unsupported'|'unknown'} kind
 * @property {boolean} local true for the hub's own device (`id === selfDeviceId`)
 * @property {string|null} statusReason
 * @property {{state:'not_needed'|'pending'|'installed'|'failed', reason:string|null, leftover:boolean}} helper
 * @property {string[]|null} series null = never connected
 * @property {number|null} lastSeenAt epoch ms
 * @property {Record<string, unknown>|null} spec
 * @property {number|null} removedAt epoch ms, null while the device is in use
 *
 * @typedef {object} View A saved view (spec 7.5).
 * @property {string} id generated here
 * @property {string} name 1..40 characters, unique
 * @property {'all'|string[]} deviceIds
 * @property {string[]} chips chip keys
 * @property {'by-device'|'by-metric'|'compare'} mode
 * @property {'live'|'1h'|'24h'|'7d'|'30d'} range
 * @property {Record<string,'line'|'meter'|'number'|'cores'>} forms keyed by tile name
 * @property {Record<string,{x:number,y:number,w:number,h:number}>} [layout] keyed by tile name; may be absent
 * @property {number} updatedAt epoch ms, set here
 *
 * @typedef {object} Settings
 * @property {Array<{id:string,target:string,op:'>='|'!=',threshold:number,sustainSec:number}>} warningRules
 * @property {number} retentionDays
 *
 * @typedef {object} OpenOptions
 * @property {string} path settings file; created (with its folders) when missing
 * @property {() => string[]} hostNames returns the names the hub's SSH configuration defines, wildcard
 *   definitions excluded. Called synchronously, only after the name rule has passed.
 * @property {() => number} [now] clock, default Date.now
 * @property {string} [selfDeviceId] only used when the file is created; an existing file's value wins
 * @property {number} [flushIntervalMs] minimum gap between disk writes caused by `updateRuntime` only (default 60000)
 * @property {() => string} [newId] id generator for views (default random UUID)
 * @property {(err: Error) => void} [onError] receives background write failures and listener errors (default console.error)
 * @property {{setTimeout: Function, clearTimeout: Function}} [timers] injectable scheduler
 * @property {typeof import('node:fs')} [fs] injectable file system (tests)
 */

/**
 * Open the settings file and return the configuration object. Synchronous.
 *
 * - File missing: created with defaults (six default devices, 30 days, the five fixed warning rules).
 * - File present but unreadable, not JSON or failing validation: throws ConfigFileError and leaves the
 *   file byte-for-byte as it was (it is never replaced by an empty configuration).
 * - Device list empty in an otherwise valid file: seeded with the six defaults.
 *
 * @param {OpenOptions} options
 * @returns {Config}
 * @throws {TypeError} missing/invalid options
 * @throws {ConfigFileError} the file cannot be used (kind corrupt | invalid | unreadable | write_failed)
 */
export function openConfig(options) {
  if (!options || typeof options.path !== 'string' || options.path === '') throw new TypeError('openConfig: `path` is required');
  if (typeof options.hostNames !== 'function') throw new TypeError('openConfig: `hostNames` must be a function returning the SSH host names');
  const path = options.path;
  const now = options.now ?? Date.now;
  const fs = options.fs ?? nodeFs;
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const newId = options.newId ?? (() => randomUUID());
  const onError = options.onError ?? ((err) => console.error('[config]', err));
  const timers = options.timers ?? { setTimeout, clearTimeout };
  const hostNames = options.hostNames;
  if (options.selfDeviceId !== undefined && !isValidDeviceId(options.selfDeviceId)) throw new TypeError('openConfig: `selfDeviceId` is not a valid device id');

  // ---------------------------------------------------------------- file
  function writeData(d) {
    try {
      atomicWrite(fs, path, `${JSON.stringify(d, null, 2)}\n`);
    } catch (err) {
      throw new ConfigFileError(
        'write_failed',
        `설정을 파일에 저장하지 못했습니다: ${path}. 디스크 공간과 폴더 권한을 확인해 주세요. 이전 설정 파일은 그대로입니다.`,
        { cause: err, path },
      );
    }
  }

  function load() {
    const text = readSettingsText(fs, path);
    if (text === null) {
      const fresh = defaultData(options.selfDeviceId ?? DEFAULT_SELF_DEVICE_ID);
      try {
        fs.mkdirSync(dirname(path), { recursive: true });
      } catch (err) {
        throw new ConfigFileError('write_failed', `설정 폴더를 만들지 못했습니다: ${dirname(path)}.`, { cause: err, path });
      }
      writeData(fresh);
      removeStaleTempFiles(fs, path);
      return fresh;
    }
    const loaded = parseSettingsFile(text, path);
    removeStaleTempFiles(fs, path);
    if (loaded.devices.length === 0) {
      loaded.devices = defaultData(loaded.selfDeviceId).devices;
      writeData(loaded);
    }
    return loaded;
  }

  let data = load();
  let closed = false;
  /** true while memory holds runtime-field changes that are not on disk yet */
  let dirty = false;
  let lastAttemptAt = now();
  let timer = null;
  /** @type {Record<string, Set<Function>>} */
  const listeners = Object.fromEntries(CONFIG_EVENTS.map((e) => [e, new Set()]));

  function assertOpen() {
    if (closed) throw new ConfigFileError('closed', '설정이 이미 닫혀 있어 더 이상 바꿀 수 없습니다.', { path });
  }

  function emit(event) {
    for (const fn of [...listeners[event]]) {
      try {
        fn();
      } catch (err) {
        try { onError(err); } catch { /* the error reporter itself failed: nothing sensible left */ }
      }
    }
  }

  function clearTimer() {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  }

  function persistNow() {
    lastAttemptAt = now();
    writeData(data);
    dirty = false;
    clearTimer();
  }

  function scheduleTimer(ms) {
    if (timer !== null) return;
    timer = timers.setTimeout(() => {
      timer = null;
      if (!dirty || closed) return;
      try {
        persistNow();
      } catch (err) {
        onError(err);
        scheduleTimer(flushIntervalMs);
      }
    }, Math.max(0, ms));
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  /**
   * Structural change: work on a copy, write the whole file, and only then adopt the copy, so a failed
   * write leaves memory and disk both unchanged.
   * @template T
   * @param {(next: typeof data) => {value: T, events?: string[], changed?: boolean}} mutate
   * @returns {T}
   */
  function commit(mutate) {
    assertOpen();
    const next = clone(data);
    const { value, events = [], changed = true } = mutate(next);
    if (!changed) return value;
    writeData(next);
    data = next;
    dirty = false;
    lastAttemptAt = now();
    clearTimer();
    for (const e of events) emit(e);
    return value;
  }

  const publicDevice = (d, selfId = data.selfDeviceId) => clone({
    id: d.id,
    displayName: d.displayName,
    color: d.color,
    order: d.order,
    kind: d.kind,
    local: d.id === selfId,
    statusReason: d.statusReason,
    helper: d.helper,
    series: d.series,
    lastSeenAt: d.lastSeenAt,
    spec: d.spec,
    removedAt: d.removedAt,
  });

  const findDevice = (list, id, { removed = false } = {}) => list.find((d) => d.id === id && (removed || d.removedAt === null));

  // ---------------------------------------------------------------- devices
  /**
   * Devices in screen order (`order`, ties keep file order).
   * @param {{includeRemoved?: boolean}} [opts] default: removed devices are left out
   * @returns {Device[]} copies
   */
  function listDevices(opts = {}) {
    return data.devices
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => opts.includeRemoved || d.removedAt === null)
      .sort((a, b) => a.d.order - b.d.order || a.i - b.i)
      .map(({ d }) => publicDevice(d));
  }

  /**
   * @param {string} id
   * @param {{includeRemoved?: boolean}} [opts]
   * @returns {Device|null} a copy, or null when unknown (or removed, unless includeRemoved)
   */
  function getDevice(id, opts = {}) {
    const d = findDevice(data.devices, id, { removed: !!opts.includeRemoved });
    return d ? publicDevice(d) : null;
  }

  /**
   * Add a device, or revive a removed one (same displayName, colour and order; removedAt cleared; a stale
   * statusReason is reset). Reachability is not checked here.
   * Checks, in this order: name rule -> invalid_name; name among `hostNames()` -> unknown_host_name;
   * already listed -> duplicate.
   * @param {string} id
   * @returns {Device}
   * @throws {ConfigError} invalid_name | unknown_host_name | duplicate
   * @throws {ConfigFileError} write_failed
   * @throws {TypeError} hostNames() returned something that is not an array
   */
  function addDevice(id) {
    assertOpen();
    if (!isValidDeviceId(id)) throw new ConfigError('invalid_name', NAME_MESSAGE);
    const names = hostNames();
    if (names !== null && typeof names === 'object' && typeof names.then === 'function') {
      throw new TypeError('hostNames() must return an array synchronously, not a promise');
    }
    if (!Array.isArray(names)) throw new TypeError('hostNames() must return an array of names');
    if (!names.includes(id)) {
      throw new ConfigError('unknown_host_name', `"${id}" 은(는) 이 컴퓨터의 접속 설정(SSH 설정)에 없는 이름입니다. 목록에 있는 접속 이름 중에서 골라 주세요.`);
    }
    const existing = findDevice(data.devices, id, { removed: true });
    if (existing && existing.removedAt === null) throw new ConfigError('duplicate', '이미 등록되어 있는 기기입니다.');
    return commit((next) => {
      let d = findDevice(next.devices, id, { removed: true });
      if (d) {
        d.removedAt = null;
        d.statusReason = null;
      } else {
        const listed = next.devices.filter((x) => x.removedAt === null);
        const used = new Set(listed.map((x) => x.color));
        const color = DEVICE_PALETTE.find((c) => !used.has(c)) ?? DEVICE_PALETTE[listed.length % DEVICE_PALETTE.length];
        const order = listed.reduce((m, x) => Math.max(m, x.order), -1) + 1;
        d = newDeviceRecord(id, order, color);
        next.devices.push(d);
      }
      return { value: publicDevice(d, next.selfDeviceId), events: ['devices'] };
    });
  }

  /**
   * Mark a device as removed: it disappears from the normal listing but stays in the file.
   * @param {string} id
   * @returns {Device} the removed record (with removedAt)
   * @throws {ConfigError} cannot_remove_self (the hub's own device) | not_found
   */
  function removeDevice(id) {
    assertOpen();
    if (id === data.selfDeviceId) throw new ConfigError('cannot_remove_self', '이 기기는 대시보드를 돌리는 본체 자신이라 삭제할 수 없습니다.');
    if (!findDevice(data.devices, id)) throw new ConfigError('not_found', '그런 기기를 찾을 수 없습니다.');
    return commit((next) => {
      const d = findDevice(next.devices, id);
      d.removedAt = now();
      return { value: publicDevice(d, next.selfDeviceId), events: ['devices'] };
    });
  }

  /**
   * Delete a REMOVED device's record entirely (call it once the store says no history is left).
   * Emits no event: a removed device was already invisible.
   * @param {string} id
   * @returns {void}
   * @throws {ConfigError} not_found | bad_request (the device is still in use)
   */
  function purgeDevice(id) {
    assertOpen();
    const d = findDevice(data.devices, id, { removed: true });
    if (!d) throw new ConfigError('not_found', '그런 기기를 찾을 수 없습니다.');
    if (d.removedAt === null) throw new ConfigError('bad_request', '삭제하지 않은 기기의 정보는 지울 수 없습니다.');
    commit((next) => {
      next.devices = next.devices.filter((x) => x.id !== id);
      return { value: undefined };
    });
  }

  /**
   * Change what a person may change: `displayName` (1..40 characters), `color` (#rrggbb), `order` (integer).
   * All or nothing. An empty patch, or one that changes nothing, writes and announces nothing.
   * @param {string} id
   * @param {{displayName?: string, color?: string, order?: number}} patch
   * @returns {Device}
   * @throws {ConfigError} not_found | bad_request
   */
  function patchDevice(id, patch) {
    assertOpen();
    const current = findDevice(data.devices, id);
    if (!current) throw new ConfigError('not_found', '그런 기기를 찾을 수 없습니다.');
    if (!isPlain(patch)) throw new ConfigError('bad_request', '바꿀 내용이 올바르지 않습니다.');
    /** @type {Record<string, unknown>} */
    const changes = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.hasOwn(PATCH_CHECKS, k)) throw new ConfigError('bad_request', `"${k.slice(0, 40)}" 항목은 바꿀 수 없습니다. 표시 이름, 색, 순서만 바꿀 수 있습니다.`);
      try {
        changes[k] = PATCH_CHECKS[k](v);
      } catch (err) {
        if (err instanceof Invalid) throw badRequest(err);
        throw err;
      }
    }
    const effective = Object.entries(changes).filter(([k, v]) => !same(current[k], v));
    return commit((next) => {
      const d = findDevice(next.devices, id);
      for (const [k, v] of effective) d[k] = v;
      return { value: publicDevice(d, next.selfDeviceId), events: ['devices'], changed: effective.length > 0 };
    });
  }

  /**
   * Record the runtime fields other modules report: `kind`, `spec`, `series`, `helper`
   * (`{state, reason, leftover}`), `lastSeenAt`, `statusReason`. Memory is updated at once; the file is
   * rewritten at most once per `flushIntervalMs` (by a later update, by a timer, or by `flush()`/`close()`).
   * Also valid for a removed device (the hub records a helper leftover after removal). Fires the
   * `devices` event only when `kind`, `spec` or `series` of a listed device changed.
   * A failed background write is reported through `onError` and retried later; it is not thrown here.
   * @param {string} id
   * @param {{kind?: string, spec?: object|null, series?: string[]|null, helper?: {state:string,reason:string|null,leftover:boolean}, lastSeenAt?: number|null, statusReason?: string|null}} fields
   * @returns {void}
   * @throws {ConfigError} not_found | bad_request (unknown field, bad value; nothing is applied)
   */
  function updateRuntime(id, fields) {
    assertOpen();
    const d = findDevice(data.devices, id, { removed: true });
    if (!d) throw new ConfigError('not_found', '그런 기기를 찾을 수 없습니다.');
    if (!isPlain(fields)) throw new ConfigError('bad_request', '바꿀 내용이 올바르지 않습니다.');
    const checked = {};
    for (const [k, v] of Object.entries(fields)) {
      if (!Object.hasOwn(RUNTIME_CHECKS, k)) throw new ConfigError('bad_request', `"${k.slice(0, 40)}" 항목은 저장하지 않습니다.`);
      try {
        checked[k] = RUNTIME_CHECKS[k](v);
      } catch (err) {
        if (err instanceof Invalid) throw badRequest(err);
        throw err;
      }
    }
    let visible = false;
    let any = false;
    for (const [k, v] of Object.entries(checked)) {
      if (same(d[k], v)) continue;
      d[k] = v;
      any = true;
      if (k === 'kind' || k === 'spec' || k === 'series') visible = true;
    }
    if (!any) return;
    dirty = true;
    const elapsed = Math.max(0, now() - lastAttemptAt);
    if (elapsed >= flushIntervalMs) {
      try {
        persistNow();
      } catch (err) {
        onError(err);
        scheduleTimer(flushIntervalMs);
      }
    } else {
      scheduleTimer(flushIntervalMs - elapsed);
    }
    if (visible && d.removedAt === null) emit('devices');
  }

  // ---------------------------------------------------------------- views
  const viewCopy = (v) => clone(v);

  /** @returns {View[]} copies, in creation order */
  function listViews() {
    return data.views.map(viewCopy);
  }

  /** @param {string} id @returns {View|null} */
  function getView(id) {
    const v = data.views.find((x) => x.id === id);
    return v ? viewCopy(v) : null;
  }

  function normalizeView(input) {
    try {
      return normalizeViewInput(input);
    } catch (err) {
      if (err instanceof Invalid) throw badRequest(err);
      throw err;
    }
  }

  /**
   * Create a saved view. `id` and `updatedAt` are generated here (those keys in `input` are ignored).
   * @param {Omit<View,'id'|'updatedAt'>} input name 1..40 chars; deviceIds 'all' or a list (removed or unknown ids are fine);
   *   chips from the contract; mode; range; forms {tile name: form}; layout optional {tile name: {x,y,w,h}} on a 12-column grid
   * @returns {View}
   * @throws {ConfigError} bad_request | duplicate_name
   */
  function createView(input) {
    assertOpen();
    const fields = normalizeView(input);
    return commit((next) => {
      if (next.views.some((v) => v.name === fields.name)) throw new ConfigError('duplicate_name', '같은 이름의 내 보기가 이미 있습니다. 다른 이름을 입력해 주세요.');
      let id = newId();
      while (typeof id !== 'string' || id === '' || next.views.some((v) => v.id === id)) id = newId();
      const view = buildView(id, fields, now());
      next.views.push(view);
      return { value: viewCopy(view), events: ['views'] };
    });
  }

  /**
   * Replace a saved view as a whole (PUT semantics; a missing `layout` removes the stored one). Last write
   * wins. `id` stays; `updatedAt` is set to now.
   * @param {string} id
   * @param {Omit<View,'id'|'updatedAt'>} input same rules as createView
   * @returns {View}
   * @throws {ConfigError} not_found | bad_request | duplicate_name (another view has that name)
   */
  function updateView(id, input) {
    assertOpen();
    if (!data.views.some((v) => v.id === id)) throw new ConfigError('not_found', '그런 내 보기를 찾을 수 없습니다.');
    const fields = normalizeView(input);
    return commit((next) => {
      const i = next.views.findIndex((v) => v.id === id);
      if (next.views.some((v, j) => j !== i && v.name === fields.name)) throw new ConfigError('duplicate_name', '같은 이름의 내 보기가 이미 있습니다. 다른 이름을 입력해 주세요.');
      const view = buildView(id, fields, now());
      next.views[i] = view;
      return { value: viewCopy(view), events: ['views'] };
    });
  }

  /**
   * @param {string} id
   * @returns {View} the deleted view
   * @throws {ConfigError} not_found
   */
  function deleteView(id) {
    assertOpen();
    const old = data.views.find((v) => v.id === id);
    if (!old) throw new ConfigError('not_found', '그런 내 보기를 찾을 수 없습니다.');
    return commit((next) => {
      next.views = next.views.filter((v) => v.id !== id);
      return { value: viewCopy(old), events: ['views'] };
    });
  }

  // ---------------------------------------------------------------- settings
  /** @returns {Settings} copy */
  function getSettings() {
    return clone({ warningRules: data.warningRules, retentionDays: data.retentionDays });
  }

  /**
   * Change warning rules and/or retention days. `warningRules` is a list of `{id, threshold?, sustainSec?}`;
   * `target`/`op` may only be repeated unchanged; rule ids are the five fixed ones. `retentionDays` is an
   * integer 1..365. All or nothing. A body key `confirmErase` (spec 10.1) is ignored: confirming a shortened
   * retention is the server's job. Announces `settings` only when something actually changed.
   * @param {{warningRules?: Array<{id:string,threshold?:number,sustainSec?:number}>, retentionDays?: number, confirmErase?: unknown}} input
   * @returns {Settings} the settings after the change
   * @throws {ConfigError} bad_request
   */
  function setSettings(input) {
    assertOpen();
    if (!isPlain(input)) throw new ConfigError('bad_request', '바꿀 설정이 올바르지 않습니다.');
    for (const k of Object.keys(input)) {
      if (!['warningRules', 'retentionDays', 'confirmErase'].includes(k)) throw new ConfigError('bad_request', `"${k.slice(0, 40)}" 은(는) 바꿀 수 없는 설정입니다.`);
    }
    let rules = data.warningRules;
    let days = data.retentionDays;
    try {
      if (Object.hasOwn(input, 'warningRules')) rules = applyRulePatches(data.warningRules, input.warningRules);
      if (Object.hasOwn(input, 'retentionDays')) days = checkRetentionDays(input.retentionDays);
    } catch (err) {
      if (err instanceof Invalid) throw badRequest(err);
      throw err;
    }
    const changed = !same(rules, data.warningRules) || days !== data.retentionDays;
    commit((next) => {
      next.warningRules = rules;
      next.retentionDays = days;
      return { value: undefined, events: ['settings'], changed };
    });
    return getSettings();
  }

  const RULE_NAME_RE = /^rule\.(.+)\.(threshold|sustainSec)$/;

  /** @param {unknown} name @returns {{kind:'retentionDays'}|{kind:'rule',id:string,field:'threshold'|'sustainSec'}} */
  function parseSettingName(name) {
    if (typeof name !== 'string' || !settingNames().includes(name)) {
      throw new ConfigError('bad_request', `알 수 없는 설정 이름입니다. 사용할 수 있는 이름: ${settingNames().join(', ')}`);
    }
    if (name === 'retentionDays') return { kind: 'retentionDays' };
    const m = RULE_NAME_RE.exec(name);
    return { kind: 'rule', id: /** @type {string} */ (m?.[1]), field: /** @type {'threshold'|'sustainSec'} */ (m?.[2]) };
  }

  /**
   * Read one setting by its spec 10.2 name (`retentionDays`, `rule.<id>.threshold`, `rule.<id>.sustainSec`).
   * @param {string} name one of the contract's `settingNames()`
   * @returns {number}
   * @throws {ConfigError} bad_request for an unknown name
   */
  function getSetting(name) {
    const p = parseSettingName(name);
    if (p.kind === 'retentionDays') return data.retentionDays;
    return /** @type {number} */ (data.warningRules.find((r) => r.id === p.id)?.[p.field]);
  }

  /**
   * Change one setting by name. `value` may be a number or the string a command line gives: whole numbers
   * for `retentionDays` and `sustainSec`, a plain decimal number (`-5`, `82.5`; no exponent, no spaces) for `threshold`.
   * @param {string} name one of the contract's `settingNames()`
   * @param {number|string} value
   * @returns {Settings} the settings after the change
   * @throws {ConfigError} bad_request (unknown name, unparsable or out-of-range value)
   */
  function setSetting(name, value) {
    const p = parseSettingName(name);
    let n = value;
    if (typeof value === 'string') {
      const wholeOnly = p.kind === 'retentionDays' || p.field === 'sustainSec';
      const re = wholeOnly ? /^\d{1,15}$/ : /^-?\d{1,15}(\.\d{1,15})?$/;
      if (!re.test(value)) throw new ConfigError('bad_request', wholeOnly ? `"${value.slice(0, 40)}" 은(는) 0 이상의 정수가 아닙니다.` : `"${value.slice(0, 40)}" 은(는) 숫자가 아닙니다.`);
      n = Number(value);
    } else if (typeof value !== 'number') {
      throw new ConfigError('bad_request', '설정 값은 숫자여야 합니다.');
    }
    // Run the same checks as setSettings does, with the field names it understands.
    if (p.kind === 'retentionDays') return setSettings({ retentionDays: n });
    return setSettings({ warningRules: [{ id: p.id, [p.field]: n }] });
  }

  // ---------------------------------------------------------------- plumbing
  /**
   * Subscribe to "devices changed", "views changed" or "settings changed" (the listener gets no arguments;
   * read the new state with the list/get calls). Listener errors go to `onError` and never break a change.
   * @param {'devices'|'views'|'settings'} event
   * @param {() => void} listener
   * @returns {() => void} unsubscribe
   * @throws {TypeError} unknown event name or a listener that is not a function
   */
  function on(event, listener) {
    if (!CONFIG_EVENTS.includes(event)) throw new TypeError(`unknown config event: ${String(event)} (use ${CONFIG_EVENTS.join(', ')})`);
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    listeners[event].add(listener);
    return () => { listeners[event].delete(listener); };
  }

  /**
   * Write pending runtime-field changes now. Does nothing when nothing is pending.
   * @returns {void}
   * @throws {ConfigFileError} write_failed
   */
  function flush() {
    if (closed) return;
    if (dirty) persistNow();
  }

  /**
   * Flush, stop the timer and refuse further changes. Safe to call twice. Call it when the hub shuts down.
   * @returns {void}
   * @throws {ConfigFileError} write_failed (the configuration is closed anyway)
   */
  function close() {
    if (closed) return;
    try {
      if (dirty) persistNow();
    } finally {
      closed = true;
      clearTimer();
      for (const e of CONFIG_EVENTS) listeners[e].clear();
    }
  }

  /**
   * @typedef {object} Config
   */
  return {
    path,
    get selfDeviceId() { return data.selfDeviceId; },
    listDevices, getDevice, addDevice, removeDevice, purgeDevice, patchDevice, updateRuntime,
    listViews, getView, createView, updateView, deleteView,
    getSettings, setSettings, getSetting, setSetting,
    on, flush, close,
  };
}
