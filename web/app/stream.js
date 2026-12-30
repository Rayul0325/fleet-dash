// The server-sent-event stream with reconnect and backoff. No DOM at import time; the
// `EventSource` constructor and the timer are injectable.

import { DEVICE_STATUS } from './contract.js';

/** The exact six event names of the hub stream (spec 10.1). */
export const STREAM_EVENTS = Object.freeze(['sample', 'status', 'procs', 'warning', 'devices', 'views']);

/**
 * Delay before reconnect attempt `attempt` (0-based): 1 s, 2 s, 4 s ... capped at 30 s.
 * @param {number} attempt @param {number} [rand] 0..1 jitter source
 */
export function backoffDelay(attempt, rand = 0.5) {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.85 + rand * 0.3));
}

/**
 * @param {{
 *   url?: string,
 *   onEvent: (name:string, data:any) => void,
 *   onConnection: (state:'connecting'|'connected'|'disconnected') => void,
 *   onReconnect?: () => void,
 *   EventSourceImpl?: any, setTimer?: (fn:()=>void, ms:number)=>any, clearTimer?: (h:any)=>void, random?: () => number,
 * }} o
 * @returns {{close():void, reconnectNow():void}}
 */
export function connectStream(o) {
  const url = o.url ?? '/api/stream';
  const ES = o.EventSourceImpl ?? globalThis.EventSource;
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((h) => clearTimeout(h));
  const random = o.random ?? Math.random;
  let es = null;
  let attempt = 0;
  let timer = null;
  let closed = false;
  let wasDown = false;

  function open() {
    if (closed) return;
    o.onConnection(wasDown ? 'disconnected' : 'connecting');
    es = new ES(url);
    es.onopen = () => {
      attempt = 0;
      o.onConnection('connected');
      if (wasDown) {
        wasDown = false;
        o.onReconnect?.(); // events were missed: the caller re-reads /api/state
      }
    };
    for (const name of STREAM_EVENTS) {
      es.addEventListener(name, (e) => {
        let data = null;
        try {
          data = JSON.parse(e.data);
        } catch {
          return; // a broken line is dropped, the stream goes on
        }
        o.onEvent(name, data);
      });
    }
    es.onerror = () => {
      es?.close();
      es = null;
      wasDown = true;
      o.onConnection('disconnected');
      if (closed || timer) return;
      timer = setTimer(() => {
        timer = null;
        open();
      }, backoffDelay(attempt++, random()));
    };
  }

  open();
  return {
    close() {
      closed = true;
      if (timer) clearTimer(timer);
      timer = null;
      es?.close();
      es = null;
    },
    /** Retry right away (e.g. when the tab becomes visible again). */
    reconnectNow() {
      if (closed || es) return;
      if (timer) clearTimer(timer);
      timer = null;
      attempt = 0;
      open();
    },
  };
}

/** Korean label of a device state, for text next to a status dot. @param {string} status */
export function statusLabel(status) {
  return Object.hasOwn(DEVICE_STATUS, status) ? DEVICE_STATUS[/** @type {keyof typeof DEVICE_STATUS} */ (status)] : status;
}
