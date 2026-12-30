// Fake devices for tests and for a later development mode.
//
//   spawnFakeDevice(options)  -> a real child process running fake-device.js (spec 4.5 lines on stdout)
//   createFakeSpawn(config)   -> a `spawn` function to inject into the connection manager. It
//                                understands the commands the manager runs on a device (the
//                                `ssh ... <id> <command>` argument arrays) and answers them like
//                                a device would, so no real `ssh` ever runs.
//
// What createFakeSpawn does with a call:
//   ssh ... <id> 'cmd /c ver; uname -s'      answers like the device kind: Darwin / Windows / Linux
//   ssh ... <id> /bin/sh -s                  the macOS collector: plays `collector` options
//   ssh ... <id> powershell ...              the Windows collector: same, and ends when stdin ends
//   ssh ... <id> '/bin/sh -c ...'            the helper commands (version check, install, remove)
//                                            really run in /bin/sh with HOME = the device's `home`,
//                                            so the install script is tested for real
//   /bin/sh <collect.sh>                     the hub's own device ("local"): plays `local.collector`
//   any ssh call while `connectError` is set fails like ssh does (exit 255 + ssh's message)
//
// Nothing here talks to a network or to a real device.

import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { FakeDeviceCore } from './core.js';

export { FakeDeviceCore, defaultSeries, defaultSpec, KOREAN_SERIES } from './core.js';

/** Absolute path of the fake device program. */
export const fakeDeviceScript = join(dirname(fileURLToPath(import.meta.url)), 'fake-device.js');

/**
 * Start a fake device as a real child process.
 * @param {import('./core.js').FakeOptions & {watchStdin?: boolean}} [options]
 * @param {import('node:child_process').SpawnOptions} [spawnOptions]
 * @returns {import('node:child_process').ChildProcess}
 */
export function spawnFakeDevice(options = {}, spawnOptions = {}) {
  return realSpawn(process.execPath, [fakeDeviceScript, JSON.stringify(options)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    ...spawnOptions,
  });
}

/** What ssh (OpenSSH, C locale) prints for each way of failing. `%h` is the device name. */
export const SSH_ERRORS = Object.freeze({
  timeout: 'ssh: connect to host %h port 22: Operation timed out',
  refused: 'ssh: connect to host %h port 22: Connection refused',
  resolve: 'ssh: Could not resolve hostname %h: nodename nor servname provided, or not known',
  network: 'ssh: connect to host %h port 22: Network is unreachable',
  closed: 'Connection closed by 100.64.0.9 port 22',
  key_rejected: '%h: Permission denied (publickey,password).',
  host_key_unknown: 'No ED25519 host key is known for %h and you have requested strict checking.\nHost key verification failed.',
  host_key_changed: [
    '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
    '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
    '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
    'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
    'Offending ED25519 key in /Users/someone/.ssh/known_hosts:12',
    'Host key for %h has changed and you have requested strict checking.',
    'Host key verification failed.',
  ].join('\n'),
});

/**
 * @typedef {object} FakeDeviceConfig
 * @property {'mac'|'windows'|'linux'} [kind]   what the probe command answers (default 'mac')
 * @property {keyof typeof SSH_ERRORS | null} [connectError]  fail every ssh call like this (mutable between calls)
 * @property {number} [connectDelayMs]  wait this long before failing / answering
 * @property {string} [home]            HOME of this device for the helper commands (a directory the test made)
 * @property {import('./core.js').FakeOptions | ((attempt: number) => import('./core.js').FakeOptions)} [collector]
 *           what the collector plays; a function gets the 1-based number of the collector start
 * @property {string} [probeOutput]     override the probe's stdout
 */

/**
 * @typedef {object} FakeSpawnConfig
 * @property {Record<string, FakeDeviceConfig>} [devices]  by device id (mutable: tests change it while running)
 * @property {FakeDeviceConfig | null} [local]  the hub's own device (runs `/bin/sh collect.sh`, no ssh)
 * @property {'inproc'|'process'} [mode]  `inproc` (default): collectors run inside this process behind stream
 *           pairs (fast). `process`: collectors are real child processes (real pids)
 * @property {() => number} [now]
 */

const PROBE_ANSWER = {
  mac: 'Darwin\n',
  windows: "\r\nMicrosoft Windows [Version 10.0.26200.1000]\r\n",
  linux: 'Linux\n',
};

/** A minimal ChildProcess stand-in: streams, kill(), exit/close events. */
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new PassThrough();
    /** everything written to standard input so far (strings) */
    this.stdinChunks = [];
    this.stdin.on('data', (c) => this.stdinChunks.push(String(c)));
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    /** @type {null | (() => void)} */
    this.onKill = null;
  }

  /** Everything the hub wrote to this process's standard input. */
  stdinText() {
    return this.stdinChunks.join('');
  }

  /** @param {number|null} code @param {string|null} signal */
  finish(code, signal = null) {
    if (this.exitCode !== null || this.signalCode !== null || this._done) return;
    this._done = true;
    this.exitCode = code;
    this.signalCode = signal;
    setImmediate(() => {
      this.onKill?.();
      this.stdout.end();
      this.stderr.end();
      this.emit('exit', code, signal);
      setImmediate(() => this.emit('close', code, signal));
    });
  }

  /** @param {string} [signal] */
  kill(signal = 'SIGTERM') {
    if (this._done) return false;
    this.killed = true;
    this.finish(null, signal);
    return true;
  }
}

