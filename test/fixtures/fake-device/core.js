// The heart of the fake device: it plays a fleet-dash device (spec 4.5 lines on standard
// output) and nothing else. It has no process or stream code of its own: everything goes
// through the four callbacks it is given, so the same core runs as a real child process
// (fake-device.js), or inside the test process behind a stream pair (index.js, "inproc").
//
// It never reads the real machine. Values are made up: deterministic, slowly varying (sine
// plus a small seeded wobble) and plausible for their unit, so a later development mode can
// let several of these run for as long as it likes.

import { parseSeriesName } from '../../../hub/contract.js';

/**
 * @typedef {number | {base: number, amp?: number, periodMs?: number}} ValueSpec
 *   a constant, or a slow sine around `base` (period default 5 minutes)
 *
 * @typedef {object} FakeOptions
 * @property {'mac'|'windows'|'unsupported'} [kind]  what `hello` announces (default 'mac')
 * @property {string[]} [series]        the names announced in `hello` (default: a plausible list for the kind)
 * @property {Record<string, unknown>} [spec]  the spec card sent in `hello` (default: a plausible one)
 * @property {number} [intervalMs]      time between `s` lines (default 2000)
 * @property {number} [procsIntervalMs] time between `p` lines (default 10000; 0 = never)
 * @property {number} [slowEvery]       the slow group (disk usage, battery, uptime, ssd, ram total on
 *                                      Windows) is only in every Nth `s` line, starting with the first
 *                                      (default 30, i.e. once a minute at 2 s)
 * @property {number} [helloDelayMs]    wait before `hello` (an idle Windows machine needs up to 8 s)
 * @property {boolean} [noHello]        never send `hello` (the session just sits there)
 * @property {string[]} [raw]           with `noHello`: raw lines written immediately instead
 * @property {Record<string, ValueSpec>} [values]  per-name override of the generated value
 * @property {string[]} [failed]        names always reported in `f` and left out of `v` (read failed)
 * @property {Array<{round: number, names: string[]}>} [failedRounds]  names that fail in one particular round only
 * @property {string[]} [missing]       names left out of `v` AND `f` ("simply missing")
 * @property {number} [silentAfterSamples]  stop writing anything after this many `s` lines (process stays alive)
 * @property {Array<{beforeRound: number, line: string}>} [garbage]  raw lines written before round N
 * @property {{afterMs?: number, code?: number, stderr?: string}} [exit]  print `stderr`, then end with `code` (ssh-like: 255)
 * @property {{afterSamples: number, code?: number, stderr?: string}} [die]  after this many `s` lines print `stderr` and end
 *                                      (a link that dies while the device was online; code default 255)
 * @property {boolean} [hot]            values above every default warning threshold (spec 8)
 * @property {boolean} [korean]         add Korean volume names and Korean process names
 * @property {number} [seed]            makes the wobble differ between devices (default 1)
 * @property {number} [procsTop]        rows per process list (default 5)
 */

const GB = 1024 ** 3;

/** Default announced series per kind: what the real collectors announce, shortened. */
export function defaultSeries(kind) {
  if (kind === 'windows') {
    return [
      'cpu/total/usage', 'cpu/core0/usage', 'cpu/core1/usage',
      'ram/main/used', 'ram/main/swapUsed', 'ram/main/total',
      'disk/C/used', 'disk/C/total', 'disk/all/readRate', 'disk/all/writeRate',
      'net/Wi-Fi/rxRate', 'net/Wi-Fi/txRate',
      'uptime/main/seconds',
      'gpu/0/usage', 'gpu/0/temp', 'gpu/0/power', 'gpu/0/fan', 'vram/0/used', 'vram/0/total',
      'ssd/disk1/health',
    ];
  }
  return [
    'cpu/total/usage', 'cpu/total/load1', 'gpu/0/usage', 'vram/0/used',
    'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/pressure',
    'disk/all/readRate', 'disk/all/writeRate', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total',
    'net/en0/rxRate', 'net/en0/txRate',
    'battery/main/percent', 'battery/main/charging', 'battery/main/health',
    'uptime/main/seconds',
  ];
}

/** Korean extras added by `korean: true`. */
export const KOREAN_SERIES = Object.freeze(['disk/데이터 볼륨/used', 'disk/데이터 볼륨/total']);

/** @param {'mac'|'windows'|'unsupported'} kind @param {boolean} korean */
export function defaultSpec(kind, korean = false) {
  return {
    model: kind === 'windows' ? 'Fake Tower PC' : 'Fake Mac',
    chip: kind === 'windows' ? 'Fake CPU 24-core' : 'Fake Silicon',
    cores: kind === 'windows' ? 24 : 12,
    ramTotal: (kind === 'windows' ? 64 : 32) * GB,
    gpus: [{ name: kind === 'windows' ? 'Fake GPU 16GB' : 'Fake Silicon', memory: kind === 'windows' ? 16 * GB : null }],
    osName: kind === 'windows' ? 'Microsoft Windows 11 Home' : 'macOS',
    osVersion: kind === 'windows' ? '10.0.26200' : '27.3',
    hostname: korean ? '라율의-가짜기기' : `fake-${kind}`,
  };
}

