// Server-sent events (spec 10.1 `GET /api/stream`).
//
// One StreamHub keeps the open connections. It sends exactly the six event names of the contract
// (`SSE_EVENTS`), a comment line as a heartbeat so idle connections stay open and dead ones are
// noticed, and it never lets one slow or dead client hold up the others: a write never waits, a
// client is removed on close or error, and a client whose buffered output grows past a limit is
// dropped (its connection is destroyed) instead of letting memory grow.

import { SSE_EVENTS } from '../contract.js';

export const DEFAULT_HEARTBEAT_MS = 15_000;
/** A client with more than this many unsent bytes queued is dropped. */
export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * @typedef {object} StreamOptions
 * @property {number} [heartbeatMs]  interval of the `: heartbeat` comment line (default 15 s)
 * @property {number} [maxBufferedBytes]  drop a client that has more than this queued (default 1 MiB)
 * @property {{setInterval: Function, clearInterval: Function}} [timers]
 * @property {(info: {reason: 'slow'|'error'|'closed', remoteAddress: string|null}) => void} [onClientGone]
 */

export class StreamHub {
  /** @param {StreamOptions} [options] */
  constructor(options = {}) {
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.timers = options.timers ?? { setInterval, clearInterval };
    this.onClientGone = options.onClientGone ?? (() => {});
    /** @type {Set<import('node:http').ServerResponse>} */
    this.clients = new Set();
    /** @type {any} */
    this.timer = null;
    this.closed = false;
  }

  /** Number of open connections. */
  get size() {
    return this.clients.size;
  }

  /**
   * Take over a request as a stream client: send the headers and a first comment, and keep the
   * response open. Nothing historical is sent; the screen reads `/api/state` first.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {Record<string, string>} [headers] extra response headers (security headers)
   */
  add(req, res, headers = {}) {
    if (this.closed) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
      res.end('본체가 꺼지는 중입니다.\n');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...headers,
    });
    const remoteAddress = req.socket?.remoteAddress ?? null;
    const gone = (reason) => {
      if (!this.clients.delete(res)) return;
      this.stopTimerIfIdle();
      try {
        this.onClientGone({ reason, remoteAddress });
      } catch { /* a log sink must not break the stream */ }
    };
    res.on('close', () => gone('closed'));
    res.on('error', () => { gone('error'); res.destroy(); });
    req.on('error', () => { gone('error'); });
    this.clients.add(res);
    // `retry:` tells the browser how soon to reconnect; the comment makes the headers go out now.
    this.writeTo(res, 'retry: 3000\n: connected\n\n');
    this.startTimer();
  }

  /**
   * Send one event to every client.
   * @param {'sample'|'status'|'procs'|'warning'|'devices'|'views'} event one of `SSE_EVENTS`
   * @param {unknown} payload JSON-serialisable
   * @throws {TypeError} unknown event name
   */
  broadcast(event, payload) {
    if (!SSE_EVENTS.includes(event)) throw new TypeError(`unknown stream event "${String(event)}" (one of ${SSE_EVENTS.join(', ')})`);
    if (this.clients.size === 0) return;
    const text = `event: ${event}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
    for (const res of [...this.clients]) this.writeTo(res, text);
  }

  /** Send the heartbeat comment to every client now. */
  heartbeat() {
    for (const res of [...this.clients]) this.writeTo(res, `: heartbeat ${Date.now()}\n\n`);
  }

  /**
   * Write without ever waiting. A client that cannot take more is dropped.
   * @param {import('node:http').ServerResponse} res @param {string} text
   */
  writeTo(res, text) {
    const drop = (reason) => {
      if (this.clients.delete(res)) {
        this.stopTimerIfIdle();
        try {
          this.onClientGone({ reason, remoteAddress: res.socket?.remoteAddress ?? null });
        } catch { /* ignore */ }
      }
      res.destroy();
    };
    if (res.destroyed || res.writableEnded) { drop('closed'); return; }
    try {
      res.write(text);
    } catch {
      drop('error');
      return;
    }
    if (res.writableLength > this.maxBufferedBytes) drop('slow');
  }

  startTimer() {
    if (this.timer !== null || this.heartbeatMs <= 0) return;
    this.timer = this.timers.setInterval(() => this.heartbeat(), this.heartbeatMs);
    this.timer?.unref?.();
  }

  stopTimerIfIdle() {
    if (this.timer !== null && this.clients.size === 0) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** End every connection and stop the heartbeat. Later `add` calls are refused. */
  close() {
    this.closed = true;
    if (this.timer !== null) this.timers.clearInterval(this.timer);
    this.timer = null;
    for (const res of [...this.clients]) {
      this.clients.delete(res);
      try { res.end(); } catch { /* ignore */ }
      res.destroy();
    }
  }
}
