// Watches a running hub the way a browser would: one server-sent-event connection to /api/stream for
// `status`, `sample` and `procs`, and plain GETs of /api/state. It aggregates what each device did into
// a small JSON-able record per device (see `DeviceObservation`). It holds no opinion: `verdict.js` judges.

import { get as httpGet } from 'node:http';

/** The only keys a process row may carry (spec 4.5 `p` line; names only, never a command line). */
export const PROC_ROW_KEYS = Object.freeze(['name', 'pid', 'cpu', 'ram', 'gpu']);

/**
 * Does a process name look like a name and nothing more? A path or an argument list in it would be a
 * collected command line (hard constraint 5).
 * @param {unknown} name
 * @returns {string|null} why it does not look like a bare name, or null
 */
export function procNameProblem(name) {
  if (typeof name !== 'string' || name === '') return 'empty name';
  if (/[\\/]/.test(name)) return 'contains a path separator';
  if (/\s--?[A-Za-z]/.test(name)) return 'looks like arguments';
  return null;
}

/**
 * @typedef {object} DeviceObservation
 * @property {string} id
 * @property {Array<{atMs: number, status: string, statusReason: string|null}>} statuses  every status event, `atMs` = ms since the watch began
 * @property {number|null} firstOnlineAtMs
 * @property {number[]} sampleTimes  hub receive times (ms since the epoch) of every `s` line
 * @property {Record<string, number>} delivered  how many rounds carried a number for each name
 * @property {Record<string, number>} failed  how many rounds listed each name as read-failed
 * @property {Record<string, number>} last  the last number seen for each name
 * @property {{count: number, lastRows: {cpu: any[], ram: any[], gpu: any[]|null}|null, keyProblems: string[], nameProblems: string[]}} procs
 */

/** @param {string} id @returns {DeviceObservation} */
function emptyObservation(id) {
  return {
    id,
    statuses: [],
    firstOnlineAtMs: null,
    sampleTimes: [],
    delivered: {},
    failed: {},
    last: {},
    procs: { count: 0, lastRows: null, keyProblems: [], nameProblems: [] },
  };
}

/**
 * Start watching. The returned object keeps filling `observations` until `close()`.
 * @param {{port: number, host?: string, now?: () => number, origin?: number}} o (origin: the clock reading all times are measured from; default = when watching begins)
 * @returns {{observations: Map<string, DeviceObservation>, ready: Promise<void>, close: () => void, getState: () => Promise<any>, closedByServer: () => boolean}}
 */
export function watchHub(o) {
  const host = o.host ?? '127.0.0.1';
  const now = o.now ?? Date.now;
  const began = o.origin ?? now();
  /** @type {Map<string, DeviceObservation>} */
  const observations = new Map();
  const obs = (id) => {
    let x = observations.get(id);
    if (!x) { x = emptyObservation(id); observations.set(id, x); }
    return x;
  };
  let buffer = '';
  let closed = false;
  let serverClosed = false;
  /** @type {import('node:http').IncomingMessage|null} */
  let response = null;

  const onEvent = (name, data) => {
    if (name === 'status') {
      const x = obs(data.deviceId);
      x.statuses.push({ atMs: now() - began, status: data.status, statusReason: data.statusReason ?? null });
      if (data.status === 'online' && x.firstOnlineAtMs === null) x.firstOnlineAtMs = now() - began;
    } else if (name === 'sample') {
      const x = obs(data.deviceId);
      x.sampleTimes.push(data.ts);
      for (const [k, v] of Object.entries(data.v ?? {})) {
        x.delivered[k] = (x.delivered[k] ?? 0) + 1;
        x.last[k] = v;
      }
      for (const k of data.f ?? []) x.failed[k] = (x.failed[k] ?? 0) + 1;
    } else if (name === 'procs') {
      const x = obs(data.deviceId);
      x.procs.count += 1;
      x.procs.lastRows = { cpu: data.cpu, ram: data.ram, gpu: data.gpu };
      for (const list of [data.cpu, data.ram, data.gpu ?? []]) {
        for (const row of list ?? []) {
          for (const k of Object.keys(row)) if (!PROC_ROW_KEYS.includes(k) && !x.procs.keyProblems.includes(k)) x.procs.keyProblems.push(k);
          const why = procNameProblem(row.name);
          if (why !== null && x.procs.nameProblems.length < 5) x.procs.nameProblems.push(`${String(row.name).slice(0, 40)}: ${why}`);
        }
      }
    }
  };

  const ready = new Promise((resolve, reject) => {
    const req = httpGet({ host, port: o.port, path: '/api/stream', headers: { accept: 'text/event-stream' } }, (res) => {
      response = res;
      if (res.statusCode !== 200) { reject(new Error(`/api/stream answered ${res.statusCode}`)); return; }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let i;
        while ((i = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          let event = 'message';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (data.length === 0) continue;
          try { onEvent(event, JSON.parse(data.join('\n'))); } catch { /* a malformed event is ignored */ }
        }
      });
      res.on('close', () => { if (!closed) serverClosed = true; });
      resolve();
    });
    req.on('error', (e) => { if (!closed) reject(e); });
  });

  return {
    observations,
    ready,
    closedByServer: () => serverClosed,
    close() {
      closed = true;
      response?.destroy();
    },
    getState: () => getJson({ host, port: o.port, path: '/api/state' }),
  };
}

/** @param {{host: string, port: number, path: string}} o @returns {Promise<any>} */
export function getJson(o) {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: o.host, port: o.port, path: o.path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) reject(new Error(`${o.path} answered ${res.statusCode}`));
          else resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
}

/**
 * Gaps between consecutive rounds.
 * @param {readonly number[]} times ms since the epoch
 * @returns {{count: number, avgMs: number|null, minMs: number|null, maxMs: number|null}}
 */
export function intervalStats(times) {
  if (times.length < 2) return { count: times.length, avgMs: null, minMs: null, maxMs: null };
  const gaps = [];
  for (let i = 1; i < times.length; i += 1) gaps.push(times[i] - times[i - 1]);
  const sum = gaps.reduce((a, b) => a + b, 0);
  return { count: times.length, avgMs: Math.round(sum / gaps.length), minMs: Math.min(...gaps), maxMs: Math.max(...gaps) };
}
