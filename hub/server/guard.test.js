// The hub-only guard (spec 9). Each of the four conditions has ONE test of its own that covers the
// function and the real routes; removing exactly that condition from guard.js must fail exactly that
// test (see the mutation checks in the task report).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HUB_HOSTS, checkHubOnly, checkViewWrite, hasBody, hostOfHostHeader, hostOfOrigin, isJsonContentType, isLoopbackAddress,
} from './guard.js';
import { assertRouteTable } from './app.js';
import { call, fakeCall, makeHub, waitFor } from './testkit.js';

/** a request that passes all four conditions; tests change one thing */
const good = (over = {}) => ({
  method: 'POST',
  socket: { remoteAddress: '127.0.0.1' },
  headers: { host: 'localhost:4780', 'content-type': 'application/json', 'content-length': '12', ...(over.headers ?? {}) },
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'headers')),
});

const TAILSCALE_PEER = '100.101.102.103';
const VIEW = { name: '내 보기', deviceIds: 'all', chips: ['cpu'], mode: 'by-device', range: 'live', forms: { 'm01:cpu': 'line' } };

test('the helpers read addresses, hosts, origins and content types correctly', () => {
  for (const a of ['127.0.0.1', '127.0.0.2', '127.255.255.254', '::1', '::ffff:127.0.0.1', '::FFFF:127.9.9.9']) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of ['100.101.102.103', '192.168.0.2', '10.0.0.1', '::ffff:100.64.0.1', '::2', 'fe80::1', '127.0.0.1.evil', '128.0.0.1', '', undefined, null, 127]) assert.equal(isLoopbackAddress(a), false, String(a));
  assert.equal(hostOfHostHeader('localhost'), 'localhost');
  assert.equal(hostOfHostHeader('LocalHost:4780'), 'localhost');
  assert.equal(hostOfHostHeader('[::1]:8080'), '[::1]');
  assert.equal(hostOfHostHeader('127.0.0.1:1'), '127.0.0.1');
  for (const h of ['', 'a b', 'localhost:', 'localhost:99999999', 'localhost/x', 'user@localhost', undefined]) assert.equal(hostOfHostHeader(h), null, String(h));
  assert.equal(hostOfOrigin('http://localhost:5173'), 'localhost');
  assert.equal(hostOfOrigin('https://[::1]:4780'), '[::1]');
  for (const o of ['null', 'garbage', 'ftp://localhost', '', undefined]) assert.equal(hostOfOrigin(o), null, String(o));
  assert.equal(isJsonContentType('application/json'), true);
  assert.equal(isJsonContentType('Application/JSON; charset=utf-8'), true);
  for (const c of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', '', undefined]) assert.equal(isJsonContentType(c), false, String(c));
  assert.equal(hasBody({ headers: { 'content-length': '0' } }), false);
  assert.equal(hasBody({ headers: {} }), false);
  assert.equal(hasBody({ headers: { 'content-length': '5' } }), true);
  assert.equal(hasBody({ headers: { 'transfer-encoding': 'chunked' } }), true);
  assert.deepEqual([...HUB_HOSTS], ['localhost', '127.0.0.1', '[::1]']);
});

