// The HTTP client for the hub (hub/server/README.md). No DOM; `fetch` is injectable for tests.
//
// Read routes have their own methods. Routes that change things (devices, settings, helper, saved
// views) go through `request`, which turns the hub's error body into an `ApiError`: later modules
// (settings, saved views) use it as `api.request('PUT', '/api/settings', body)`.

export class ApiError extends Error {
  /**
   * @param {number} status @param {string} code @param {string} message Korean text from the hub @param {any} detail
   */
  constructor(status, code, message, detail = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/**
 * @param {{fetch?: typeof fetch, base?: string}} [options]
 */
export function createApi(options = {}) {
  const doFetch = options.fetch ?? ((...a) => globalThis.fetch(...a));
  const base = options.base ?? '';

  /**
   * @param {string} method @param {string} path @param {any} [body]
   * @returns {Promise<any>} the parsed JSON body
   */
  async function request(method, path, body) {
    /** @type {RequestInit} */
    const init = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      /** @type {Record<string,string>} */ (init.headers)['Content-Type'] = 'application/json';
    }
    let res;
    try {
      res = await doFetch(base + path, init);
    } catch (err) {
      throw new ApiError(0, 'network', '본체와 연결할 수 없습니다', String(err));
    }
    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const e = data?.error;
      throw new ApiError(res.status, e?.code ?? 'bad_request', e?.message ?? '요청을 처리하지 못했습니다', e?.detail ?? null);
    }
    return data;
  }

  /** @param {Record<string, string|number|undefined>} params */
  const query = (params) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
    return p.toString();
  };

  return {
    request,
    /** GET /api/state */
    state: () => request('GET', '/api/state'),
    /**
     * GET /api/history -> `{step, series:{name:[[ts,avg,min,max],...]}}`
     * @param {{device:string, names:string[], range?:string, from?:number, to?:number, points?:number}} q
     */
    history: (q) => request('GET', `/api/history?${query({
      device: q.device, series: q.names.join(','), range: q.range, from: q.from, to: q.to, points: q.points,
    })}`),
    /** GET /api/procs -> `{ts,cpu,ram,gpu}` or null @param {{device:string, at?:number}} q */
    procs: (q) => request('GET', `/api/procs?${query({ device: q.device, at: q.at })}`),
    /** GET /api/warnings @param {number} [since] */
    warnings: (since) => request('GET', `/api/warnings?${query({ since })}`),
    /** GET /api/views */
    views: () => request('GET', '/api/views'),
  };
}