// Names that only travel in the slow group (every `slowEvery`-th `s` line), as in the real collectors.
function isSlowName(name) {
  const p = parseSeriesName(name);
  if (!p) return false;
  if (p.family === 'disk') return p.target !== 'all';
  if (['battery', 'uptime', 'ssd'].includes(p.family)) return true;
  return name === 'ram/main/total';
}

/** Small deterministic PRNG (mulberry32). @param {number} seed */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// base / amp for a field, used by the default generator.
function shapeOf(name, spec, hot) {
  const p = /** @type {{family:string,target:string,field:string}} */ (parseSeriesName(name));
  const ramTotal = Number(spec.ramTotal) || 32 * GB;
  const f = `${p.family}/${p.field}`;
  switch (f) {
    case 'cpu/usage': return { base: 22, amp: 16, max: 100 };
    case 'cpu/load1': return { base: 2.5, amp: 1.5 };
    case 'gpu/usage': return { base: 30, amp: 25, max: 100 };
    case 'gpu/temp': return hot ? { base: 92, amp: 2 } : { base: 56, amp: 10 };
    case 'gpu/power': return { base: 80, amp: 40 };
    case 'gpu/fan': return { base: 40, amp: 15, max: 100 };
    case 'vram/used': return { base: 4 * GB, amp: GB };
    case 'vram/total': return { base: 16 * GB, amp: 0 };
    case 'ram/used': return hot ? { base: ramTotal * 0.95, amp: ramTotal * 0.01 } : { base: ramTotal * 0.55, amp: ramTotal * 0.05 };
    case 'ram/total': return { base: ramTotal, amp: 0 };
    case 'ram/swapUsed': return { base: 0.5 * GB, amp: 0.2 * GB };
    case 'ram/pressure': return { base: 20, amp: 6, max: 100 };
    case 'disk/used': return hot ? { base: 950 * GB, amp: GB } : { base: 400 * GB, amp: 2 * GB };
    case 'disk/total': return { base: 1000 * GB, amp: 0 };
    case 'disk/readRate': return { base: 6e6, amp: 5e6 };
    case 'disk/writeRate': return { base: 4e6, amp: 4e6 };
    case 'net/rxRate': return { base: 250e3, amp: 200e3 };
    case 'net/txRate': return { base: 80e3, amp: 60e3 };
    case 'fan/rpm': return { base: 2400, amp: 600 };
    case 'temp/celsius': return hot ? { base: 99, amp: 1 } : { base: 48, amp: 9 };
    case 'power/watts': return { base: 15, amp: 10 };
    case 'battery/percent': return { base: 80, amp: 5, max: 100 };
    case 'battery/charging': return { base: 0, amp: 0 };
    case 'battery/health': return { base: 92, amp: 0 };
    case 'ssd/health': return { base: hot ? 1 : 0, amp: 0 };
    case 'ssd/wear': return { base: 4, amp: 0 };
    default: return { base: 10, amp: 5 };
  }
}

/**
 * The fake device. Create it, call `start()`, call `stop()` when done. After `start()` it
 * writes lines through `io.write` on its own timers until it is stopped or it ends itself.
 */
export class FakeDeviceCore {
  /**
   * @param {FakeOptions} options
   * @param {{write: (line: string) => void, writeErr: (text: string) => void, exit: (code: number) => void,
   *          now?: () => number}} io  `write` gets one line WITHOUT the newline
   */
  constructor(options = {}, io) {
    this.o = options;
    this.io = io;
    this.kind = options.kind ?? 'mac';
    this.series = [...new Set(options.series ?? [...defaultSeries(this.kind), ...(options.korean ? KOREAN_SERIES : [])])];
    this.spec = options.spec ?? defaultSpec(this.kind, options.korean);
    this.now = io.now ?? Date.now;
    this.t0 = this.now();
    this.rand = prng((options.seed ?? 1) * 7919 + 13);
    this.phase = new Map();
    this.round = 0;
    this.timers = new Set();
    this.stopped = false;
    this.silent = false;
  }

  /** @param {() => void} fn @param {number} ms */
  _later(fn, ms) {
    const h = setTimeout(() => { this.timers.delete(h); if (!this.stopped) fn(); }, ms);
    this.timers.add(h);
    return h;
  }

