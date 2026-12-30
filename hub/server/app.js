// The request handler of the hub: the route table of spec 10.1, the dispatcher, and the handlers.
//
// Access classes of a route (`access`):
//   public  anyone who can reach the hub (reading, and nothing that changes devices or settings)
//   views   saved views: anyone on the private network, but the write needs a JSON body and a
//           same-origin Origin (checkViewWrite)
//   hub     only requests coming from the hub machine itself: ALL of them go through ONE function,
//           `guard` (checkHubOnly), before the handler runs
// Every route that changes something (POST, PUT, PATCH, DELETE) must be `hub`, except the saved-view
// routes under /api/views. `assertRouteTable` enforces that when the table is built, so a route added
// later without the guard stops the hub from starting (and fails its test).

import {
  DEFAULTS, ERROR_CODES, RANGES, derivedSeriesNames, errorBody, isValidDeviceId, isValidSeriesName,
} from '../contract.js';
import { ConfigError, ConfigFileError } from '../config/index.js';
import { checkHubOnly, checkViewWrite } from './guard.js';
import {
  DEFAULT_CSP, DEFAULT_MAX_BODY_BYTES, HttpError, readJsonObject, sendHttpError, sendJson, setSecurityHeaders,
} from './http-util.js';
import { createStaticServer } from './static.js';

const DAY_MS = 86_400_000;
const MAX_SERIES_PER_QUERY = 500;

const HUB_ONLY_MESSAGE = '이 변경은 대시보드를 돌리는 컴퓨터(맥 스튜디오)에서만 할 수 있습니다. 맥 스튜디오에서 직접 열거나, 다른 기기에서는 SSH 터널(ssh -L)로 맥 스튜디오에 연결해 주소창에 localhost로 열어 주세요.';

/**
 * @typedef {object} Route
 * @property {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'} method
 * @property {string} path  `/api/devices/:id` style; a `:name` segment matches one non-empty segment
 * @property {'public'|'views'|'hub'} access
 * @property {boolean} [body]  the handler wants a JSON object body
 * @property {(c: RouteContext) => Promise<void>|void} handler
 *
 * @typedef {object} RouteContext
 * @property {import('node:http').IncomingMessage} req
 * @property {import('node:http').ServerResponse} res
 * @property {URL} url
 * @property {Record<string, string>} params
 * @property {Record<string, unknown>} body  `{}` when the route takes no body
 */

/** Methods that change something. */
const CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Refuse a route table in which a changing route outside /api/views is not behind the hub guard,
 * or in which a hub/views route is a plain read of the wrong class.
 * @param {readonly Route[]} routes
 */
export function assertRouteTable(routes) {
  const seen = new Set();
  for (const r of routes) {
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) throw new Error(`route table: duplicate route ${key}`);
    seen.add(key);
    const isView = r.path === '/api/views' || r.path.startsWith('/api/views/');
    if (CHANGING.has(r.method) && !isView && r.access !== 'hub') throw new Error(`route table: ${key} changes something and must be behind the hub-only guard (access: 'hub')`);
    if (CHANGING.has(r.method) && isView && r.access !== 'views') throw new Error(`route table: ${key} must use the saved-view write check (access: 'views')`);
    if (!r.path.startsWith('/api/')) throw new Error(`route table: ${key} is not an /api/ route`);
  }
}

// ---------------------------------------------------------------- small helpers

/** @param {string|null} v @param {string} what */
function parseTime(v, what) {
  if (v === null) return null;
  if (!/^\d{1,16}$/.test(v)) throw new HttpError('bad_request', `${what} 값이 올바르지 않습니다. 1970년 1월 1일부터의 밀리초 숫자여야 합니다.`);
  return Number(v);
}

/** @param {string} id */
function decodeParam(id) {
  try {
    return decodeURIComponent(id);
  } catch {
    throw new HttpError('bad_request', '주소의 이름이 올바르지 않습니다.');
  }
}

