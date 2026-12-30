// The web side of the hub: request handler + event wiring + listening.
//
// `createHubServer` takes the already-built modules (config, store, connection manager, warning
// engine), subscribes to their events and turns them into the six stream events of spec 10.1, keeps
// the latest known sample of every device for `/api/state`, writes the log, and listens on the
// addresses it is told to. It owns none of the modules: it does not open or close them.

import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { derivedSeriesNames } from '../contract.js';
import { createApp } from './app.js';
import { applySample, applyStatus, pruneEntry } from './latest.js';
import { StreamHub } from './stream.js';

/** Default folder of the screen: `web/` next to `hub/` in the repository. */
export const DEFAULT_WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');

/** The hub could not start; `message` is plain Korean for the owner. */
/** How often a running hub looks again for the address it should also listen on (the Tailscale address). */
export const DEFAULT_ADDRESS_WATCH_MS = 30_000;

export class HubStartError extends Error {
  /** @param {string} code @param {string} message @param {unknown} [cause] */
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HubStartError';
    /** `port_in_use` | `permission` | `listen_failed` | `config_unusable` | `store_unusable` | `bad_arguments` */
    this.code = code;
  }
}

/**
 * @typedef {object} HubServerOptions
 * @property {any} config  `openConfig` object
 * @property {any} store  `openStore` object
 * @property {any} manager  connection manager
 * @property {any} engine  warning engine
 * @property {() => string[]} hostNames  synchronous SSH connection names (the same function the config got)
 * @property {(event: string, fields?: Record<string, unknown>) => void} [log]
 * @property {() => number} [now]
 * @property {string} [webRoot]
 * @property {string} [csp]
 * @property {number} [maxBodyBytes]
 * @property {number} [heartbeatMs]
 * @property {number} [maxBufferedBytes]
 * @property {number} [devicesCoalesceMs]  window in which several `devices` changes become one event (default 25)
 * @property {(req: any) => import('./guard.js').HubOnlyResult} [guard]  tests only: replaces the hub-only guard
 */

/**
 * @param {HubServerOptions} options
 */
