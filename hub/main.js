// The process entry point of the hub: `node hub/main.js [--dev] [--port N] [--data-dir DIR] [--self ID]`.
//
// `startHub(options)` builds and starts everything (config, history store, warning engine,
// connection manager, web server) and returns `{stop(), ...}`, so tests and a live-check script can run a
// hub in-process on a temporary folder with an injected `spawn`. `main(argv)` is the command line around it:
// it prints the start-up lines in Korean and shuts down in order on SIGINT/SIGTERM.

import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULTS, DEFAULT_SELF_DEVICE_ID, isValidDeviceId } from './contract.js';
import { ConfigFileError, openConfig } from './config/index.js';
import { createConnectionManager, makeHostNames } from './connect/index.js';
import { HubStartError, createHubServer, DEFAULT_WEB_ROOT } from './server/hub.js';
import { createDevEnvironment } from './server/devmode.js';
import { resolveListenAddresses } from './server/listen.js';
import { boundLaunchdLog } from './server/launchd-log.js';
import { createLogger } from './server/logger.js';
import { openStore } from './store/index.js';
import { createWarningEngine } from './warn/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The data folder: `--data-dir`, else `<repo>/data` (production) or `<repo>/data-dev` (development).
 * Both default folders are git-ignored.
 * @param {{dev?: boolean, dataDir?: string}} [options]
 * @returns {string} absolute path
 */
export function resolveDataDir(options = {}) {
  return resolve(options.dataDir ?? join(REPO_ROOT, options.dev === true ? 'data-dev' : 'data'));
}

/** How often the history store writes its open buckets to disk. */
export const DEFAULT_STORE_FLUSH_MS = 10_000;

/**
 * @typedef {object} StartOptions
 * @property {boolean} [dev]  development mode: loopback only, fake devices, `data-dev/` (default false)
 * @property {number} [port]  default 4780; 0 = any free port
 * @property {string} [dataDir]  default `<repo>/data`, or `<repo>/data-dev` with `dev`
 * @property {string} [selfDeviceId]  the device that is the hub itself (default `m02`); only used when the settings file is created
 * @property {Function} [spawn]  replaces child_process.spawn of the connection manager (a fake one in development mode and tests)
 * @property {() => string[]} [hostNames]  synchronous SSH connection names (default: the SSH configuration; development: the six default ids)
 * @property {{version: string, build: () => Promise<any>}} [helper]  replaces the macOS helper builder
 * @property {() => Record<string, any>} [interfaces]  replaces os.networkInterfaces() for the Tailscale lookup
 * @property {string} [webRoot]  folder of the screen (default `<repo>/web`)
 * @property {(line: string) => void} [out]  where the Korean start-up lines go (default: standard output)
 * @property {Record<string, unknown>} [manager]  extra options for createConnectionManager (timings in tests)
 * @property {Record<string, unknown>} [server]  extra options for createHubServer (heartbeat, limits)
 * @property {number} [storeFlushMs]  default 10 s
 * @property {number} [addressWatchMs]  how often to look again for the Tailscale address (default 30 s; never in development mode)
 * @property {number} [logMaxBytes]
 * @property {{rotated: boolean, error?: string}} [launchdLog]  what `boundLaunchdLog` reported before the start; an `error` is written to hub.log as `launchd_log_unbounded` (it never stops the start)
 * @property {() => number} [now]
 */

/**
 * @typedef {object} Hub
 * @property {number} port  the port actually bound
 * @property {string[]} addresses  the addresses bound (`127.0.0.1` always; the Tailscale address when present and not in development)
 * @property {string[]} urls  `http://<address>:<port>/` for each address
 * @property {string} dataDir
 * @property {string} logFile
 * @property {any} config @property {any} store @property {any} manager @property {any} engine @property {any} server
 * @property {(event: string, fields?: Record<string, unknown>) => void} log  append a line to the hub's log file
 * @property {() => Promise<void>} stop  stop accepting, end streams, stop the manager, flush and close the store and the config. Safe to call twice.
 */

/**
 * Build and start a hub.
 * @param {StartOptions} [options]
 * @returns {Promise<Hub>}
 * @throws {HubStartError} the settings file is unusable (`config_unusable`), the store cannot open
 *   (`store_unusable`), the port is taken (`port_in_use`) ...; `message` is plain Korean. Nothing is left open.
 */
