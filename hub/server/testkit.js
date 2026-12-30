// Helpers for the hub/server tests (not a test file itself, not used at run time).
// A hub is started in-process on a temporary folder with the fake devices of test/fixtures; no real
// ssh runs, the port is chosen by the system (port 0), everything is removed when the test ends.

import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { openConfig } from './../config/index.js';
import { startHub } from '../main.js';
import { createFakeSpawn } from '../../test/fixtures/fake-device/index.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn()` is truthy; rejects with a readable message after `timeoutMs`. */
export async function waitFor(fn, { timeoutMs = 6000, intervalMs = 5, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${label}`);
    await sleep(intervalMs);
  }
}

/** Fast timings for the connection manager in tests. */
export const FAST = Object.freeze({
  silenceMs: 400, helloTimeoutMs: 1000, retryMinMs: 30, retryMaxMs: 100, killGraceMs: 60,
  commandTimeoutMs: 3000, installTimeoutMs: 5000, purgeIntervalMs: 3_600_000,
});

/**
 * @typedef {object} HubEnvOptions
 * @property {string[]} [devices]  devices that stay listed (default ['m01']); the other seeded ones are removed before the hub starts
 * @property {string} [self]  selfDeviceId (default 'zz-self': nobody is local)
 * @property {Record<string, any>} [fake]  FakeDeviceConfig by id (default: a fast mac collector for each listed device)
 * @property {string[]} [hostNames]  SSH names (default: listed devices plus the six seeded ones)
 * @property {Record<string, any>} [start]  extra startHub options
 * @property {'inproc'|'process'} [mode]
 * @property {string} [dir]  use this existing folder instead of a new one
 * @property {boolean} [autoStop]  default true
 * @property {(config: any) => void} [prepare]  change the settings file before the hub opens it
 */

/**
 * Start a hub for a test.
 * @param {import('node:test').TestContext} t
 * @param {HubEnvOptions} [o]
 */
export async function makeHub(t, o = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'fd-hub-'));
  const keep = o.devices ?? ['m01'];
  const self = o.self ?? 'zz-self';
  const names = o.hostNames ?? ['m01', 'm02', 'm03', 'win1', 'win2', 'win3', ...keep];
  // Prepare the settings file: only `keep` stays listed (the hub then opens an existing file).
  const prep = openConfig({ path: join(dir, 'settings.json'), selfDeviceId: self, hostNames: () => names, flushIntervalMs: 3_600_000 });
  for (const d of prep.listDevices()) if (!keep.includes(d.id) && !d.local) prep.removeDevice(d.id);
  for (const id of keep) if (!prep.getDevice(id)) prep.addDevice(id);
  o.prepare?.(prep);
  prep.close();
  const collector = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
  const fakeDevices = {};
  for (const id of keep) fakeDevices[id] = { kind: 'mac', collector };
  Object.assign(fakeDevices, o.fake ?? {});
  const spawn = createFakeSpawn({ devices: fakeDevices, local: { collector }, mode: o.mode ?? 'inproc' });
  const allowed = { current: names };
  const hub = await startHub({
    dev: false,
    port: 0,
    dataDir: dir,
    selfDeviceId: self,
    spawn,
    hostNames: () => allowed.current,
    helper: { version: '9.9.9', build: async () => ({ ok: false, reason: 'no_compiler', message: 'no compiler (test)', detail: '' }) },
    interfaces: () => ({}),
    out: () => {},
    manager: { ...FAST },
    server: { heartbeatMs: 60_000, devicesCoalesceMs: 15 },
    ...(o.start ?? {}),
  });
  const env = {
    dir, hub, spawn, fakeDevices, allowed,
    port: hub.port,
    config: hub.config, store: hub.store, manager: hub.manager, engine: hub.engine, collector,
    /** log lines written so far, parsed */
    logLines: () => readLog(hub.logFile),
  };
  if (o.autoStop !== false) {
    t.after(async () => {
      await hub.stop();
      if (o.dir === undefined) rmSync(dir, { recursive: true, force: true });
    });
  }
  return env;
}

/** @param {string} file */
export async function readLog(file) {
  const { readFileSync } = await import('node:fs');
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * One real HTTP request to the hub on 127.0.0.1.
 * @param {{port: number}} env
 * @param {{method?: string, path: string, headers?: Record<string,string>, body?: unknown, rawBody?: string, json?: boolean}} o
 *   `body` is sent as JSON with a JSON content type; `rawBody` is sent as is (set the headers yourself)
 * @returns {Promise<{status: number, headers: Record<string, any>, text: string, json: any}>}
 */
export function call(env, o) {
  return new Promise((resolve, reject) => {
    const headers = { ...(o.headers ?? {}) };
    let payload = null;
    if (o.body !== undefined) {
      payload = JSON.stringify(o.body);
      headers['content-type'] ??= 'application/json';
    } else if (o.rawBody !== undefined) payload = o.rawBody;
    if (payload !== null) headers['content-length'] = String(Buffer.byteLength(payload));
    const req = httpRequest({ host: '127.0.0.1', port: env.port, method: o.method ?? 'GET', path: o.path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * An open stream (server-sent events) from the hub.
 * @param {{port: number}} env
 * @param {{pause?: boolean}} [o]  `pause`: never read from the socket (a slow client)
 */
export function openStream(env, o = {}) {
  /** @type {Array<{event: string, data: any}>} */
  const events = [];
  const comments = [];
  let buf = '';
  let status = 0;
  let headers = {};
  let closed = false;
  /** @type {import('node:http').IncomingMessage|null} */
  let response = null;
  const req = httpRequest({ host: '127.0.0.1', port: env.port, path: '/api/stream', headers: { accept: 'text/event-stream' } });
  const ready = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      response = res;
      status = res.statusCode ?? 0;
      headers = res.headers;
      res.setEncoding('utf8');
      res.on('close', () => { closed = true; });
      if (o.pause) res.pause();
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let event = 'message';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) comments.push(line);
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (data.length > 0) events.push({ event, data: JSON.parse(data.join('\n')) });
        }
      });
      resolve(undefined);
    });
    req.on('error', (e) => { closed = true; if (!response) reject(e); });
  });
  req.end();
  return {
    ready,
    events, comments,
    get status() { return status; },
    get headers() { return headers; },
    get closed() { return closed; },
    of: (name) => events.filter((e) => e.event === name),
    waitEvent: (name, pred = () => true, label = name) => waitFor(() => events.find((e) => e.event === name && pred(e.data)), { label: `event ${label}` }),
    close: () => { req.destroy(); response?.destroy(); },
  };
}

/**
 * Drive the request handler directly with a made-up peer address (a non-loopback connection cannot
 * be opened in a test, and the hub must not be reachable from outside while testing).
 * @param {(req: any, res: any) => Promise<void>} handler
 * @param {{remote: string, method?: string, url: string, headers?: Record<string,string>, body?: string}} o
 * @returns {Promise<{status: number, headers: Record<string, any>, text: string, json: any}>}
 */
export function fakeCall(handler, o) {
  const body = o.body ?? '';
  const headers = { ...(o.headers ?? {}) };
  if (o.body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
  const req = Readable.from(body === '' ? [] : [Buffer.from(body)]);
  Object.assign(req, { method: o.method ?? 'GET', url: o.url, headers, socket: { remoteAddress: o.remote, destroy() {} } });
  return new Promise((resolve, reject) => {
    const sink = new PassThrough();
    const chunks = [];
    sink.on('data', (c) => chunks.push(c));
    const res = Object.assign(new (class extends PassThrough {})(), {
      statusCode: 200,
      headersSent: false,
      _headers: {},
      setHeader(k, v) { this._headers[k.toLowerCase()] = v; },
      getHeader(k) { return this._headers[k.toLowerCase()]; },
      writeHead(status, h = {}) {
        this.statusCode = status;
        for (const [k, v] of Object.entries(h)) this._headers[k.toLowerCase()] = v;
        this.headersSent = true;
      },
    });
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json;
      try { json = JSON.parse(text); } catch { json = undefined; }
      resolve({ status: res.statusCode, headers: res._headers, text, json });
    });
    res.on('error', reject);
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