/** Split the arguments of an ssh call into the host and the remote command words. */
export function parseSshArgs(args) {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '--') { i += 1; break; }
    if (a === '-o' || a === '-F' || a === '-i' || a === '-p' || a === '-l') { i += 2; continue; }
    if (a.startsWith('-')) { i += 1; continue; }
    break;
  }
  return { host: args[i], rest: args.slice(i + 1) };
}

/**
 * @param {FakeSpawnConfig} [config]
 * @returns {((command: string, args: readonly string[], options?: object) => any) & {
 *   calls: Array<{command: string, args: string[], role: string, host: string|null, options: object, at: number, child: any}>,
 *   config: FakeSpawnConfig, live: Set<any>, active: Map<string, number>, maxConcurrent: Map<string, number>}}
 */
export function createFakeSpawn(config = {}) {
  const cfg = { devices: {}, local: null, mode: 'inproc', ...config };
  cfg.devices ??= {};
  const attempts = new Map();
  const live = new Set();

  function track(child) {
    live.add(child);
    child.on('close', () => live.delete(child));
    child.on('error', () => live.delete(child));
    return child;
  }

  /** Run a collector (core) behind a FakeChild or a real process. */
  function collector(device, key, watchStdin, options) {
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    const opts = typeof device.collector === 'function' ? device.collector(n) : (device.collector ?? {});
    if (cfg.mode === 'process') {
      const child = spawnFakeDevice({ ...opts, watchStdin }, { env: process.env, stdio: options?.stdio, detached: options?.detached });
      return track(child);
    }
    const child = new FakeChild();
    const core = new FakeDeviceCore(opts, {
      write: (line) => child.stdout.write(`${line}\n`),
      writeErr: (text) => child.stderr.write(text),
      exit: (code) => child.finish(code),
      now: cfg.now,
    });
    child.onKill = () => core.stop();
    if (watchStdin) {
      child.stdin.on('end', () => { core.stop(); child.finish(0); });
      child.stdin.on('close', () => { core.stop(); child.finish(0); });
    }
    core.start();
    return track(child);
  }

  function failing(id, text, delayMs) {
    const child = new FakeChild();
    const timer = setTimeout(() => {
      child.stderr.write(`${text.replaceAll('%h', id)}\n`);
      child.finish(255);
    }, delayMs ?? 0);
    child.onKill = () => clearTimeout(timer);
    return track(child);
  }

  /** @type {any} */
  const fake = (command, args = [], options = {}) => {
    const record = { command, args: [...args], role: 'other', host: /** @type {string|null} */ (null), options, at: Date.now() };
    fake.calls.push(record);
    const child = dispatch(record);
    record.child = child;
    // One-session-at-a-time bookkeeping: how many processes of one device are alive at once.
    const key = record.host ?? '(local)';
    const now = (fake.active.get(key) ?? 0) + 1;
    fake.active.set(key, now);
    fake.maxConcurrent.set(key, Math.max(fake.maxConcurrent.get(key) ?? 0, now));
    let ended = false;
    const end = () => { if (!ended) { ended = true; fake.active.set(key, (fake.active.get(key) ?? 1) - 1); } };
    child.on('exit', end);
    child.on('error', end);
    return child;
  };

  function dispatch(record) {
    const { command, options } = record;
    const argv = record.args;

    if (command === 'ssh' || command.endsWith('/ssh')) {
      const { host, rest } = parseSshArgs(argv);
      record.host = host ?? null;
      const device = cfg.devices?.[host];
      const remote = rest.join(' ');
      if (!device) {
        record.role = 'unknown-host';
        return failing(host ?? '?', SSH_ERRORS.resolve, 0);
      }
      if (device.connectError) {
        record.role = 'connect-error';
        return failing(host, SSH_ERRORS[device.connectError] ?? device.connectError, device.connectDelayMs);
      }
      if (remote === 'cmd /c ver; uname -s') {
        record.role = 'probe';
        const child = new FakeChild();
        const timer = setTimeout(() => {
          child.stdout.write(device.probeOutput ?? PROBE_ANSWER[device.kind ?? 'mac']);
          child.finish(0);
        }, device.connectDelayMs ?? 0);
        child.onKill = () => clearTimeout(timer);
        return track(child);
      }
      if (rest[0] === '/bin/sh' && rest[1] === '-s') {
        record.role = 'collect';
        return collector(device, host, false, options);
      }
      if (rest[0] === 'powershell') {
        record.role = 'collect';
        return collector(device, host, true, options);
      }
      if (rest.length === 1 && rest[0].startsWith('/bin/sh -c ')) {
        // The helper commands: run for real, in this device's own HOME.
        record.role = 'helper-command';
        const child = realSpawn('/bin/sh', ['-c', rest[0]], {
          env: { ...process.env, HOME: device.home ?? '/nonexistent-fake-home', LC_ALL: 'C' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return track(child);
      }
      record.role = 'unknown-command';
      return failing(host, `fake device: does not know the command: ${remote}`, 0);
    }

    // Not ssh: the hub running the collector on itself.
    record.role = 'local';
    const device = cfg.local ?? {};
    return collector(device, '(local)', false, options);
  }

  fake.calls = [];
  fake.config = cfg;
  fake.live = live;
  /** process count alive right now / the most that were ever alive at once, per host id ('(local)' for the hub itself) */
  fake.active = new Map();
  fake.maxConcurrent = new Map();
  return fake;
}