export async function startHub(options = {}) {
  const dev = options.dev === true;
  const now = options.now ?? Date.now;
  const dataDir = resolveDataDir({ dev, dataDir: options.dataDir });
  const selfDeviceId = options.selfDeviceId ?? DEFAULT_SELF_DEVICE_ID;
  const out = options.out ?? ((line) => process.stdout.write(`${line}\n`));
  mkdirSync(dataDir, { recursive: true });
  const logFile = join(dataDir, 'hub.log');
  const logger = createLogger({ file: logFile, maxBytes: options.logMaxBytes, now });
  const log = (event, fields) => logger.log(event, fields);
  if (options.launchdLog?.error) log('launchd_log_unbounded', { file: 'launchd.log', message: options.launchdLog.error });
  const errorSink = (source) => (error) => log('error', { source, message: error instanceof Error ? error.message : String(error) });

  const fakes = dev && options.spawn === undefined ? await createDevEnvironment({ dataDir, selfDeviceId }) : null;
  const hostNames = options.hostNames ?? fakes?.hostNames ?? makeHostNames();
  const spawn = options.spawn ?? fakes?.spawn;
  const helper = options.helper ?? fakes?.helper;

  /** @type {any} */ let config = null;
  /** @type {any} */ let store = null;
  /** @type {any} */ let engine = null;
  /** @type {any} */ let manager = null;
  /** @type {any} */ let server = null;
  /** @type {any} */ let flushTimer = null;

  // Close whatever was opened, in the reverse order of opening. Each step is independent.
  async function shutdown() {
    if (flushTimer !== null) clearInterval(flushTimer);
    flushTimer = null;
    const steps = [
      ['server', async () => { await server?.close(); }],
      ['manager', async () => { await manager?.stop(); }],
      ['engine', async () => { engine?.dispose(); }],
      ['store', async () => { store?.close(); }],
      ['config', async () => { config?.close(); }],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        errorSink(`stop:${name}`)(error);
      }
    }
  }

  try {
    try {
      config = openConfig({ path: join(dataDir, 'settings.json'), hostNames, selfDeviceId, onError: errorSink('config') });
    } catch (error) {
      if (error instanceof ConfigFileError) throw new HubStartError('config_unusable', error.message, error);
      throw error;
    }
    const settings = config.getSettings();
    try {
      store = openStore(join(dataDir, 'history.db'), { retentionDays: settings.retentionDays });
    } catch (error) {
      throw new HubStartError('store_unusable', `기록 파일을 열지 못해 시작하지 못했습니다: ${join(dataDir, 'history.db')} (${error instanceof Error ? error.message : String(error)})`, error);
    }
    engine = createWarningEngine({
      store,
      config,
      removedDeviceIds: config.listDevices({ includeRemoved: true }).filter((d) => d.removedAt !== null).map((d) => d.id),
      onError: errorSink('warn'),
    });
    manager = createConnectionManager({
      config,
      store,
      hostNames,
      ...(spawn ? { spawn } : {}),
      ...(helper ? { helper } : {}),
      ...(fakes ? { homeDir: fakes.homeDir } : {}),
      log: (entry) => {
        const { event, at: _at, ...rest } = entry;
        log(event, rest);
      },
      onError: errorSink('connect'),
      ...(options.manager ?? {}),
    });
    server = createHubServer({
      config, store, manager, engine, hostNames, log, now, webRoot: options.webRoot ?? DEFAULT_WEB_ROOT, ...(options.server ?? {}),
    });
    const where = resolveListenAddresses({ dev, interfaces: options.interfaces });
    const bound = await server.listen({ addresses: where.addresses, port: options.port ?? DEFAULTS.port });
    flushTimer = setInterval(() => {
      try {
        store.flush();
      } catch (error) {
        errorSink('store.flush')(error);
      }
    }, options.storeFlushMs ?? DEFAULT_STORE_FLUSH_MS);
    flushTimer.unref?.();
    log('start', { dev, dataDir, selfDeviceId, addresses: bound.bound, port: bound.port, node: process.version });
    if (where.note !== null && !dev) log('listen_loopback_only', { note: where.note });
    // A hub that starts at login can be up before Tailscale is: keep looking and open that address when it appears.
    if (!dev) {
      server.watchAddresses({
        addresses: () => resolveListenAddresses({ dev, interfaces: options.interfaces }).addresses,
        intervalMs: options.addressWatchMs,
      });
    }
    await manager.start();

    const urls = bound.bound.map((a) => `http://${a}:${bound.port}/`);
    out(`fleet-dash 본체를 시작했습니다${dev ? ' (개발 모드: 가짜 기기를 씁니다)' : ''}.`);
    out(`  이 컴퓨터에서 열기: ${urls[0]}`);
    for (const u of urls.slice(1)) out(`  테일스케일 주소로 열기: ${u}`);
    if (where.note !== null) out(`  안내: ${where.note}`);
    out(`  기록·설정·로그 폴더: ${dataDir}`);
    out('  끄려면 Ctrl+C 를 누르세요.');

    let stopping = null;
    return {
      port: bound.port,
      addresses: bound.bound,
      urls,
      dataDir,
      logFile,
      config, store, manager, engine, server, log,
      stop() {
        stopping ??= (async () => {
          await shutdown();
          log('stop', {});
        })();
        return stopping;
      },
    };
  } catch (error) {
    log('start_failed', { message: error instanceof Error ? error.message : String(error) });
    await shutdown();
    throw error;
  }
}

