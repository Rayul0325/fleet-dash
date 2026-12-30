// One device's loop: probe the kind, look after the macOS helper, collect, and when the
// session is lost wait and begin again. Everything for one device is sequential in this one
// loop, so there is never a second process for the same device (spec 11).
//
// State machine (spec 3.2):
//   connecting   first attempt, and the first attempt after a request to reconnect
//   online       a valid `hello` arrived
//   unreachable  timeout, refusal, no route, name resolution, a dead or silent session, a name the
//                SSH configuration does not define; retried with 5 s .. 60 s back-off
//   auth_failed  key rejected / host key unknown / host key changed; retried every 60 s
//   unsupported  neither a Mac nor Windows; retried every 60 s
// While a device is in one of the three failure states a retry does NOT flip it back to
// `connecting`: the status only changes when an attempt has a result, so the screen does not
// flicker for a machine that stays down.

import {
  DEFAULTS,
  computeDerived,
  derivedSeriesNames,
  isFastName,
  parseDeviceLine,
  parseSeriesName,
} from '../contract.js';
import { HELPER_REASONS, localInstall, localVersion, reasonForBuild, remoteInstall, remoteVersion } from './helper.js';
import { PROBE_COMMAND, classifySshFailure, parseProbeOutput } from './ssh.js';
import { startProcess } from './proc.js';

/**
 * How long to wait before the next attempt (spec 3.2).
 * @param {'unreachable'|'auth_failed'|'unsupported'} status
 * @param {number} failures  consecutive failures including the one that just happened (>= 1)
 * @param {number} [min]  default DEFAULTS.retryMinMs
 * @param {number} [max]  default DEFAULTS.retryMaxMs
 * @returns {number} milliseconds
 */
export function nextRetryDelay(status, failures, min = DEFAULTS.retryMinMs, max = DEFAULTS.retryMaxMs) {
  if (status === 'unreachable') return Math.min(max, min * 2 ** Math.max(0, failures - 1));
  return max;
}

// `isFastName` lives in hub/contract.js (one rule, shared with the screen); re-exported for hub/connect/index.js.
export { isFastName };

/** @param {string} derived e.g. ram/main/usedPct @param {Set<string>} series @returns {string[]} the value names it is computed from */
function ingredientsOf(derived, series) {
  const p = parseSeriesName(derived);
  if (!p) return [];
  const used = `${p.family}/${p.target}/used`;
  let total = `${p.family}/${p.target}/total`;
  if (p.family === 'vram' && !series.has(total)) total = 'ram/main/total';
  return [used, total];
}

