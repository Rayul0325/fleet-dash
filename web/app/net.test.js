import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi, ApiError } from './api.js';
import { connectStream, backoffDelay, STREAM_EVENTS, statusLabel } from './stream.js';
import { SSE_EVENTS } from '../../hub/contract.js';

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

test('api.history builds the query and returns the body', async () => {
  const calls = [];
  const api = createApi({ fetch: async (url, init) => { calls.push([url, init]); return res(200, { step: 2000, series: { a: [] } }); } });
  const out = await api.history({ device: 'm01', names: ['cpu/total/usage', 'ram/main/usedPct'], range: 'live' });
  assert.deepEqual(out, { step: 2000, series: { a: [] } });
  const u = new URL(calls[0][0], 'http://x');
  assert.equal(u.pathname, '/api/history');
  assert.equal(u.searchParams.get('device'), 'm01');
  assert.equal(u.searchParams.get('series'), 'cpu/total/usage,ram/main/usedPct');
  assert.equal(u.searchParams.get('range'), 'live');
  assert.equal(u.searchParams.has('from'), false);
  assert.equal(calls[0][1].method, 'GET');
});

test('api: an error body becomes an ApiError with the hub code and Korean message', async () => {
  const api = createApi({ fetch: async () => res(403, { error: { code: 'hub_only', message: '본체에서만 바꿀 수 있습니다', detail: null } }) });
  await assert.rejects(() => api.request('PUT', '/api/settings', { retentionDays: 7 }), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.code, 'hub_only');
    assert.equal(e.status, 403);
    assert.equal(e.message, '본체에서만 바꿀 수 있습니다');
    return true;
  });
});

test('api: a network failure and a non-JSON error are reported as ApiError too', async () => {
  const down = createApi({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  await assert.rejects(() => down.state(), (e) => e.code === 'network' && e.status === 0);
  const odd = createApi({ fetch: async () => ({ ok: false, status: 502, text: async () => '<html>' }) });
  await assert.rejects(() => odd.state(), (e) => e instanceof ApiError && e.status === 502);
});

test('api: a write sends JSON with the right content type', async () => {
  let init;
  const api = createApi({ fetch: async (u, i) => { init = i; return res(201, { id: 'v1' }); } });
  const v = await api.request('POST', '/api/views', { name: 'x' });
  assert.equal(v.id, 'v1');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.body, '{"name":"x"}');
});

test('the stream event names are exactly the six of the contract', () => {
  assert.deepEqual([...STREAM_EVENTS], [...SSE_EVENTS]);
});

test('backoff grows, is capped at 30 s and has jitter', () => {
  assert.equal(backoffDelay(0, 0.5), 1000);
  assert.equal(backoffDelay(1, 0.5), 2000);
  assert.equal(backoffDelay(3, 0.5), 8000);
  assert.equal(backoffDelay(10, 0.5), 30000);
  assert.ok(backoffDelay(2, 0) < backoffDelay(2, 1));
});

class FakeES {
  static all = [];
  constructor(url) { this.url = url; this.listeners = {}; this.closed = false; FakeES.all.push(this); }
  addEventListener(n, f) { this.listeners[n] = f; }
  close() { this.closed = true; }
  emit(n, data) { this.listeners[n]?.({ data }); }
}

test('connectStream: delivers parsed events, ignores broken JSON, reports the connection', () => {
  FakeES.all = [];
  const events = [];
  const states = [];
  const c = connectStream({ onEvent: (n, d) => events.push([n, d]), onConnection: (s) => states.push(s), EventSourceImpl: FakeES, setTimer: () => 1, clearTimer() {} });
  const es = FakeES.all[0];
  es.onopen();
  es.emit('sample', '{"deviceId":"a","ts":1,"v":{},"f":[]}');
  es.emit('sample', '{broken');
  es.emit('views', '{}');
  assert.deepEqual(events.map((e) => e[0]), ['sample', 'views']);
  assert.deepEqual(states, ['connecting', 'connected']);
  c.close();
  assert.equal(es.closed, true);
});

test('connectStream: on error it reconnects with backoff and asks for a state re-read once connected again', () => {
  FakeES.all = [];
  const timers = [];
  const states = [];
  let reread = 0;
  connectStream({
    onEvent() {}, onConnection: (s) => states.push(s), onReconnect: () => reread++,
    EventSourceImpl: FakeES, setTimer: (fn, ms) => { timers.push([fn, ms]); return timers.length; }, clearTimer() {}, random: () => 0.5,
  });
  FakeES.all[0].onopen();
  assert.equal(reread, 0, 'the first connect is not a reconnect');
  FakeES.all[0].onerror();
  assert.equal(states.at(-1), 'disconnected');
  assert.equal(timers[0][1], 1000);
  timers.shift()[0]();
  assert.equal(FakeES.all.length, 2);
  FakeES.all[1].onerror();
  assert.equal(timers[0][1], 2000, 'the second failure waits longer');
  timers.shift()[0]();
  FakeES.all[2].onopen();
  assert.equal(reread, 1);
  assert.equal(states.at(-1), 'connected');
  FakeES.all[2].onerror();
  assert.equal(timers[0][1], 1000, 'a successful open resets the backoff');
});

test('connectStream: close() stops reconnecting', () => {
  FakeES.all = [];
  const timers = [];
  const c = connectStream({ onEvent() {}, onConnection() {}, EventSourceImpl: FakeES, setTimer: (fn) => { timers.push(fn); return 1; }, clearTimer() {} });
  FakeES.all[0].onerror();
  c.close();
  timers.forEach((f) => f());
  assert.equal(FakeES.all.length, 1);
});

test('statusLabel maps the five states', () => {
  assert.equal(statusLabel('unreachable'), '응답 없음');
  assert.equal(statusLabel('online'), '연결됨');
  assert.equal(statusLabel('weird'), 'weird');
});