const HELPER_MESSAGES = Object.freeze({
  not_needed: '이 기기는 맥이 아니어서 보조 프로그램이 필요 없습니다.',
  unreachable: '기기가 응답하지 않아 보조 프로그램을 설치하지 못했습니다.',
  auth_failed: '기기가 접속을 거부해 보조 프로그램을 설치하지 못했습니다.',
  unsupported: '지원하지 않는 종류의 기기라 보조 프로그램을 설치하지 못했습니다.',
  failed: '보조 프로그램을 설치하지 못했습니다.',
  stopped: '본체가 꺼지는 중이라 설치하지 못했습니다.',
});

/**
 * Everything a handler needs. Built by `createHubServer` (hub.js).
 * @typedef {object} AppContext
 * @property {any} config  hub/config object
 * @property {any} store  hub/store object
 * @property {any} manager  connection manager (`getStatus`, `reinstallHelper`)
 * @property {any} engine  warning engine (`openWarnings`, `removeDevice`, `restoreDevice`)
 * @property {() => string[]} hostNames  synchronous SSH connection names
 * @property {Map<string, import('./latest.js').LatestEntry>} latest  latest known values per device (see latest.js)
 * @property {import('./stream.js').StreamHub} stream
 * @property {(event: string, fields?: Record<string, unknown>) => void} log
 * @property {() => number} now
 */

/** @param {AppContext} c @param {any} d a config device record */
export function deviceView(c, d) {
  const rt = c.manager.getStatus(d.id);
  return {
    ...d,
    status: rt?.status ?? 'connecting',
    statusReason: rt ? rt.statusReason : d.statusReason,
    helper: rt?.helper ?? d.helper,
    lastSeenAt: rt?.lastSeenAt ?? d.lastSeenAt,
  };
}

/**
 * Latest known values of a device, limited to the names its stored series list allows (a name that
 * is not in the list is "cannot measure" and must never be painted).
 * @param {AppContext} c @param {any} d
 */
function latestOf(c, d) {
  const e = c.latest.get(d.id);
  if (!e || !Array.isArray(d.series)) return null;
  const allowed = new Set([...d.series, ...derivedSeriesNames(d.series)]);
  /** @type {Record<string, number>} */
  const v = {};
  for (const [k, x] of Object.entries(e.v)) if (allowed.has(k)) v[k] = x;
  /** @type {Record<string, number>} */
  const at = {};
  for (const [k, x] of Object.entries(e.at)) if (allowed.has(k)) at[k] = x;
  return { ts: e.ts, v, f: e.f.filter((n) => allowed.has(n)), at };
}

/**
 * The device a query names: listed, else `bad_request` (unknown) or `not_found` (removed).
 * @param {AppContext} c @param {URL} url
 */
function queryDevice(c, url) {
  const id = url.searchParams.get('device');
  if (id === null || id === '') throw new HttpError('bad_request', '기기 이름(device)이 필요합니다.');
  const d = isValidDeviceId(id) ? c.config.getDevice(id, { includeRemoved: true }) : null;
  if (d === null) throw new HttpError('bad_request', '알 수 없는 기기입니다.');
  if (d.removedAt !== null) throw new HttpError('not_found', '삭제된 기기입니다.');
  return d;
}

// ---------------------------------------------------------------- the route table

/**
 * @param {AppContext} c
 * @param {{isHubLocal: (req: import('node:http').IncomingMessage) => boolean, urls?: () => string[]}} h
 * @returns {Route[]}
 */