/** @param {string} platform */
function kindOfPlatform(platform) {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  return 'unsupported';
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * @typedef {{status: 'unreachable'|'auth_failed'|'unsupported', reason: string|null, detail: string}} Failure
 */

export class DeviceRunner {
  /**
   * @param {import('./manager.js').ConnectionManager} mgr
   * @param {import('../config/index.js').Device} device
   */
  constructor(mgr, device) {
    this.mgr = mgr;
    this.id = device.id;
    this.local = device.local === true;
    /** @type {'connecting'|'online'|'unreachable'|'auth_failed'|'unsupported'} */
    this.status = 'connecting';
    /** @type {string|null} */
    this.statusReason = null;
    this.detail = /** @type {string|null} */ (null);
    this.helper = { ...device.helper };
    this.lastSeenAt = device.lastSeenAt ?? null;
    this.kind = device.kind;
    this.badLines = 0;
    this.unlisted = 0;
    this.samples = 0;
    this.sessions = 0;
    this.failures = 0;
    this.stopped = false;
    this.forceInstall = false;
    /** @type {Array<(r: any) => void>} */
    this.waiters = [];
    /** @type {AbortController|null} */
    this.cycle = null;
    /** @type {Promise<void>|null} */
    this.loopPromise = null;
    // per session
    this.series = /** @type {string[]} */ ([]);
    this.seriesSet = new Set();
    this.fastNames = /** @type {string[]} */ ([]);
    this.known = /** @type {Record<string, number>} */ ({});
    this.helloSeen = false;
  }

  // ------------------------------------------------------------ public

  start() {
    this.persist({ statusReason: null });
    this.emitStatus();
    this.mgr.log({ event: 'status', deviceId: this.id, status: this.status, statusReason: null });
    this.loopPromise = this.loop();
  }

  /** Ends whatever is running and resolves when the loop has finished. */
  async stop() {
    this.stopped = true;
    this.interrupt();
    await this.loopPromise;
    this.flushWaiters({ ok: false, reason: 'stopped' });
  }

  /** Cut the current session or wait short; the loop goes on with a fresh attempt. */
  interrupt() {
    this.cycle?.abort();
  }

  /** @returns {Promise<{ok: boolean, reason?: string, helper: {state: string, reason: string|null, leftover: boolean}}>} */
  requestReinstall() {
    if (this.stopped) return Promise.resolve({ ok: false, reason: 'stopped', helper: { ...this.helper } });
    if (this.kind === 'windows' || this.kind === 'unsupported') return Promise.resolve({ ok: false, reason: 'not_needed', helper: { ...this.helper } });
    this.forceInstall = true;
    const p = new Promise((resolve) => this.waiters.push(resolve));
    this.interrupt();
    return /** @type {Promise<any>} */ (p);
  }

  view() {
    return {
      deviceId: this.id,
      status: this.status,
      statusReason: this.statusReason,
      helper: { ...this.helper },
      lastSeenAt: this.lastSeenAt,
      kind: this.kind,
      detail: this.detail,
      badLines: this.badLines,
      unlisted: this.unlisted,
      samples: this.samples,
      sessions: this.sessions,
    };
  }

  // ------------------------------------------------------------ plumbing

  /** @param {Record<string, unknown>} fields */
  persist(fields) {
    try {
      this.mgr.config.updateRuntime(this.id, fields);
    } catch (error) {
      this.mgr.report(error);
    }
  }

  emitStatus() {
    if (this.stopped) return;
    this.mgr.emit('status', {
      deviceId: this.id,
      status: this.status,
      statusReason: this.statusReason,
      helper: { ...this.helper },
      lastSeenAt: this.lastSeenAt,
    });
  }

  /** @param {typeof this.status} status @param {string|null} [reason] @param {string|null} [detail] */
  setStatus(status, reason = null, detail = null) {
    if (this.stopped) return;
    const changed = this.status !== status || this.statusReason !== reason;
    this.status = status;
    this.statusReason = reason;
    this.detail = detail;
    if (!changed) return;
    this.persist({ statusReason: reason });
    this.emitStatus();
    this.mgr.log({ event: 'status', deviceId: this.id, status, statusReason: reason, detail });
  }

  /** @param {{state: string, reason: string|null, leftover: boolean}} helper */
  setHelper(helper) {
    if (this.stopped) return;
    const next = { state: helper.state, reason: helper.state === 'failed' ? helper.reason : null, leftover: helper.leftover };
    if (same(this.helper, next)) return;
    this.helper = next;
    this.persist({ helper: next });
    this.emitStatus();
    this.mgr.log({ event: 'helper', deviceId: this.id, state: next.state, reason: next.reason });
  }

  /** @param {any} result */
  flushWaiters(result) {
    const list = this.waiters.splice(0);
    for (const w of list) w({ ...result, helper: { ...this.helper } });
  }

  /** @param {number} ms @param {AbortSignal} signal */
  sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) { resolve(undefined); return; }
      const timers = this.mgr.timers;
      const onAbort = () => { timers.clearTimeout(timer); resolve(undefined); };
      const timer = timers.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(undefined); }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ------------------------------------------------------------ the loop

  async loop() {
    while (!this.stopped) {
      const cycle = new AbortController();
      this.cycle = cycle;
      /** @type {any} */
      let r;
      try {
        r = await this.attempt(cycle.signal);
      } catch (error) {
        this.mgr.report(error);
        r = { status: 'unreachable', reason: null, detail: `internal: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (this.stopped) break;
      if (r.interrupted) {
        if (this.status === 'online') this.setStatus('connecting');
        continue;
      }
      this.failures = r.status === 'unreachable' ? this.failures + 1 : 0;
      this.setStatus(r.status, r.reason, r.detail);
      this.flushWaiters({ ok: false, reason: r.status });
      const delay = nextRetryDelay(r.status, this.failures, this.mgr.o.retryMinMs, this.mgr.o.retryMaxMs);
      await this.sleep(delay, cycle.signal);
    }
  }

  /**
   * One pass: kind -> helper -> collect. Resolves with why it ended.
   * @param {AbortSignal} signal
   * @returns {Promise<Failure & {interrupted?: undefined} | {interrupted: true}>}
   */
  async attempt(signal) {
    const mgr = this.mgr;
    /** @type {string} */
    let kind;
    if (this.local) {
      kind = kindOfPlatform(mgr.o.platform);
    } else {
      const probe = await this.probe(signal);
      if ('interrupted' in probe) return { interrupted: true };
      if ('failure' in probe) return probe.failure;
      kind = probe.kind;
    }
    if (signal.aborted) return { interrupted: true };
    this.kind = /** @type {any} */ (kind);
    this.persist({ kind });

    if (kind !== 'mac' && kind !== 'windows') {
      this.setHelper({ state: 'not_needed', reason: null, leftover: false });
      return { status: 'unsupported', reason: null, detail: `kind: ${kind}` };
    }
    if (kind === 'mac') {
      const h = await this.helperStep(signal);
      if (h && 'interrupted' in h) return { interrupted: true };
      if (h && 'failure' in h) return h.failure;
    } else {
      this.setHelper({ state: 'not_needed', reason: null, leftover: false });
      this.flushWaiters({ ok: false, reason: 'not_needed' });
    }
    if (signal.aborted) return { interrupted: true };
    return this.collect(/** @type {'mac'|'windows'} */ (kind), signal);
  }

  // ------------------------------------------------------------ step 1: what is it?

  /**
   * @param {AbortSignal} signal
   * @returns {Promise<{kind: 'mac'|'windows'|'unsupported'}|{failure: Failure}|{interrupted: true}>}
   */
  async probe(signal) {
    const r = await this.mgr.runRemote(this.id, [PROBE_COMMAND], { timeoutMs: this.mgr.o.commandTimeoutMs, signal });
    if (r.blocked) return { failure: { status: 'unreachable', reason: null, detail: r.blocked } };
    if (r.killReason === 'abort') return { interrupted: true };
    if (r.error) return { failure: { status: 'unreachable', reason: null, detail: `spawn: ${r.error.message}` } };
    if (r.killReason === 'timeout') return { failure: { status: 'unreachable', reason: null, detail: 'probe timeout' } };
    if (r.code === 255) {
      const c = classifySshFailure(r.stderr);
      return { failure: { status: c.status, reason: c.reason, detail: r.stderr.trim().slice(-200) } };
    }
    if (r.code !== 0 && r.stdout.trim() === '') {
      return { failure: { status: 'unreachable', reason: null, detail: `probe exit ${r.code}: ${r.stderr.trim().slice(-200)}` } };
    }
    return { kind: parseProbeOutput(r.stdout) };
  }

  // ------------------------------------------------------------ step 2: the helper (macOS only)

  /**
   * Compare versions, build and copy when needed. A helper problem is recorded and never stops
   * the attempt; only a lost connection or an interruption does.
   * @param {AbortSignal} signal
   * @returns {Promise<null|{failure: Failure}|{interrupted: true}>}
   */
  async helperStep(signal) {
    const mgr = this.mgr;
    const force = this.forceInstall;
    this.forceInstall = false;
    const hubVersion = mgr.helperVersion;

    if (!force) {
      let current;
      if (this.local) {
        current = { kind: 'ok', version: localVersion(mgr.o.homeDir) };
      } else {
        current = await remoteVersion((args, opts) => mgr.runRemote(this.id, args, opts), mgr.o.commandTimeoutMs, signal);
      }
      if (current.kind === 'aborted') return { interrupted: true };
      if (current.kind === 'blocked') return { failure: { status: 'unreachable', reason: null, detail: current.reason } };
      if (current.kind === 'failed') return { failure: { status: current.status, reason: current.reason, detail: current.detail } };
      if (current.version === hubVersion) {
        this.setHelper({ state: 'installed', reason: null, leftover: false });
        this.flushWaiters({ ok: true });
        return null;
      }
    }

    this.setHelper({ state: 'pending', reason: null, leftover: false });
    const built = await mgr.buildHelper(force);
    if (signal.aborted) return { interrupted: true };
    if (!built.ok) {
      this.setHelper({ state: 'failed', reason: reasonForBuild(built.reason), leftover: false });
      mgr.log({ event: 'helper_build_failed', deviceId: this.id, reason: built.reason });
      this.flushWaiters({ ok: false, reason: 'failed' });
      return null;
    }

    let result;
    if (this.local) {
      result = localInstall(mgr.o.homeDir, built);
    } else {
      result = await remoteInstall((args, opts) => mgr.runRemote(this.id, args, opts), built, mgr.o.installTimeoutMs, signal);
      if ('aborted' in result && result.aborted) return { interrupted: true };
    }
    if (result.ok) this.setHelper({ state: 'installed', reason: null, leftover: false });
    else this.setHelper({ state: 'failed', reason: HELPER_REASONS[result.reason] ?? HELPER_REASONS.copy_failed, leftover: false });
    this.flushWaiters({ ok: result.ok, reason: result.ok ? undefined : 'failed' });
    return null;
  }

  // ------------------------------------------------------------ step 3: collect

  /**
   * Run the collector until the session ends. Always resolves with the reason it ended.
   * @param {'mac'|'windows'} kind @param {AbortSignal} signal
   * @returns {Promise<Failure | {interrupted: true}>}
   */
  async collect(kind, signal) {
    const mgr = this.mgr;
    let spec;
    try {
      spec = this.local ? mgr.localCollectorSpec(kind) : mgr.remoteCollectorSpec(this.id, kind);
    } catch (error) {
      mgr.report(error);
      return { status: 'unreachable', reason: null, detail: `collector script unreadable: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (spec.blocked) return { status: 'unreachable', reason: null, detail: spec.blocked };

    this.sessions += 1;
    this.helloSeen = false;
    this.known = {};
    /** @type {null|'hello_timeout'|'silence'|'unsupported'} */
    let endedBecause = null;
    let timer = null;
    /** @type {{kill: (r?: any) => void}|null} */
    let proc = null;
    const arm = (ms, why) => {
      if (timer) mgr.timers.clearTimeout(timer);
      timer = mgr.timers.setTimeout(() => {
        endedBecause = why;
        proc?.kill('timeout');
      }, ms);
    };

    const onLine = (line) => {
      if (this.stopped) return;
      const ts = mgr.clock();
      const parsed = parseDeviceLine(line);
      if (!parsed.ok) { this.badLines += 1; return; }
      const msg = parsed.msg;
      if (msg.t === 'hello') {
        if (this.onHello(msg)) {
          endedBecause = 'unsupported';
          if (timer) mgr.timers.clearTimeout(timer);
          timer = null;
          proc?.kill('kill');
          return;
        }
      } else if (!this.helloSeen) {
        this.badLines += 1; // data before the hello is a protocol error
        return;
      } else if (msg.t === 's') this.onSample(msg, ts);
      else if (msg.t === 'p') this.onProcs(msg, ts);
      else if (msg.t === 'spec') this.onSpec(msg);
      arm(mgr.o.silenceMs, 'silence');
    };

    const started = startProcess({
      spawn: mgr.spawn,
      command: spec.command,
      args: spec.args,
      spawnOptions: spec.spawnOptions,
      stdin: spec.stdin,
      keepStdin: true,
      onLine,
      onOversize: () => { this.badLines += 1; },
      killGraceMs: mgr.o.killGraceMs,
      killGroup: this.local, // the hub's own collector is a tree of processes; an ssh session is one process
      timers: mgr.timers,
      signal,
    });
    proc = started;
    arm(mgr.o.helloTimeoutMs, 'hello_timeout');
    const res = await started.done;
    if (timer) mgr.timers.clearTimeout(timer);
    this.helloSeen = false;

    if (this.stopped || signal.aborted) return { interrupted: true };
    if (endedBecause === 'unsupported') return { status: 'unsupported', reason: null, detail: 'the collector reports kind unsupported' };
    if (endedBecause) return { status: 'unreachable', reason: null, detail: endedBecause };
    const tail = res.stderr.trim().slice(-200);
    if (res.error) return { status: 'unreachable', reason: null, detail: `spawn: ${res.error.message}` };
    if (!this.local && res.code === 255) {
      const c = classifySshFailure(res.stderr);
      return { status: c.status, reason: c.reason, detail: tail };
    }
    return { status: 'unreachable', reason: null, detail: `session ended (exit ${res.code ?? res.signal}): ${tail}` };
  }

  // ------------------------------------------------------------ lines

  /**
   * @param {import('../contract.js').HelloLine} msg
   * @returns {boolean} true when the device says it is an unsupported kind (end the session)
   */
  onHello(msg) {
    const mgr = this.mgr;
    let prev = null;
    try { prev = mgr.config.getDevice(this.id, { includeRemoved: true }); } catch (error) { mgr.report(error); }
    const changed = !prev || prev.kind !== msg.kind || !same(prev.spec, msg.spec) || !same(prev.series, msg.series);
    this.persist({ kind: msg.kind, spec: msg.spec, series: msg.series });
    this.kind = msg.kind;
    this.series = msg.series;
    this.seriesSet = new Set(msg.series);
    this.fastNames = msg.series.filter(isFastName);
    this.known = {};
    this.helloSeen = true;
    this.failures = 0;
    if (changed) mgr.emit('devices', {});
    if (msg.kind === 'unsupported') return true;
    if (msg.kind !== 'mac') this.setHelper({ state: 'not_needed', reason: null, leftover: false });
    this.setStatus('online');
    return false;
  }

  /**
   * One `s` line: stamp, filter by series, add what the device read last time for slow values,
   * decide "read failed", compute the hub's own values, store, announce.
   * @param {import('../contract.js').SampleLine} msg @param {number} ts
   */
  onSample(msg, ts) {
    const mgr = this.mgr;
    /** @type {Record<string, number>} */
    const v = {};
    for (const [name, value] of Object.entries(msg.v)) {
      if (this.seriesSet.has(name)) v[name] = value;
      else this.unlisted += 1; // not in series: "cannot measure", never stored
    }
    /** @type {Set<string>} */
    const failed = new Set();
    for (const name of msg.f) if (this.seriesSet.has(name) && !Object.hasOwn(v, name)) failed.add(name);
    for (const name of this.fastNames) if (!Object.hasOwn(v, name)) failed.add(name); // simply missing from a fast line

    for (const name of failed) delete this.known[name];
    Object.assign(this.known, v);

    const derived = computeDerived(v, this.series, this.known);
    /** @type {Set<string>} */
    const derivedFailed = new Set(derived.failed);
    // computeDerived stays silent when neither ingredient is in this line; a derived value of the
    // fast group whose ingredient failed this round must still be reported as failed.
    for (const d of derivedSeriesNames(this.series)) {
      if (Object.hasOwn(derived.values, d) || derivedFailed.has(d)) continue;
      if (ingredientsOf(d, this.seriesSet).some((n) => failed.has(n))) derivedFailed.add(d);
    }

    const values = { ...v, ...derived.values };
    const f = [...new Set([...failed, ...derivedFailed])];
    this.samples += 1;
    this.lastSeenAt = ts;
    this.persist({ lastSeenAt: ts });
    try {
      mgr.store.ingest(this.id, ts, values, f);
    } catch (error) {
      mgr.report(error);
    }
    mgr.emit('sample', { deviceId: this.id, ts, v: { ...values }, f: [...f] });
  }

  /** @param {import('../contract.js').ProcsLine} msg @param {number} ts */
  onProcs(msg, ts) {
    const mgr = this.mgr;
    const snapshot = { cpu: msg.cpu, ram: msg.ram, gpu: msg.gpu };
    try {
      mgr.store.saveProcs(this.id, ts, snapshot);
    } catch (error) {
      mgr.report(error);
    }
    mgr.emit('procs', { deviceId: this.id, ts, cpu: msg.cpu, ram: msg.ram, gpu: msg.gpu });
  }

  /** @param {import('../contract.js').SpecLine} msg */
  onSpec(msg) {
    const mgr = this.mgr;
    let prev = null;
    try { prev = mgr.config.getDevice(this.id, { includeRemoved: true }); } catch (error) { mgr.report(error); }
    this.persist({ spec: msg.spec });
    if (!prev || !same(prev.spec, msg.spec)) mgr.emit('devices', {});
  }
}
