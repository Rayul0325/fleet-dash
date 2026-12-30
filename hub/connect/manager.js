// The connection and collection manager (spec 3.2-3.4, 4.1, 4.3-4.5, 5.2, 5.3, 11).
//
// One DeviceRunner per listed device; the manager creates and stops runners as the config's device
// list changes, owns everything that must be shared (the ssh guards, the one-time helper build, the
// per-device lock that serialises start, stop, clean-up and reinstall) and exposes events and status.

import { spawn as nodeSpawn } from 'node:child_process';
import { homedir } from 'node:os';
import { DEFAULTS, isValidDeviceId } from '../contract.js';
import { readScript as readMacScript, remoteCommand as macRemoteCommand, localCommand as macLocalCommand } from '../../collectors/mac/index.js';
import { remoteCommand as winRemoteCommand, stdinPayload as winStdinPayload } from '../../collectors/windows/index.js';
import { build as buildHelperProgram, version as helperProgramVersion } from '../../helper/index.js';
import { localRemove, makeBuildCache, remoteRemove } from './helper.js';
import { runOnce } from './proc.js';
import { DeviceRunner } from './runner.js';
import { SSH_BINARY, buildSshArgs, sshEnvironment } from './ssh.js';

/** The events a manager emits. */
export const MANAGER_EVENTS = Object.freeze(['status', 'sample', 'procs', 'devices']);

/**
 * @typedef {object} ManagerOptions
 * @property {import('../config/index.js').Config} config  device list (`listDevices`, `getDevice`, `updateRuntime`, `purgeDevice`, `on('devices')`)
 * @property {{ingest: Function, saveProcs: Function, hasHistory: Function}} store  the history store
 * @property {() => string[]} hostNames  SYNCHRONOUS: the connection names the SSH configuration defines.
 *   A device whose id is not in the list never causes an ssh process to start.
 * @property {(command: string, args: readonly string[], options?: object) => any} [spawn]  default: child_process.spawn
 * @property {{build: () => Promise<any>, version: string}} [helper]  default: helper/index.js
 * @property {(entry: {event: string, deviceId?: string, [k: string]: unknown}) => void} [log]  structured log lines (connections, installs, removals, refusals)
 * @property {(error: unknown) => void} [onError]  background errors (config write, store, listeners); default console.error
 * @property {() => number} [clock]  default Date.now
 * @property {{setTimeout: Function, clearTimeout: Function}} [timers]
 * @property {number} [silenceMs]          no valid line this long after hello => dead (default DEFAULTS.silenceMs, 10 s)
 * @property {number} [helloTimeoutMs]     wait between starting the collector and the first hello (default 30 s)
 * @property {number} [retryMinMs]         first reconnect delay (default DEFAULTS.retryMinMs)
 * @property {number} [retryMaxMs]         longest reconnect delay; auth_failed and unsupported retry this often (default DEFAULTS.retryMaxMs)
 * @property {number} [killGraceMs]        SIGTERM, then SIGKILL after this long (default 2000)
 * @property {number} [commandTimeoutMs]   limit for the probe, version check and removal commands (default 30 s)
 * @property {number} [installTimeoutMs]   limit for copying the helper (default 120 s)
 * @property {number} [purgeIntervalMs]    how often removed devices without history are forgotten (default 10 min)
 * @property {number} [connectTimeoutSec] @property {number} [aliveIntervalSec] @property {number} [aliveCountMax]  ssh tuning
 * @property {string} [homeDir]            home directory of the hub's own device (default: the user's home)
 * @property {string} [platform]           platform of the hub's own device (default process.platform)
 */

/**
 * @param {ManagerOptions} options
 * @returns {ConnectionManager}
 */
export function createConnectionManager(options) {
  return new ConnectionManager(options);
}