export function buildRoutes(c, h) {
  /** @type {Route[]} */
  const routes = [
    {
      method: 'GET', path: '/api/state', access: 'public',
      handler: ({ req, res }) => {
        const devices = c.config.listDevices();
        /** @type {Record<string, {ts: number, v: Record<string, number>, f: string[]}>} */
        const latest = {};
        for (const d of devices) {
          const l = latestOf(c, d);
          if (l) latest[d.id] = l;
        }
        sendJson(res, 200, {
          devices: devices.map((d) => deviceView(c, d)),
          views: c.config.listViews(),
          settings: c.config.getSettings(),
          warnings: c.engine.openWarnings(),
          latest,
          isHubLocal: h.isHubLocal(req),
          urls: h.urls ? h.urls() : [],
          now: c.now(),
        });
      },
    },
    {
      method: 'GET', path: '/api/stream', access: 'public',
      handler: ({ req, res }) => { c.stream.add(req, res); },
    },
    {
      method: 'GET', path: '/api/history', access: 'public',
      handler: ({ res, url }) => {
        const d = queryDevice(c, url);
        const raw = url.searchParams.get('series');
        if (raw === null || raw === '') throw new HttpError('bad_request', '값 이름(series)이 필요합니다. 쉼표로 여러 개를 이어 쓸 수 있습니다.');
        const series = [...new Set(raw.split(','))];
        if (series.length > MAX_SERIES_PER_QUERY) throw new HttpError('bad_request', `한 번에 ${MAX_SERIES_PER_QUERY}개까지만 요청할 수 있습니다.`);
        for (const name of series) {
          if (!isValidSeriesName(name)) throw new HttpError('bad_request', `알 수 없는 값 이름입니다: ${name.slice(0, 60)}`);
        }
        const to = parseTime(url.searchParams.get('to'), 'to') ?? c.now();
        let from = parseTime(url.searchParams.get('from'), 'from');
        const range = url.searchParams.get('range');
        if (range !== null && !Object.hasOwn(RANGES, range)) throw new HttpError('bad_request', `알 수 없는 기간입니다: ${range.slice(0, 20)} (${Object.keys(RANGES).join(', ')} 중에서 고르세요)`);
        if (from === null) {
          if (range === null) throw new HttpError('bad_request', '시작 시각(from) 또는 기간(range)이 필요합니다.');
          from = to - RANGES[/** @type {keyof typeof RANGES} */ (range)].ms;
        }
        if (from > to) throw new HttpError('bad_request', '시작 시각(from)이 끝 시각(to)보다 늦습니다.');
        const pointsRaw = url.searchParams.get('points');
        /** @type {number|undefined} */
        let points;
        if (pointsRaw !== null) {
          if (!/^\d{1,6}$/.test(pointsRaw) || Number(pointsRaw) < 1) throw new HttpError('bad_request', '점 개수(points)는 1 이상의 정수여야 합니다.');
          points = Number(pointsRaw);
        }
        sendJson(res, 200, c.store.history({ deviceId: d.id, series, from, to, ...(points === undefined ? {} : { points }) }));
      },
    },
    {
      method: 'GET', path: '/api/procs', access: 'public',
      handler: ({ res, url }) => {
        const d = queryDevice(c, url);
        const at = parseTime(url.searchParams.get('at'), 'at') ?? c.now();
        sendJson(res, 200, c.store.getProcs(d.id, at));
      },
    },
    {
      method: 'GET', path: '/api/warnings', access: 'public',
      handler: ({ res, url }) => {
        const since = parseTime(url.searchParams.get('since'), 'since') ?? c.now() - c.config.getSettings().retentionDays * DAY_MS;
        const list = c.store.warningsSince(since);
        const open = (w) => (w.state === 'cleared' ? 1 : 0);
        sendJson(res, 200, list.sort((a, b) => open(a) - open(b) || b.startedAt - a.startedAt));
      },
    },
    // ---- saved views: anyone on the private network
    {
      method: 'GET', path: '/api/views', access: 'public',
      handler: ({ res }) => sendJson(res, 200, c.config.listViews()),
    },
    {
      method: 'POST', path: '/api/views', access: 'views', body: true,
      handler: ({ res, body }) => {
        const view = c.config.createView(body);
        c.log('view_created', { viewId: view.id });
        sendJson(res, 201, view);
      },
    },
    {
      method: 'PUT', path: '/api/views/:id', access: 'views', body: true,
      handler: ({ res, params, body }) => {
        const view = c.config.updateView(params.id, body);
        c.log('view_updated', { viewId: view.id });
        sendJson(res, 200, view);
      },
    },
    {
      method: 'DELETE', path: '/api/views/:id', access: 'views',
      handler: ({ res, params }) => {
        const view = c.config.deleteView(params.id);
        c.log('view_deleted', { viewId: view.id });
        sendJson(res, 200, view);
      },
    },
    // ---- hub machine only
    {
      method: 'POST', path: '/api/devices', access: 'hub', body: true,
      handler: ({ res, body }) => {
        const id = body.id;
        if (typeof id !== 'string') throw new HttpError('bad_request', '기기 이름(id)이 필요합니다.');
        const before = isValidDeviceId(id) ? c.config.getDevice(id, { includeRemoved: true }) : null;
        const device = c.config.addDevice(id);
        if (before !== null && before.removedAt !== null) c.engine.restoreDevice(id);
        c.log('device_added', { deviceId: id, revived: before !== null && before.removedAt !== null });
        sendJson(res, 201, deviceView(c, device));
      },
    },
    {
      method: 'PATCH', path: '/api/devices/:id', access: 'hub', body: true,
      handler: ({ res, params, body }) => {
        const device = c.config.patchDevice(params.id, body);
        c.log('device_changed', { deviceId: params.id, fields: Object.keys(body) });
        sendJson(res, 200, deviceView(c, device));
      },
    },
    {
      method: 'DELETE', path: '/api/devices/:id', access: 'hub',
      handler: ({ res, params }) => {
        const device = c.config.removeDevice(params.id);
        c.engine.removeDevice(params.id, c.now());
        c.latest.delete(params.id);
        c.log('device_removed', { deviceId: params.id });
        sendJson(res, 200, device);
      },
    },
    {
      method: 'POST', path: '/api/devices/:id/helper', access: 'hub',
      handler: async ({ res, params }) => {
        const listed = isValidDeviceId(params.id) ? c.config.getDevice(params.id) : null;
        if (listed === null) throw new HttpError('not_found', '그런 기기를 찾을 수 없습니다.');
        const r = await c.manager.reinstallHelper(params.id);
        if (r.reason === 'not_found') throw new HttpError('not_found', '그런 기기를 찾을 수 없습니다.');
        c.log('helper_reinstall', { deviceId: params.id, ok: r.ok, reason: r.reason ?? null });
        const message = r.ok
          ? '보조 프로그램을 설치했습니다.'
          : (r.reason === 'failed' && r.helper?.reason) || HELPER_MESSAGES[r.reason] || '보조 프로그램을 설치하지 못했습니다.';
        sendJson(res, 200, { ...r, message });
      },
    },
    {
      method: 'GET', path: '/api/host-names', access: 'hub',
      handler: ({ res }) => {
        const all = c.config.listDevices({ includeRemoved: true });
        const listed = new Set(all.filter((d) => d.removedAt === null).map((d) => d.id));
        const removed = new Set(all.filter((d) => d.removedAt !== null).map((d) => d.id));
        const names = [...new Set(c.hostNames())].filter((n) => isValidDeviceId(n) && !listed.has(n)).sort();
        sendJson(res, 200, names.map((name) => ({ name, removed: removed.has(name) })));
      },
    },
    {
      method: 'PUT', path: '/api/settings', access: 'hub', body: true,
      handler: ({ res, body }) => handleSettings(c, res, body),
    },
  ];
  assertRouteTable(routes);
  return routes;
}

