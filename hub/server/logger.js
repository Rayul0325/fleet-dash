// The hub's log file: one JSON object per line, size-limited with one previous file kept.
//
// What goes in: start/stop, listen addresses, device status changes, helper results, device
// add/remove, settings changes, every hub_only rejection (remote address and route, never a request
// body). Callers must not hand it process command lines or secrets; long strings are cut anyway.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const MAX_STRING = 300;

/** @param {unknown} v */
function clean(v, depth = 0) {
  if (typeof v === 'string') return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}...` : v;
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (v instanceof Error) return clean(v.message, depth + 1);
  if (Array.isArray(v)) return depth > 3 ? '[...]' : v.slice(0, 50).map((x) => clean(x, depth + 1));
  if (typeof v === 'object' && v !== undefined) {
    if (depth > 3) return '{...}';
    /** @type {Record<string, unknown>} */
    const o = {};
    for (const [k, x] of Object.entries(v).slice(0, 50)) o[k] = clean(x, depth + 1);
    return o;
  }
  return undefined;
}

/**
 * @typedef {object} Logger
 * @property {(event: string, fields?: Record<string, unknown>) => void} log append one line (never throws)
 * @property {string} file
 */

/**
 * @param {{file: string, maxBytes?: number, now?: () => number, onError?: (e: unknown) => void}} options
 *   `maxBytes`: when the file would grow past this, it becomes `<file>.1` (replacing an older one) and a new file starts
 * @returns {Logger}
 */
export function createLogger(options) {
  const { file } = options;
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const now = options.now ?? Date.now;
  const onError = options.onError ?? (() => {});
  mkdirSync(dirname(file), { recursive: true });
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    size = 0;
  }
  return {
    file,
    log(event, fields = {}) {
      try {
        const t = now();
        const entry = { ...(clean(fields) ?? {}), at: new Date(t).toISOString(), event };
        // keep `at` and `event` first for people reading the file
        const line = `${JSON.stringify({ at: entry.at, event, ...entry })}\n`;
        const bytes = Buffer.byteLength(line);
        if (size > 0 && size + bytes > maxBytes) {
          renameSync(file, `${file}.1`);
          size = 0;
        }
        appendFileSync(file, line);
        size += bytes;
      } catch (error) {
        try { onError(error); } catch { /* ignore */ }
      }
    },
  };
}