export class ConnectionManager {
  /** @param {ManagerOptions} options */
  constructor(options) {
    if (!options || typeof options !== 'object') throw new TypeError('createConnectionManager: options are required');
    for (const [name, methods] of /** @type {const} */ ([['config', ['listDevices', 'getDevice', 'updateRuntime', 'purgeDevice', 'on']], ['store', ['ingest', 'saveProcs', 'hasHistory']]])) {
      for (const m of methods) {
        if (typeof options[name]?.[m] !== 'function') throw new TypeError(`createConnectionManager: \`${name}.${m}\` is required`);
      }
    }
    if (typeof options.hostNames !== 'function') throw new TypeError('createConnectionManager: `hostNames` (a synchronous function) is required');
    this.config = options.config;
    this.store = options.store;
    this.hostNames = options.hostNames;
    this.spawn = options.spawn ?? nodeSpawn;
    this.clock = options.clock ?? Date.now;
    this.timers = options.timers ?? { setTimeout, clearTimeout };
    this.logSink = options.log ?? (() => {});
    this.errorSink = options.onError ?? ((e) => console.error('[connect]', e));
    this.o = {
      silenceMs: options.silenceMs ?? DEFAULTS.silenceMs,
      helloTimeoutMs: options.helloTimeoutMs ?? 30_000,
      retryMinMs: options.retryMinMs ?? DEFAULTS.retryMinMs,
      retryMaxMs: options.retryMaxMs ?? DEFAULTS.retryMaxMs,
      killGraceMs: options.killGraceMs ?? 2000,
      commandTimeoutMs: options.commandTimeoutMs ?? 30_000,
      installTimeoutMs: options.installTimeoutMs ?? 120_000,
      purgeIntervalMs: options.purgeIntervalMs ?? 600_000,
      connectTimeoutSec: options.connectTimeoutSec ?? 10,
      aliveIntervalSec: options.aliveIntervalSec ?? 5,
      aliveCountMax: options.aliveCountMax ?? 3,
      homeDir: options.homeDir ?? homedir(),
      platform: options.platform ?? process.platform,
    };
    const helper = options.helper ?? { build: buildHelperProgram, version: helperProgramVersion };
    this.helperVersion = helper.version;
    this.buildCache = makeBuildCache(helper);
    /** @type {Map<string, DeviceRunner>} */
    this.runners = new Map();
    /** @type {Map<string, Promise<void>>} the tail of each device's serial lock */
    this.chains = new Map();
    /** @type {Map<string, number>} queued or running locked operations per device */
    this.busy = new Map();
    /** @type {Set<string>} devices that already have a converge queued */
    this.convergeQueued = new Set();
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map(MANAGER_EVENTS.map((e) => [e, new Set()]));
    this.started = false;
    this.stopped = false;
    this.abortAll = new AbortController();
    /** @type {null|(() => void)} */
    this.unsubscribe = null;
    this.purgeTimer = null;
  }

  // ------------------------------------------------------------ events and logging

  /**
   * Subscribe to `status`, `sample`, `procs` or `devices`. A listener that throws is reported and ignored.
   * @param {'status'|'sample'|'procs'|'devices'} event
   * @param {(payload: any) => void} listener
   * @returns {() => void} unsubscribe
   */
  on(event, listener) {
    const set = this.listeners.get(event);
    if (!set) throw new TypeError(`unknown event "${String(event)}" (one of ${MANAGER_EVENTS.join(', ')})`);
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    set.add(listener);
    return () => { set.delete(listener); };
  }