// ---------------------------------------------------------------- PUT /api/settings

/**
 * Warning-rule edits and the retention days. EVERY shortening of the retention (a value lower than the
 * current one) needs `confirmErase: true`; without it the answer is 409 `confirm_required` with
 * `store.previewRetention(days)` as detail (which may report zero devices). With it the setting is saved
 * and the data is erased. Raising or keeping the value needs no confirmation.
 *
 * If `store.applyRetention` throws after the setting was saved, the NEW setting stays. The store sets its
 * own retention to the new value first and only then erases (see `HistoryStore.applyRetention`), so a failure
 * in the erasing leaves the store on the new value too and its regular maintenance finishes the clean-up.
 * The one throw before it adopts the value is a closed store; the days are validated here, so the store's own
 * check cannot fail. A closed store means the hub is stopping, and the next start opens the store with the
 * saved setting. In every case setting and store end up on the same value.
 * @param {AppContext} c @param {import('node:http').ServerResponse} res @param {Record<string, unknown>} body
 */
function handleSettings(c, res, body) {
  const { confirmErase, ...change } = body;
  if (confirmErase !== undefined && typeof confirmErase !== 'boolean') throw new HttpError('bad_request', 'confirmErase는 true 또는 false여야 합니다.');
  const before = c.config.getSettings();
  const hasDays = Object.hasOwn(change, 'retentionDays');
  /** @type {number|null} */
  let days = null;
  if (hasDays) {
    const d = change.retentionDays;
    if (!Number.isInteger(d) || /** @type {number} */ (d) < DEFAULTS.retentionDaysMin || /** @type {number} */ (d) > DEFAULTS.retentionDaysMax) {
      throw new HttpError('bad_request', `보관 기간은 ${DEFAULTS.retentionDaysMin}일 이상 ${DEFAULTS.retentionDaysMax}일 이하의 정수여야 합니다.`);
    }
    days = /** @type {number} */ (d);
    if (days < before.retentionDays && confirmErase !== true) {
      const preview = c.store.previewRetention(days);
      throw new HttpError('confirm_required', `보관 기간을 ${days}일로 줄이면 ${days}일보다 오래된 기록 ${preview.deviceCount}개 기기분이 지워집니다. 계속하려면 확인이 필요합니다.`, { detail: preview });
    }
  }
  const after = c.config.setSettings(change);
  if (days !== null) {
    try {
      const erased = c.store.applyRetention(days);
      if (days < before.retentionDays) c.log('retention_erased', { days, ...erased });
    } catch (error) {
      // The owner confirmed this change: the new setting stays saved (see above), the store is on it too.
      c.log('retention_apply_failed', { days, from: before.retentionDays, message: error instanceof Error ? error.message : String(error) });
      throw new HttpError('bad_request', `보관 기간 설정은 ${days}일로 바뀌었지만 오래된 기록을 지우는 중에 문제가 생겼습니다. 남은 정리는 본체가 곧 이어서 마칩니다.`, { status: 500 });
    }
  }
  const rulesChanged = JSON.stringify(before.warningRules) !== JSON.stringify(after.warningRules);
  c.log('settings_changed', {
    retentionDays: before.retentionDays === after.retentionDays ? undefined : { from: before.retentionDays, to: after.retentionDays },
    warningRules: rulesChanged ? after.warningRules.map((r) => ({ id: r.id, threshold: r.threshold, sustainSec: r.sustainSec })) : undefined,
  });
  sendJson(res, 200, after);
}