export function createHubServer(options) {
  const { config, store, manager, engine } = options;
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  /** @type {Map<string, import('./latest.js').LatestEntry>} */
  const latest = new Map();
  /** @type {Map<string, string>} */
  const lastStatus = new Map();
  const stream = new StreamHub({
    heartbeatMs: options.heartbeatMs,
    maxBufferedBytes: options.maxBufferedBytes,
    onClientGone: ({ reason, remoteAddress }) => { if (reason === 'slow') log('stream_client_dropped', { reason, remote: remoteAddress }); },
  });
  /** @type {string[]} the addresses being served, filled by `listen` */
  let listenUrls = [];
  const app = createApp(
    { config, store, manager, engine, hostNames: options.hostNames, latest, stream, log, now },
    { webRoot: options.webRoot ?? DEFAULT_WEB_ROOT, csp: options.csp, maxBodyBytes: options.maxBodyBytes, guard: options.guard, urls: () => [...listenUrls] },
  );

  // ---- events -> stream

  /** @type {any} */
  let devicesTimer = null;
  const coalesceMs = options.devicesCoalesceMs ?? 25;
  // The config and the manager both announce the same `hello`; browsers get ONE `devices` event per change.
  const scheduleDevices = () => {
    if (devicesTimer !== null) return;
    devicesTimer = setTimeout(() => {
      devicesTimer = null;
      stream.broadcast('devices', {});
    }, coalesceMs);
  };
  const guarded = (name, fn) => (payload) => {
    try {
      fn(payload);
    } catch (error) {
      log('event_error', { source: name, message: error instanceof Error ? error.message : String(error) });
    }
  };
  const off = [
    manager.on('sample', guarded('sample', ({ deviceId, ts, v, f }) => {
      applySample(latest, deviceId, ts, v, f);
      try {
        engine.sample(deviceId, ts, v, f);
      } catch (error) {
        log('event_error', { source: 'engine.sample', deviceId, message: error instanceof Error ? error.message : String(error) });
      }
      stream.broadcast('sample', { deviceId, ts, v, f });
    })),
    manager.on('status', guarded('status', ({ deviceId, status, statusReason, helper, lastSeenAt }) => {
      applyStatus(latest, lastStatus, deviceId, status);
      try {
        engine.status(deviceId, status);
      } catch (error) {
        log('event_error', { source: 'engine.status', deviceId, message: error instanceof Error ? error.message : String(error) });
      }
      stream.broadcast('status', { deviceId, status, statusReason, helper, lastSeenAt });
    })),
    manager.on('procs', guarded('procs', ({ deviceId, ts, cpu, ram, gpu }) => {
      stream.broadcast('procs', { deviceId, ts, cpu, ram, gpu });
    })),
    manager.on('devices', guarded('devices', scheduleDevices)),
    engine.on('warning', guarded('warning', (w) => stream.broadcast('warning', w))),
    config.on('devices', guarded('config-devices', () => {
      pruneLatest();
      scheduleDevices();
    })),
    // a changed rule or retention changes what every open screen shows, so they re-read the state too
    config.on('settings', guarded('config-settings', scheduleDevices)),
    config.on('views', guarded('config-views', () => stream.broadcast('views', {}))),
  ];

  /** Forget cached values of devices that are gone or of names a device no longer lists. */
  function pruneLatest() {
    const listed = new Map(config.listDevices().map((d) => [d.id, d]));
    for (const id of [...lastStatus.keys()]) if (!listed.has(id)) lastStatus.delete(id);
    for (const id of [...latest.keys()]) {
      const d = listed.get(id);
      if (!d) { latest.delete(id); continue; }
      if (!Array.isArray(d.series)) { latest.delete(id); continue; }
      pruneEntry(/** @type {import('./latest.js').LatestEntry} */ (latest.get(id)), new Set([...d.series, ...derivedSeriesNames(d.series)]));
    }
  }

  // ---- listening

  /** @type {import('node:http').Server[]} */
  const servers = [];
  /** address -> its server, in the order they were bound (the loopback address first) */
  /** @type {Map<string, import('node:http').Server>} */
  const byAddress = new Map();
  let boundPort = 0;
  /** @type {ReturnType<typeof setInterval>|null} */
  let watchTimer = null;
  let syncing = false;
  /** address -> the last bind failure already logged (so a missing address is logged once, not every round) */
  /** @type {Map<string, string>} */
  const waitLogged = new Map();
  let closed = false;

  /** @param {string} address @param {number} port */
  const urlOf = (address, port) => `http://${address.includes(':') ? `[${address}]` : address}:${port}/`;

  /** @param {string} address @param {number} port @returns {Promise<import('node:http').Server>} */
  function listenOne(address, port) {
    return new Promise((resolve, reject) => {
      const server = createServer({ keepAliveTimeout: 5000 }, (req, res) => { app.handler(req, res); });
      server.once('error', reject);
      server.listen({ host: address, port }, () => {
        server.removeListener('error', reject);
        server.on('error', (error) => log('server_error', { address, message: error.message }));
        resolve(server);
      });
    });
  }

  /**
   * Start listening. The first address decides the port (port 0 = a free one); the others use the
   * same port. An address that has disappeared since it was looked up is skipped with a log line.
   * @param {{addresses: string[], port: number}} where
   * @returns {Promise<{port: number, bound: string[]}>}
   * @throws {HubStartError} `port_in_use`, `permission`, `listen_failed`
   */
  async function listen(where) {
    if (closed) throw new Error('hub server is closed');
    const bound = [];
    let port = where.port;
    try {
      for (const [i, address] of where.addresses.entries()) {
        try {
          const server = await listenOne(address, port);
          servers.push(server);
          byAddress.set(address, server);
          bound.push(address);
          port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
        } catch (error) {
          const code = /** @type {NodeJS.ErrnoException} */ (error).code;
          if (i > 0 && code === 'EADDRNOTAVAIL') {
            log('listen_skipped', { address, message: '그 주소가 더 이상 없어 건너뜁니다.' });
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      await closeServers();
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'EADDRINUSE') throw new HubStartError('port_in_use', `포트 ${port}번을 이미 다른 프로그램이 쓰고 있어 시작하지 못했습니다. 본체가 이미 켜져 있는지 확인해 주세요.`, error);
      if (code === 'EACCES') throw new HubStartError('permission', `포트 ${port}번을 열 권한이 없어 시작하지 못했습니다.`, error);
      throw new HubStartError('listen_failed', `포트를 열지 못해 시작하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, error);
    }
    boundPort = port;
    listenUrls = bound.map((a) => urlOf(a, port));
    return { port, bound };
  }

  /**
   * Bring the listening addresses in line with `wanted` after the start: an address that is wanted but
   * not served yet is bound on the same port (the Tailscale address of a hub that started before
   * Tailscale was up); once a NEW address is being served, addresses that are no longer wanted are
   * closed (the Tailscale address changed). The first address of `listen` (loopback) is never closed,
   * and an address that merely disappeared for a while keeps its socket. A bind that fails is logged
   * once per address and tried again on the next call. Never throws.
   * @param {string[]} wanted
   * @returns {Promise<{added: string[], removed: string[]}>}
   */
  async function syncAddresses(wanted) {
    /** @type {string[]} */
    const added = [];
    /** @type {string[]} */
    const removed = [];
    if (closed || syncing || boundPort === 0 || !Array.isArray(wanted)) return { added, removed };
    syncing = true;
    try {
      for (const address of wanted) {
        if (typeof address !== 'string' || byAddress.has(address)) continue;
        try {
          const server = await listenOne(address, boundPort);
          if (closed) {
            await new Promise((resolve) => { server.close(() => resolve(undefined)); });
            break;
          }
          servers.push(server);
          byAddress.set(address, server);
          waitLogged.delete(address);
          added.push(address);
          log('listen_added', { address, port: boundPort });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (waitLogged.get(address) !== message) {
            waitLogged.set(address, message);
            log('listen_wait', { address, port: boundPort, message });
          }
        }
      }
      if (added.length > 0) {
        const first = byAddress.keys().next().value;
        for (const [address, server] of [...byAddress]) {
          if (address === first || wanted.includes(address)) continue;
          byAddress.delete(address);
          const i = servers.indexOf(server);
          if (i !== -1) servers.splice(i, 1);
          await new Promise((resolve) => {
            server.close(() => resolve(undefined));
            server.closeAllConnections?.();
          });
          removed.push(address);
          log('listen_removed', { address, port: boundPort });
        }
      }
      if (added.length > 0 || removed.length > 0) listenUrls = [...byAddress.keys()].map((a) => urlOf(a, boundPort));
    } finally {
      syncing = false;
    }
    return { added, removed };
  }

  /**
   * Keep checking where the hub should listen (see `syncAddresses`). Call after `listen`.
   * @param {{addresses: () => string[], intervalMs?: number}} o  `addresses` returns the full wanted list
   */
  function watchAddresses(o) {
    if (closed || watchTimer !== null) return;
    watchTimer = setInterval(() => {
      let wanted;
      try {
        wanted = o.addresses();
      } catch {
        return;
      }
      void syncAddresses(wanted);
    }, o.intervalMs ?? DEFAULT_ADDRESS_WATCH_MS);
    watchTimer.unref?.();
  }

  async function closeServers() {
    byAddress.clear();
    const list = servers.splice(0);
    await Promise.all(list.map((s) => new Promise((resolve) => {
      s.close(() => resolve(undefined));
      s.closeAllConnections?.();
    })));
  }

  /**
   * Stop accepting, end every stream, stop listening. Does not touch config, store, manager or engine.
   * @returns {Promise<void>}
   */
  async function close() {
    if (closed) return;
    closed = true;
    for (const f of off) f();
    if (devicesTimer !== null) clearTimeout(devicesTimer);
    devicesTimer = null;
    if (watchTimer !== null) clearInterval(watchTimer);
    watchTimer = null;
    const done = closeServers();
    stream.close();
    await done;
  }

  return { handler: app.handler, routes: app.routes, stream, latest, listen, syncAddresses, watchAddresses, close };
}