test('a request that meets all four conditions passes (every loopback form, every allowed host form)', () => {
  assert.deepEqual(checkHubOnly(good()), { ok: true });
  for (const remote of ['127.0.0.1', '127.4.5.6', '::1', '::ffff:127.0.0.1']) assert.equal(checkHubOnly(good({ socket: { remoteAddress: remote } })).ok, true, remote);
  for (const host of ['localhost', 'localhost:4780', '127.0.0.1:9999', '[::1]:4780', 'LOCALHOST']) assert.equal(checkHubOnly(good({ headers: { host } })).ok, true, host);
  for (const origin of ['http://localhost:4780', 'http://127.0.0.1:5173', 'http://[::1]:4780']) assert.equal(checkHubOnly(good({ headers: { origin } })).ok, true, origin);
  // a request without a body is judged by the first three conditions only
  assert.equal(checkHubOnly({ method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' } }).ok, true);
  assert.equal(checkHubOnly({ method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:4780' } }).ok, true);
});

test('condition 1 (remote address): a connection that does not come from the hub machine is 403 hub_only', async (t) => {
  const env = await makeHub(t);
  // the function
  for (const remote of [TAILSCALE_PEER, '::ffff:100.101.102.103', '192.168.1.20', '10.1.2.3', '::2', undefined]) {
    assert.deepEqual(checkHubOnly(good({ socket: { remoteAddress: remote } })), { ok: false, reason: 'remote' }, String(remote));
  }
  // forwarding headers are never believed
  const spoof = good({ socket: { remoteAddress: TAILSCALE_PEER }, headers: { 'x-forwarded-for': '127.0.0.1', forwarded: 'for=127.0.0.1', 'x-real-ip': '127.0.0.1' } });
  assert.equal(checkHubOnly(spoof).ok, false);
  // the routes: everything else about the request is perfect
  const h = env.hub.server.handler;
  const headers = { host: 'localhost:4780', 'content-type': 'application/json' };
  const r = await fakeCall(h, { remote: TAILSCALE_PEER, method: 'POST', url: '/api/devices', headers, body: '{"id":"m03"}' });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'hub_only');
  assert.match(r.json.error.message, /맥 스튜디오/);
  assert.equal(r.json.error.detail, null);
  assert.equal(env.config.getDevice('m03'), null, 'nothing was changed');
  const names = await fakeCall(h, { remote: TAILSCALE_PEER, url: '/api/host-names', headers });
  assert.equal(names.status, 403);
  // the state tells the screen: this is not the hub machine
  const state = await fakeCall(h, { remote: TAILSCALE_PEER, url: '/api/state', headers });
  assert.equal(state.status, 200);
  assert.equal(state.json.isHubLocal, false);
  const own = await fakeCall(h, { remote: '127.0.0.1', url: '/api/state', headers });
  assert.equal(own.json.isHubLocal, true);
});

test('condition 2 (Host header): a Host that is not localhost, 127.0.0.1 or [::1] is 403 hub_only', async (t) => {
  const env = await makeHub(t);
  const bad = ['evil.example', '100.101.102.103:4780', 'localhost.evil.example', '127.0.0.1.evil.example', 'localhost@evil.example', '[::2]:4780', '', undefined];
  for (const host of bad) {
    assert.deepEqual(checkHubOnly(good({ headers: { host } })), { ok: false, reason: 'host' }, String(host));
  }
  assert.deepEqual(checkHubOnly({ method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: {} }), { ok: false, reason: 'host' });
  // real requests from the hub machine itself, but addressed to another name (DNS rebinding / a tailscale name)
  for (const host of ['evil.example', `100.101.102.103:${env.port}`, 'localhost.evil.example']) {
    const r = await call(env, { method: 'POST', path: '/api/devices', headers: { host }, body: { id: 'm03' } });
    assert.equal(r.status, 403, host);
    assert.equal(r.json.error.code, 'hub_only');
    const s = await call(env, { path: '/api/state', headers: { host } });
    assert.equal(s.json.isHubLocal, false, host);
  }
  assert.equal(env.config.getDevice('m03'), null);
  // any port is fine (an SSH tunnel may use another one)
  const ok = await call(env, { path: '/api/state', headers: { host: 'localhost:54321' } });
  assert.equal(ok.json.isHubLocal, true);
});

test('condition 3 (Origin header): an Origin that is not localhost, 127.0.0.1 or [::1] is 403 hub_only', async (t) => {
  const env = await makeHub(t);
  for (const origin of ['https://evil.example', 'null', 'http://localhost.evil.example', 'http://100.101.102.103:4780', 'garbage', 'http://[::2]:4780']) {
    assert.deepEqual(checkHubOnly(good({ headers: { origin } })), { ok: false, reason: 'origin' }, origin);
  }
  // a web page on another site making the owner's browser call the hub: loopback peer, right Host, wrong Origin
  const r = await call(env, { method: 'POST', path: '/api/devices', headers: { host: `localhost:${env.port}`, origin: 'https://evil.example' }, body: { id: 'm03' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, 'hub_only');
  assert.equal(env.config.getDevice('m03'), null);
  const s = await call(env, { path: '/api/state', headers: { host: `localhost:${env.port}`, origin: 'https://evil.example' } });
  assert.equal(s.json.isHubLocal, false);
  // an Origin on localhost (another port: the dev server of a screen, an SSH tunnel) is fine
  const ok = await call(env, { path: '/api/state', headers: { host: `localhost:${env.port}`, origin: 'http://localhost:5173' } });
  assert.equal(ok.json.isHubLocal, true);
});

test('condition 4 (body format): a POST, PUT or PATCH with a body that is not JSON is 403 hub_only', async (t) => {
  const env = await makeHub(t);
  for (const method of ['POST', 'PUT', 'PATCH']) {
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', undefined]) {
      const headers = ct === undefined ? {} : { 'content-type': ct };
      assert.deepEqual(checkHubOnly({ method, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', 'content-length': '5', ...headers } }), { ok: false, reason: 'type' }, `${method} ${ct}`);
    }
    assert.equal(checkHubOnly(good({ method })).ok, true, method);
  }
  // reads and deletes carry no form post: not judged by the body format
  assert.equal(checkHubOnly({ method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', 'content-type': 'text/plain' } }).ok, true);
  assert.equal(checkHubOnly({ method: 'DELETE', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', 'content-type': 'text/plain', 'content-length': '3' } }).ok, true);
  // the routes
  const base = { headers: { host: `localhost:${env.port}`, 'content-type': 'text/plain' } };
  const add = await call(env, { ...base, method: 'POST', path: '/api/devices', rawBody: '{"id":"m03"}' });
  assert.equal(add.status, 403);
  assert.equal(add.json.error.code, 'hub_only');
  assert.equal(env.config.getDevice('m03'), null);
  const put = await call(env, { ...base, method: 'PUT', path: '/api/settings', rawBody: '{"retentionDays":10}' });
  assert.equal(put.status, 403);
  assert.equal(put.json.error.code, 'hub_only');
  assert.equal(env.config.getSettings().retentionDays, 30);
  const patch = await call(env, { ...base, method: 'PATCH', path: '/api/devices/m01', rawBody: '{"displayName":"x"}' });
  assert.equal(patch.status, 403);
  assert.equal(env.config.getDevice('m01').displayName, 'm01');
  // a form post without any content type at all
  const bare = await call(env, { method: 'POST', path: '/api/devices', headers: { host: `localhost:${env.port}` }, rawBody: 'id=m03' });
  assert.equal(bare.status, 403);
  // JSON with a charset is fine, and so is a POST without a body (helper reinstall)
  const json = await call(env, { method: 'PATCH', path: '/api/devices/m01', headers: { 'content-type': 'application/json; charset=utf-8' }, rawBody: '{"displayName":"M1"}' });
  assert.equal(json.status, 200);
  const helper = await call(env, { method: 'POST', path: '/api/devices/m01/helper' });
  assert.equal(helper.status, 200);
});

test('every changing route is behind the hub-only guard (table-driven)', async (t) => {
  const calls = [];
  const env = await makeHub(t, { start: { server: { heartbeatMs: 60_000, guard: (req) => { calls.push(`${req.method} ${req.url}`); return { ok: false, reason: 'remote' }; } } } });
  const routes = env.hub.server.routes;
  const key = (r) => `${r.method} ${r.path}`;
  // the table is exactly the spec 10.1 list: a route added later changes this list and fails here until it is classified
  assert.deepEqual(routes.map(key).sort(), [
    'DELETE /api/devices/:id', 'DELETE /api/views/:id', 'GET /api/history', 'GET /api/host-names', 'GET /api/procs', 'GET /api/state',
    'GET /api/stream', 'GET /api/views', 'GET /api/warnings', 'PATCH /api/devices/:id', 'POST /api/devices', 'POST /api/devices/:id/helper',
    'POST /api/views', 'PUT /api/settings', 'PUT /api/views/:id',
  ].sort());
  const CHANGING = ['POST', 'PUT', 'PATCH', 'DELETE'];
  for (const r of routes) {
    const isView = r.path.startsWith('/api/views');
    if (CHANGING.includes(r.method) && !isView) assert.equal(r.access, 'hub', `${key(r)} changes something and must be hub-only`);
    if (CHANGING.includes(r.method) && isView) assert.equal(r.access, 'views', key(r));
  }
  assert.equal(routes.find((r) => key(r) === 'GET /api/host-names').access, 'hub');
  // behaviour: a guard that refuses stops every hub route before its handler runs
  const snapshot = () => JSON.stringify([env.config.listDevices({ includeRemoved: true }).map((d) => [d.id, d.displayName, d.color, d.order, d.removedAt]), env.config.getSettings()]);
  const before = snapshot();
  const hubRoutes = routes.filter((r) => r.access === 'hub');
  assert.equal(hubRoutes.length, 6);
  for (const r of hubRoutes) {
    calls.length = 0;
    const path = r.path.replace(':id', 'm01');
    const res = await call(env, { method: r.method, path, ...(r.body ? { body: r.path === '/api/devices' ? { id: 'm03' } : r.path === '/api/settings' ? { retentionDays: 5 } : { displayName: 'x' } } : {}) });
    assert.equal(res.status, 403, key(r));
    assert.equal(res.json.error.code, 'hub_only', key(r));
    assert.equal(calls.length, 1, `${key(r)}: the guard function ran exactly once`);
  }
  assert.equal(snapshot(), before, 'no handler ran');
  // the other routes do not use it (the screen's hint /api/state asks it once, for isHubLocal)
  calls.length = 0;
  const views = await call(env, { path: '/api/views' });
  assert.equal(views.status, 200);
  assert.equal(calls.length, 0);
});

test('a route table with an unguarded changing route is refused', () => {
  const ok = { method: 'GET', path: '/api/x', access: 'public', handler() {} };
  assert.doesNotThrow(() => assertRouteTable([ok]));
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.throws(() => assertRouteTable([{ method, path: '/api/x', access: 'public', handler() {} }]), /hub-only guard/, method);
    assert.throws(() => assertRouteTable([{ method, path: '/api/x', access: 'views', handler() {} }]), /hub-only guard/, method);
    assert.doesNotThrow(() => assertRouteTable([{ method, path: '/api/x', access: 'hub', handler() {} }]), method);
    assert.throws(() => assertRouteTable([{ method, path: '/api/views/:id', access: 'hub', handler() {} }]), /saved-view/, method);
  }
  assert.throws(() => assertRouteTable([ok, ok]), /duplicate/);
});

test('saved views can be written from another machine, devices and settings cannot', async (t) => {
  const env = await makeHub(t);
  const h = env.hub.server.handler;
  const headers = { host: `${TAILSCALE_PEER}:4780`, 'content-type': 'application/json' };
  const created = await fakeCall(h, { remote: TAILSCALE_PEER, method: 'POST', url: '/api/views', headers, body: JSON.stringify(VIEW) });
  assert.equal(created.status, 201);
  const id = created.json.id;
  const updated = await fakeCall(h, { remote: TAILSCALE_PEER, method: 'PUT', url: `/api/views/${id}`, headers, body: JSON.stringify({ ...VIEW, name: '바꾼 이름' }) });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.name, '바꾼 이름');
  const list = await fakeCall(h, { remote: TAILSCALE_PEER, url: '/api/views', headers });
  assert.equal(list.json.length, 1);
  const removed = await fakeCall(h, { remote: TAILSCALE_PEER, method: 'DELETE', url: `/api/views/${id}`, headers });
  assert.equal(removed.status, 200);
  // the same machine cannot add a device or change a setting
  for (const [method, url, body] of [['POST', '/api/devices', { id: 'm03' }], ['PUT', '/api/settings', { retentionDays: 5 }], ['PATCH', '/api/devices/m01', { displayName: 'x' }], ['DELETE', '/api/devices/m01', undefined], ['POST', '/api/devices/m01/helper', undefined]]) {
    const r = await fakeCall(h, { remote: TAILSCALE_PEER, method, url, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(r.status, 403, `${method} ${url}`);
    assert.equal(r.json.error.code, 'hub_only');
  }
});

test('saved views: a write from another web site is refused, and the body must be JSON', async (t) => {
  const env = await makeHub(t);
  const host = `localhost:${env.port}`;
  // function
  assert.deepEqual(checkViewWrite(good({ headers: { host, origin: 'https://evil.example' } })), { ok: false, reason: 'origin' });
  assert.deepEqual(checkViewWrite(good({ headers: { host, origin: 'null' } })), { ok: false, reason: 'origin' });
  assert.deepEqual(checkViewWrite(good({ headers: { host: `${TAILSCALE_PEER}:4780`, origin: 'http://localhost:4780' } })), { ok: false, reason: 'origin' });
  assert.equal(checkViewWrite(good({ headers: { host: `${TAILSCALE_PEER}:4780`, origin: `http://${TAILSCALE_PEER}:4780` } })).ok, true);
  assert.equal(checkViewWrite(good()).ok, true, 'no Origin header (a command line tool)');
  assert.deepEqual(checkViewWrite(good({ headers: { host, 'content-type': 'text/plain' } })), { ok: false, reason: 'type' });
  // routes
  const cross = await call(env, { method: 'POST', path: '/api/views', headers: { host, origin: 'https://evil.example' }, body: VIEW });
  assert.equal(cross.status, 403);
  assert.equal(cross.json.error.code, 'bad_request');
  assert.equal(env.config.listViews().length, 0, 'nothing was written');
  const mismatch = await call(env, { method: 'POST', path: '/api/views', headers: { host, origin: 'http://localhost:1' }, body: VIEW });
  assert.equal(mismatch.status, 403);
  const same = await call(env, { method: 'POST', path: '/api/views', headers: { host, origin: `http://${host}` }, body: VIEW });
  assert.equal(same.status, 201);
  const id = same.json.id;
  const crossPut = await call(env, { method: 'PUT', path: `/api/views/${id}`, headers: { host, origin: 'https://evil.example' }, body: { ...VIEW, name: 'x' } });
  assert.equal(crossPut.status, 403);
  const crossDelete = await call(env, { method: 'DELETE', path: `/api/views/${id}`, headers: { host, origin: 'https://evil.example' } });
  assert.equal(crossDelete.status, 403);
  assert.equal(env.config.listViews().length, 1);
  // reading is open to any origin
  const read = await call(env, { path: '/api/views', headers: { host, origin: 'https://evil.example' } });
  assert.equal(read.status, 200);
  // a form post is not accepted
  const form = await call(env, { method: 'POST', path: '/api/views', headers: { 'content-type': 'application/x-www-form-urlencoded' }, rawBody: 'name=x' });
  assert.equal(form.status, 415);
  assert.equal(form.json.error.code, 'bad_request');
  await waitFor(() => true);
});
