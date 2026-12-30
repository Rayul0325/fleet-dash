// The hub-only guard (spec section 9; handoff hard constraint 3) and the saved-view origin check.
//
// `checkHubOnly` is the ONE function every changing route goes through. A request passes only if
// ALL of these hold; each condition is its own statement so each can be tested (and mutation-checked)
// on its own:
//   1. remote   the peer address of the connection is a loopback address
//   2. host     the Host header's host part is localhost, 127.0.0.1 or [::1] (any port)
//   3. origin   if an Origin header is present, its host part is one of those three as well
//   4. type     a request that carries a body (POST, PUT, PATCH) has a JSON content type
// Headers such as X-Forwarded-For are never read: only the socket's own address counts.

/** @typedef {{headers: Record<string, string|string[]|undefined>, method?: string, socket?: {remoteAddress?: string}}} GuardRequest */
/** @typedef {{ok: true}|{ok: false, reason: 'remote'|'host'|'origin'|'type'}} HubOnlyResult */
/** @typedef {{ok: true}|{ok: false, reason: 'origin'|'type'}} ViewWriteResult */

/** The three host spellings that mean "this machine" in a Host or Origin header. */
export const HUB_HOSTS = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** @param {string|string[]|undefined} v @returns {string|undefined} */
function one(v) {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Is this the peer address of a loopback connection: IPv4 127.0.0.0/8, IPv6 ::1, or the
 * IPv4-mapped form ::ffff:127.x.x.x?
 * @param {unknown} address `socket.remoteAddress`
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  const a = address.toLowerCase();
  if (a === '::1') return true;
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  return m !== null && [m[1], m[2], m[3]].every((x) => Number(x) <= 255);
}

/**
 * The host part of a Host header value (port removed, lower case), or null when it is not shaped
 * like `host` or `host:port`.
 * @param {unknown} value
 * @returns {string|null}
 */
export function hostOfHostHeader(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value.trim());
  return m === null ? null : m[1].toLowerCase();
}

/**
 * The host part of an Origin header value, or null when it is absent-shaped (`null`, garbage).
 * @param {unknown} value
 * @returns {string|null}
 */
export function hostOfOrigin(value) {
  if (typeof value !== 'string') return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.hostname.toLowerCase();
}

/**
 * `host:port` of an Origin header value (used to compare with the Host header for saved views).
 * @param {unknown} value
 * @returns {string|null}
 */
function hostAndPortOfOrigin(value) {
  if (typeof value !== 'string') return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.host.toLowerCase();
}

/**
 * Does the request carry a body? (Content-Length above zero, or any Transfer-Encoding.)
 * @param {GuardRequest} req
 */
export function hasBody(req) {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const len = one(req.headers['content-length']);
  return len !== undefined && len.trim() !== '' && len.trim() !== '0';
}

/** @param {unknown} value a Content-Type header @returns {boolean} */
export function isJsonContentType(value) {
  if (typeof value !== 'string') return false;
  return value.split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * The hub-only guard. See the file header for the four conditions.
 * @param {GuardRequest} req
 * @returns {HubOnlyResult} `{ok: false, reason}` names the first condition that failed
 */
export function checkHubOnly(req) {
  // 1. remote
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return { ok: false, reason: 'remote' };
  // 2. host
  if (!HUB_HOSTS.includes(hostOfHostHeader(one(req.headers.host)) ?? '')) return { ok: false, reason: 'host' };
  // 3. origin
  const origin = one(req.headers.origin);
  if (origin !== undefined && !HUB_HOSTS.includes(hostOfOrigin(origin) ?? '')) return { ok: false, reason: 'origin' };
  // 4. type
  if (BODY_METHODS.has(req.method ?? '') && hasBody(req) && !isJsonContentType(one(req.headers['content-type']))) {
    return { ok: false, reason: 'type' };
  }
  return { ok: true };
}

/**
 * The check for saved-view writes (anyone on the private network may save views, but a random web
 * page may not): a JSON content type when there is a body, and, when an Origin header is present,
 * an origin whose host (and port) equals the request's Host header.
 * @param {GuardRequest} req
 * @returns {ViewWriteResult}
 */
export function checkViewWrite(req) {
  const origin = one(req.headers.origin);
  if (origin !== undefined) {
    const host = one(req.headers.host);
    const o = hostAndPortOfOrigin(origin);
    if (o === null || typeof host !== 'string' || o !== host.trim().toLowerCase()) return { ok: false, reason: 'origin' };
  }
  if (BODY_METHODS.has(req.method ?? '') && hasBody(req) && !isJsonContentType(one(req.headers['content-type']))) {
    return { ok: false, reason: 'type' };
  }
  return { ok: true };
}
