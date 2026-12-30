// Small HTTP helpers shared by the server modules: JSON responses, the error body of spec 10.1,
// security headers and a size-limited JSON body reader.

import { ERROR_CODES, errorBody } from '../contract.js';

/**
 * Content-Security-Policy of every response: same-origin scripts, styles, images, fonts and
 * connections only; no inline script, no external host, never framed.
 */
export const DEFAULT_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Default limit of a request body in bytes (saved views are a few KiB). */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/**
 * An error that is answered to the client as `{error:{code,message,detail}}`.
 */
export class HttpError extends Error {
  /**
   * @param {keyof typeof ERROR_CODES} code one of the contract's error codes (the only codes a response may carry)
   * @param {string} message Korean text for the owner
   * @param {{detail?: unknown, status?: number, headers?: Record<string, string>}} [opts]
   *   `status` overrides the contract's status for transport-level answers (405, 413, 415, 500, 403 for views)
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.status = opts.status ?? ERROR_CODES[code];
    this.detail = opts.detail ?? null;
    this.headers = opts.headers ?? {};
  }
}

/**
 * Headers every response carries.
 * @param {import('node:http').ServerResponse} res
 * @param {string} csp
 */
export function setSecurityHeaders(res, csp) {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * Send a JSON value with an explicit UTF-8 content type. Strings inside the value (process names,
 * volume names ...) are passed through unchanged; nothing is ever turned into markup here.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  const buf = Buffer.from(text === undefined ? 'null' : text, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(buf);
}

/**
 * Send the error body of spec 10.1.
 * @param {import('node:http').ServerResponse} res
 * @param {HttpError} err
 */
export function sendHttpError(res, err) {
  sendJson(res, err.status, errorBody(err.code, err.message, err.detail), err.headers);
}

/**
 * Read a JSON object from the request body, refusing anything over `maxBytes`.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Record<string, unknown>>}
 * @throws {HttpError} bad_request (413 when too large) when there is no body, it is not JSON, or it is not an object
 */
export function readJsonObject(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(tooLarge(maxBytes));
      return;
    }
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      req.removeAllListeners('data');
      fn();
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish(() => reject(tooLarge(maxBytes)));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(() => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        reject(new HttpError('bad_request', '요청에 내용이 없습니다. JSON 형식의 내용이 필요합니다.'));
        return;
      }
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        reject(new HttpError('bad_request', '요청 내용이 JSON 형식이 아닙니다.'));
        return;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        reject(new HttpError('bad_request', '요청 내용은 JSON 객체({ ... })여야 합니다.'));
        return;
      }
      resolve(/** @type {Record<string, unknown>} */ (value));
    }));
    req.on('error', (err) => finish(() => reject(err)));
    req.on('aborted', () => finish(() => reject(new HttpError('bad_request', '요청이 도중에 끊겼습니다.'))));
  });
}

/** @param {number} maxBytes */
function tooLarge(maxBytes) {
  return new HttpError('bad_request', `요청 내용이 너무 큽니다(최대 ${Math.floor(maxBytes / 1024)}KB).`, {
    status: 413,
    headers: { Connection: 'close' },
  });
}