// ---------------------------------------------------------------- the dispatcher

/**
 * Build the handler for `http.createServer`.
 * @param {AppContext} c
 * @param {object} o
 * @param {string} o.webRoot folder of the screen
 * @param {string} [o.csp] Content-Security-Policy value
 * @param {number} [o.maxBodyBytes]
 * @param {(req: any) => import('./guard.js').HubOnlyResult} [o.guard] the hub-only guard; only tests replace it
 * @param {() => string[]} [o.urls] the addresses the hub is listening on, as `http://<address>:<port>/` (shown by `/api/state`)
 * @returns {{handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>, routes: Route[]}}
 */
export function createApp(c, o) {
  const guard = o.guard ?? checkHubOnly;
  const csp = o.csp ?? DEFAULT_CSP;
  const maxBody = o.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const statics = createStaticServer(o.webRoot);
  const routes = buildRoutes(c, { isHubLocal: (req) => guard(req).ok, urls: o.urls });
  const compiled = routes.map((r) => ({ route: r, parts: r.path.split('/').filter(Boolean) }));

  /** @param {string[]} parts @returns {{params: Record<string,string>}|null} */
  function matchPath(pattern, parts) {
    if (pattern.length !== parts.length) return null;
    /** @type {Record<string, string>} */
    const params = {};
    for (let i = 0; i < pattern.length; i += 1) {
      if (pattern[i].startsWith(':')) {
        if (parts[i] === '') return null;
        params[pattern[i].slice(1)] = decodeParam(parts[i]);
      } else if (pattern[i] !== parts[i]) return null;
    }
    return { params };
  }

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function handler(req, res) {
    setSecurityHeaders(res, csp);
    try {
      // Only origin-form targets (`/path?query`) are accepted. The target is appended to a fixed
      // origin so that `//x` stays a path (it is not read as a protocol-relative URL).
      const target = req.url ?? '/';
      let url;
      try {
        if (!target.startsWith('/')) throw new Error('not origin-form');
        url = new URL(`http://hub.invalid${target}`);
      } catch {
        throw new HttpError('bad_request', '주소가 올바르지 않습니다.');
      }
      const pathname = url.pathname;
      if (pathname !== '/api' && !pathname.startsWith('/api/')) {
        await statics.serve(req, res, pathname, {});
        return;
      }
      const parts = pathname.split('/').filter(Boolean);
      /** @type {Array<{route: Route, params: Record<string,string>}>} */
      const hits = [];
      for (const { route, parts: p } of compiled) {
        const m = matchPath(p, parts);
        if (m) hits.push({ route, params: m.params });
      }
      if (hits.length === 0) throw new HttpError('not_found', '그런 주소는 없습니다.');
      const hit = hits.find((x) => x.route.method === req.method);
      if (!hit) {
        const allow = [...new Set(hits.map((x) => x.route.method))].join(', ');
        throw new HttpError('bad_request', `이 주소는 ${allow} 요청만 받습니다.`, { status: 405, headers: { Allow: allow } });
      }
      const { route, params } = hit;
      if (route.access === 'hub') {
        const g = guard(req);
        if (!g.ok) {
          c.log('hub_only_rejected', { reason: g.reason, remote: req.socket?.remoteAddress ?? null, method: req.method, path: pathname.slice(0, 200) });
          throw new HttpError('hub_only', g.reason === 'type' ? `${HUB_ONLY_MESSAGE} (요청 내용의 형식은 JSON이어야 합니다.)` : HUB_ONLY_MESSAGE);
        }
      } else if (route.access === 'views' && CHANGING.has(route.method)) {
        const g = checkViewWrite(req);
        if (!g.ok) {
          c.log('view_write_rejected', { reason: g.reason, remote: req.socket?.remoteAddress ?? null, method: req.method, path: pathname.slice(0, 200) });
          throw g.reason === 'origin'
            ? new HttpError('bad_request', '다른 사이트에서 보낸 요청은 받지 않습니다.', { status: 403 })
            : new HttpError('bad_request', '요청 내용의 형식은 JSON이어야 합니다.', { status: 415 });
        }
      }
      const body = route.body ? await readJsonObject(req, maxBody) : {};
      await route.handler({ req, res, url, params, body });
    } catch (err) {
      respondError(c, req, res, err);
    }
  }

  return { handler, routes };
}

/**
 * Turn anything thrown while handling a request into the error body of spec 10.1.
 * @param {AppContext} c @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {unknown} err
 */
function respondError(c, req, res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (err instanceof HttpError) {
    sendHttpError(res, err);
    if (err.status === 413) res.once('finish', () => req.socket?.destroy());
    return;
  }
  if (err instanceof ConfigError) {
    sendJson(res, ERROR_CODES[err.code], errorBody(err.code, err.message, err.detail ?? null));
    return;
  }
  if (err instanceof ConfigFileError) {
    c.log('config_error', { kind: err.kind, message: err.message });
    sendJson(res, 500, errorBody('bad_request', err.message));
    return;
  }
  c.log('internal_error', { message: err instanceof Error ? err.message : String(err), path: String(req.url ?? '').split('?')[0].slice(0, 200) });
  sendJson(res, 500, errorBody('bad_request', '본체 안에서 문제가 생겨 처리하지 못했습니다. 본체의 로그를 확인해 주세요.'));
}