/**
 * Read the command line.
 * @param {readonly string[]} argv arguments after the script name
 * @returns {{dev: boolean, port?: number, dataDir?: string, selfDeviceId?: string, help: boolean}}
 * @throws {HubStartError} `bad_arguments`
 */
export function parseArgs(argv) {
  /** @type {{dev: boolean, port?: number, dataDir?: string, selfDeviceId?: string, help: boolean}} */
  const o = { dev: false, help: false };
  const args = [...argv];
  const takeValue = (name, inline) => {
    if (inline !== undefined) return inline;
    const v = args.shift();
    if (v === undefined) throw new HubStartError('bad_arguments', `${name} 뒤에 값이 필요합니다.`);
    return v;
  };
  while (args.length > 0) {
    const raw = /** @type {string} */ (args.shift());
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const name = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    switch (name) {
      case '--dev': o.dev = true; break;
      case '--help': case '-h': o.help = true; break;
      case '--port': {
        const v = takeValue(name, inline);
        if (!/^\d{1,5}$/.test(v) || Number(v) > 65535) throw new HubStartError('bad_arguments', `--port 값이 올바르지 않습니다: ${v.slice(0, 20)} (0~65535)`);
        o.port = Number(v);
        break;
      }
      case '--data-dir': o.dataDir = takeValue(name, inline); break;
      case '--self': {
        const v = takeValue(name, inline);
        if (!isValidDeviceId(v)) throw new HubStartError('bad_arguments', `--self 값이 기기 이름 규칙에 맞지 않습니다: ${v.slice(0, 40)}`);
        o.selfDeviceId = v;
        break;
      }
      default: throw new HubStartError('bad_arguments', `알 수 없는 옵션입니다: ${raw.slice(0, 40)}`);
    }
  }
  return o;
}

export const USAGE = [
  '사용법: node hub/main.js [--dev] [--port 번호] [--data-dir 폴더] [--self 기기이름]',
  '  --dev        개발 모드: 가짜 기기를 쓰고, 이 컴퓨터(127.0.0.1)에서만 열며, data-dev 폴더를 씁니다',
  '  --port       듣는 포트 (기본 4780)',
  '  --data-dir   기록·설정·로그를 둘 폴더',
  '  --self       이 컴퓨터를 가리키는 기기 이름 (설정 파일을 처음 만들 때만 쓰임, 기본 m02)',
].join('\n');

/**
 * The command line: start, print, and shut down on SIGINT/SIGTERM.
 * @param {readonly string[]} argv
 * @returns {Promise<void>} resolves once running; the process exits by itself on a signal
 */
export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  // Before anything can write to it: under launchd a hub that fails at start-up is restarted every few
  // seconds, and the service script only rotates the output file when the service is registered.
  const launchdLog = boundLaunchdLog(resolveDataDir(args));
  let hub = null;
  let shuttingDown = false;
  const shutdown = () => {
    if (hub === null) return; // still starting: the signal is acted on as soon as the hub is up
    process.stdout.write('\n본체를 끄는 중입니다...\n');
    hub.stop().then(
      () => { process.stdout.write('본체를 껐습니다.\n'); process.exit(0); },
      (error) => { process.stderr.write(`끄는 중 문제가 생겼습니다: ${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); },
    );
  };
  const onSignal = (signal) => {
    if (shuttingDown) {
      process.stderr.write('이미 끄는 중입니다. 한 번 더 누르면 바로 종료합니다.\n');
      process.once(signal, () => process.exit(1));
      return;
    }
    shuttingDown = true;
    shutdown();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  hub = await startHub({ ...args, launchdLog });
  // An unexpected error ends the process (as Node does by default), but it is written to the log first
  // and the store and the settings are closed properly.
  let crashing = false;
  const crash = (kind) => (error) => {
    if (crashing) return;
    crashing = true;
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    hub?.log(kind, { message });
    process.stderr.write(`예상하지 못한 문제로 본체를 끕니다. 자세한 내용은 로그 파일(${hub?.logFile})에 있습니다.\n${message}\n`);
    (hub?.stop() ?? Promise.resolve()).catch(() => {}).finally(() => process.exit(1));
  };
  process.on('uncaughtException', crash('uncaught_exception'));
  process.on('unhandledRejection', crash('unhandled_rejection'));
  if (shuttingDown) shutdown();
}

// Run when started as `node hub/main.js`, not when imported.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof HubStartError) {
      process.stderr.write(`본체를 시작하지 못했습니다.\n${error.message}\n`);
      process.exit(error.code === 'bad_arguments' ? 2 : 1);
    }
    process.stderr.write(`본체를 시작하지 못했습니다: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  });
}