  start() {
    const o = this.o;
    if (o.exit) {
      this._later(() => {
        if (o.exit?.stderr) this.io.writeErr(o.exit.stderr.endsWith('\n') ? o.exit.stderr : `${o.exit.stderr}\n`);
        this.stopped = true;
        this._clear();
        this.io.exit(o.exit?.code ?? 255);
      }, o.exit.afterMs ?? 0);
      return;
    }
    if (o.noHello) {
      for (const line of o.raw ?? []) this._raw(line); // lines sent although no hello ever comes
      return;
    }
    this._later(() => {
      this._send({ t: 'hello', proto: 1, kind: this.kind, spec: this.spec, series: this.series });
      this._round();
      if ((o.procsIntervalMs ?? 10_000) > 0) this._procsTick();
    }, o.helloDelayMs ?? 0);
  }

  stop() {
    this.stopped = true;
    this._clear();
  }

  _clear() {
    for (const h of this.timers) clearTimeout(h);
    this.timers.clear();
  }

  _send(obj) {
    if (this.stopped || this.silent) return;
    this.io.write(JSON.stringify(obj));
  }

  _raw(line) {
    if (this.stopped || this.silent) return;
    this.io.write(line);
  }

  _procsTick() {
    this._later(() => {
      this._send(this._procs());
      this._procsTick();
    }, this.o.procsIntervalMs ?? 10_000);
  }

  _round() {
    this.round += 1;
    const o = this.o;
    for (const g of o.garbage ?? []) if (g.beforeRound === this.round) this._raw(g.line);
    if (o.die && this.round > o.die.afterSamples) {
      if (o.die.stderr) this.io.writeErr(o.die.stderr.endsWith('\n') ? o.die.stderr : `${o.die.stderr}\n`);
      this.stop();
      this.io.exit(o.die.code ?? 255);
      return;
    }
    if (o.silentAfterSamples !== undefined && this.round > o.silentAfterSamples) {
      this.silent = true;
      return;
    }
    this._send(this._sample());
    this._later(() => this._round(), o.intervalMs ?? 2000);
  }

  /** The `s` line of the current round. */
  _sample() {
    const o = this.o;
    const slowEvery = o.slowEvery ?? 30;
    const slowRound = (this.round - 1) % slowEvery === 0;
    const failedNow = new Set(o.failed ?? []);
    for (const fr of o.failedRounds ?? []) if (fr.round === this.round) for (const n of fr.names) failedNow.add(n);
    const missing = new Set(o.missing ?? []);
    /** @type {Record<string, number>} */
    const v = {};
    /** @type {string[]} */
    const f = [];
    for (const name of this.series) {
      if (isSlowName(name) && !slowRound) continue;
      if (missing.has(name)) continue;
      if (failedNow.has(name)) { f.push(name); continue; }
      v[name] = this.valueOf(name);
    }
    return { t: 's', v, f };
  }

  /** The `p` line: process NAMES only. */
  _procs() {
    const top = this.o.procsTop ?? 5;
    const names = this.o.korean
      ? ['크롬', '유튜브 재생기', '렌더러', '터미널', '카카오톡', '메모장']
      : ['Safari', 'node', 'Xcode', 'Terminal', 'Slack', 'Finder'];
    const rows = (key) => names.slice(0, top).map((name, i) => ({
      name,
      pid: 1000 + i,
      cpu: key === 'cpu' ? Math.round((60 - i * 9 + this.rand() * 4) * 10) / 10 : Math.round(this.rand() * 30) / 10,
      ram: key === 'ram' ? (3 - i * 0.4) * GB : (0.3 + this.rand()) * GB,
      gpu: null,
    }));
    return { t: 'p', cpu: rows('cpu'), ram: rows('ram'), gpu: null };
  }

  /** @param {string} name @returns {number} */
  valueOf(name) {
    const forced = this.o.values?.[name];
    const t = this.now() - this.t0;
    if (typeof forced === 'number') return forced;
    if (forced && typeof forced === 'object') {
      const per = forced.periodMs ?? 300_000;
      return (forced.base ?? 0) + (forced.amp ?? 0) * Math.sin((2 * Math.PI * t) / per);
    }
    const p = /** @type {{family:string,target:string,field:string}} */ (parseSeriesName(name));
    if (p.family === 'uptime') return Math.round(3 * 86400 + t / 1000);
    const { base, amp = 0, max } = shapeOf(name, /** @type {{ramTotal?: unknown}} */ (this.spec), Boolean(this.o.hot));
    if (!this.phase.has(name)) this.phase.set(name, this.rand() * 2 * Math.PI);
    const period = 120_000 + (this.phase.get(name) ?? 0) * 20_000;
    const wobble = (this.rand() - 0.5) * 0.1 * amp;
    let x = base + amp * Math.sin((2 * Math.PI * t) / period + (this.phase.get(name) ?? 0)) + wobble;
    if (x < 0) x = 0;
    if (max !== undefined && x > max) x = max;
    return Math.round(x * 100) / 100;
  }
}