  /** @param {string} event @param {object} payload */
  emit(event, payload) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        fn(payload);
      } catch (error) {
        this.report(error);
      }
    }
  }

  /** @param {unknown} error */
  report(error) {
    try { this.errorSink(error); } catch { /* the sink must not break the manager */ }
  }

  /** @param {{event: string, deviceId?: string}} entry */
  log(entry) {
    try { this.logSink({ at: this.clock(), ...entry }); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------ the ssh guards (the only place ssh is set up)

  /**
   * Is it allowed to start ssh for this device id? The id must follow the naming rule AND be a name
   * the SSH configuration defines. Anything else fails closed (also when reading the names throws).
   * @param {string} id
   * @returns {null|'invalid_id'|'not_in_ssh_config'} null = allowed, otherwise why not
   */
  sshRefusal(id) {
    if (!isValidDeviceId(id)) return 'invalid_id';
    let names;
    try {
      names = this.hostNames();
    } catch {
      return 'not_in_ssh_config';
    }
    if (names && typeof names.then === 'function') names.then(undefined, () => {});
    if (!Array.isArray(names) || !names.includes(id)) return 'not_in_ssh_config';
    return null;
  }

  /**
   * The command, argument array and options for one ssh call to a device, or `{blocked}` when the
   * guards refuse. The id is one element of the array; no shell string is built.
   * @param {string} id @param {readonly string[]} remoteArgs
   * @returns {{command: string, args: string[], spawnOptions: object}|{blocked: string}}
   */
  sshSpec(id, remoteArgs) {
    const refusal = this.sshRefusal(id);
    if (refusal) {
      this.log({ event: 'ssh_refused', deviceId: String(id).slice(0, 80), reason: refusal });
      return { blocked: refusal };
    }
    return {
      command: SSH_BINARY,
      args: buildSshArgs(id, remoteArgs, {
        connectTimeoutSec: this.o.connectTimeoutSec,
        aliveIntervalSec: this.o.aliveIntervalSec,
        aliveCountMax: this.o.aliveCountMax,
      }),
      spawnOptions: { env: sshEnvironment() },
    };
  }

  /**
   * Run one short command on a device and wait for its end.
   * @param {string} id @param {string[]} remoteArgs
   * @param {{stdin?: string|Buffer, timeoutMs?: number, signal?: AbortSignal}} [opts]
   * @returns {Promise<any>} a ProcResult, or `{blocked: reason}` without starting anything
   */
  async runRemote(id, remoteArgs, opts = {}) {
    const spec = this.sshSpec(id, remoteArgs);
    if ('blocked' in spec) return { blocked: spec.blocked };
    return runOnce({
      spawn: this.spawn,
      command: spec.command,
      args: spec.args,
      spawnOptions: spec.spawnOptions,
      stdin: opts.stdin,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal ?? this.abortAll.signal,
      killGraceMs: this.o.killGraceMs,
      timers: this.timers,
    });
  }

  /**
   * How to start the collector on a remote device.
   * @param {string} id @param {'mac'|'windows'} kind
   * @returns {{command: string, args: string[], spawnOptions: object, stdin: string}|{blocked: string}}
   */
  remoteCollectorSpec(id, kind) {
    const remote = kind === 'mac' ? macRemoteCommand : winRemoteCommand;
    const spec = this.sshSpec(id, remote);
    if ('blocked' in spec) return spec;
    return { ...spec, stdin: kind === 'mac' ? readMacScript() : winStdinPayload() };
  }

  /**
   * How to start the collector on the hub's own machine: no ssh.
   * @param {'mac'|'windows'} kind
   */
  localCollectorSpec(kind) {
    const env = { ...process.env, HOME: this.o.homeDir };
    if (kind === 'mac') {
      // detached: the collector (a shell that starts perl, osascript, iostat and the helper) gets a process
      // group of its own, so ending the session can signal the whole tree and not only the shell.
      const spawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], env, detached: true };
      return { command: macLocalCommand[0], args: macLocalCommand.slice(1), spawnOptions, stdin: null };
    }
    return { command: winRemoteCommand[0], args: winRemoteCommand.slice(1), spawnOptions: { env }, stdin: winStdinPayload() };
  }

  /** The helper program, built once per hub run. @param {boolean} [force] */
  buildHelper(force = false) {
    return this.buildCache.ensure(force);
  }

  // ------------------------------------------------------------ status

  /**
   * @param {string} deviceId
   * @returns {null|ReturnType<DeviceRunner['view']>} null for a device that is not listed (or not started)
   */
  getStatus(deviceId) {
    return this.runners.get(deviceId)?.view() ?? null;
  }

  /** Runtime state of every listed device. @returns {Array<ReturnType<DeviceRunner['view']>>} */
  snapshot() {
    return [...this.runners.values()].map((r) => r.view());
  }

  // ------------------------------------------------------------ the per-device lock

  /**
   * Run `fn` after everything queued before it for this device (start, stop, clean-up, reinstall
   * preparation), never alongside it. This is what keeps one session per device while the list changes.
   * @template T @param {string} id @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  exclusive(id, fn) {
    this.busy.set(id, (this.busy.get(id) ?? 0) + 1);
    const prev = this.chains.get(id) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => undefined, () => undefined).then(() => {
      const left = (this.busy.get(id) ?? 1) - 1;
      if (left <= 0) { this.busy.delete(id); if (this.chains.get(id) === tail) this.chains.delete(id); } else this.busy.set(id, left);
    });
    this.chains.set(id, tail);
    return run;
  }

  /** Make the runner for `id` match the config. Coalesces repeated calls. @param {string} id */
  scheduleConverge(id) {
    if (this.convergeQueued.has(id)) return;
    this.convergeQueued.add(id);
    this.exclusive(id, async () => {
      this.convergeQueued.delete(id);
      await this.converge(id);
    }).catch((error) => this.report(error));
  }

  /** @param {string} id */
  async converge(id) {
    const device = this.config.getDevice(id, { includeRemoved: true });
    const wanted = !this.stopped && device !== null && device.removedAt === null;
    const runner = this.runners.get(id);
    if (wanted && !runner) {
      const r = new DeviceRunner(this, device);
      this.runners.set(id, r);
      r.start();
      this.log({ event: 'device_started', deviceId: id });
    } else if (!wanted && runner) {
      await runner.stop();
      this.runners.delete(id);
      this.log({ event: 'device_stopped', deviceId: id });
      if (!this.stopped && device !== null) await this.cleanupHelper(id);
    }
  }

  scheduleAll() {
    const ids = new Set(this.runners.keys());
    for (const d of this.config.listDevices({ includeRemoved: true })) ids.add(d.id);
    for (const id of ids) this.scheduleConverge(id);
  }

  // ------------------------------------------------------------ lifecycle

  /** Start collecting from every listed device and follow the device list. Resolves when the runners exist. */
  async start() {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribe = this.config.on('devices', () => { if (!this.stopped) this.scheduleAll(); });
    this.scheduleAll();
    await this.settled();
    this.purgeExpired();
    this.armPurgeTimer();
  }

  /** Wait for every queued per-device operation. */
  async settled() {
    for (let i = 0; i < 100 && this.chains.size > 0; i += 1) await Promise.all([...this.chains.values()]);
  }

  /** Ends every session and every command in flight, and resolves when no child process is left. */
  async stop() {
    if (this.stopped) { await this.settled(); return; }
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.purgeTimer) this.timers.clearTimeout(this.purgeTimer);
    this.purgeTimer = null;
    this.abortAll.abort();
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    await this.settled();
    this.runners.clear();
  }

  // ------------------------------------------------------------ helper operations

  /**
   * Install the helper on one device again, now (spec 10.1: POST /api/devices/:id/helper). The device's
   * session is ended, the helper is built again and copied, and collecting resumes.
   * @param {string} deviceId
   * @returns {Promise<{ok: boolean, reason?: string, helper: {state: string, reason: string|null, leftover: boolean}|null}>}
   *   never rejects. `reason`: `not_found` (no such listed device) | `not_needed` (not a Mac) | `unreachable` |
   *   `auth_failed` | `unsupported` | `failed` (the helper step ran and failed; see `helper.reason`) | `stopped`
   */
  async reinstallHelper(deviceId) {
    const runner = this.runners.get(deviceId);
    if (!runner || this.stopped) return { ok: false, reason: 'not_found', helper: null };
    return runner.requestReinstall();
  }

  /**
   * Delete ~/.fleet-dash/ on every Mac that has one: listed and removed devices, and the hub itself.
   * Meant for a manager that is not started (the uninstall command) - when sessions are running, each
   * device's session is ended first (one session at a time) and collecting resumes afterwards.
   * @returns {Promise<{cleaned: string[], failed: Array<{deviceId: string, reason: string}>}>}
   */
  async removeHelperEverywhere() {
    /** @type {string[]} */
    const cleaned = [];
    /** @type {Array<{deviceId: string, reason: string}>} */
    const failed = [];
    for (const d of this.config.listDevices({ includeRemoved: true })) {
      if (this.stopped) break;
      const r = await this.exclusive(d.id, async () => {
        const runner = this.runners.get(d.id);
        if (runner) { await runner.stop(); this.runners.delete(d.id); }
        return this.cleanupHelper(d.id);
      });
      if (r.skipped) continue;
      if (r.ok) cleaned.push(d.id);
      else failed.push({ deviceId: d.id, reason: r.reason });
      if (this.started && !this.stopped) this.scheduleConverge(d.id);
    }
    return { cleaned, failed };
  }

  /**
   * Delete the helper folder of one device and record the outcome (`leftover`). Only Macs are touched.
   * Must run inside the device's lock.
   * @param {string} id
   * @returns {Promise<{skipped: true}|{ok: true}|{ok: false, reason: string}>}
   */
  async cleanupHelper(id) {
    const d = this.config.getDevice(id, { includeRemoved: true });
    if (!d || d.kind !== 'mac') return { skipped: true };
    const r = d.local
      ? localRemove(this.o.homeDir)
      : await remoteRemove((args, opts) => this.runRemote(id, args, opts), this.o.commandTimeoutMs, this.abortAll.signal);
    try {
      this.config.updateRuntime(id, { helper: r.ok ? { state: 'pending', reason: null, leftover: false } : { state: d.helper.state, reason: d.helper.reason, leftover: true } });
    } catch (error) {
      this.report(error);
    }
    this.log({ event: r.ok ? 'helper_removed' : 'helper_leftover', deviceId: id, ...(r.ok ? {} : { reason: r.reason }) });
    return r;
  }

  // ------------------------------------------------------------ forgetting removed devices (spec 3.4)

  /**
   * Forget removed devices whose history is completely gone (`config.purgeDevice`). A device that
   * still has a helper file on it (`leftover`) is kept: the uninstall command needs its record.
   * @returns {string[]} the ids that were purged
   */
  purgeExpired() {
    /** @type {string[]} */
    const purged = [];
    let devices;
    try {
      devices = this.config.listDevices({ includeRemoved: true });
    } catch (error) {
      this.report(error);
      return purged;
    }
    for (const d of devices) {
      if (d.removedAt === null || this.runners.has(d.id) || (this.busy.get(d.id) ?? 0) > 0 || d.helper.leftover) continue;
      try {
        if (this.store.hasHistory(d.id)) continue;
        this.config.purgeDevice(d.id);
        purged.push(d.id);
        this.log({ event: 'device_purged', deviceId: d.id });
      } catch (error) {
        this.report(error);
      }
    }
    return purged;
  }

  armPurgeTimer() {
    if (this.stopped) return;
    this.purgeTimer = this.timers.setTimeout(() => {
      this.purgeTimer = null;
      this.purgeExpired();
      this.armPurgeTimer();
    }, this.o.purgeIntervalMs);
    this.purgeTimer?.unref?.();
  }
}
