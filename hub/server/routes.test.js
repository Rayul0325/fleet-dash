// Every route of spec 10.1: its success and each documented error, against a hub started in-process
// with fake devices (no ssh, port 0, temporary folder).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { ERROR_CODES, RANGES } from '../contract.js';
import { call, makeHub, waitFor } from './testkit.js';

const DAY = 86_400_000;
const VIEW = { name: '작업용', deviceIds: ['m01'], chips: ['cpu', 'ram'], mode: 'by-device', range: '1h', forms: { 'm01:cpu': 'line', 'm01:ram': 'meter' }, layout: { 'm01:cpu': { x: 0, y: 0, w: 6, h: 4 } } };
const SPEC31 = ['id', 'displayName', 'color', 'order', 'kind', 'local', 'status', 'statusReason', 'helper', 'series', 'lastSeenAt', 'spec', 'removedAt'];

/** a hub with one online fake mac and some samples already seen */
async function online(t, o = {}) {
  const env = await makeHub(t, o);
  await waitFor(() => env.manager.getStatus('m01')?.status === 'online' && env.hub.server.latest.get('m01')?.v['ram/main/usedPct'] !== undefined, { label: 'm01 online with a derived value' });
  return env;
}

function assertErrorBody(r, code) {
  assert.equal(r.status, ERROR_CODES[code], `${code}: status`);
  assert.match(r.headers['content-type'], /^application\/json; charset=utf-8$/);
  assert.deepEqual(Object.keys(r.json), ['error']);
  assert.deepEqual(Object.keys(r.json.error), ['code', 'message', 'detail']);
  assert.equal(r.json.error.code, code);
  assert.equal(typeof r.json.error.message, 'string');
  assert.ok(r.json.error.message.length > 0);
}

// ---------------------------------------------------------------- state

test('GET /api/state: devices with every field of spec 3.1, views, settings, open warnings, latest sample, time, hub hint', async (t) => {
  const env = await online(t, { fake: { m01: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3, hot: true } } } });
  await waitFor(() => env.engine.openWarnings().length > 0, { label: 'a warning' });
  env.config.createView({ name: 'v1', deviceIds: 'all', chips: ['cpu'], mode: 'compare', range: 'live', forms: {} });
  const before = Date.now();
  const r = await call(env, { path: '/api/state' });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^application\/json; charset=utf-8$/);
  const s = r.json;
  assert.deepEqual(Object.keys(s).sort(), ['devices', 'isHubLocal', 'latest', 'now', 'settings', 'urls', 'views', 'warnings']);
  assert.equal(s.devices.length, 1);
  const d = s.devices[0];
  for (const k of SPEC31) assert.ok(Object.hasOwn(d, k), `device field ${k}`);
  assert.equal(d.id, 'm01');
  assert.equal(d.status, 'online');
  assert.equal(d.statusReason, null);
  assert.equal(d.kind, 'mac');
  assert.equal(d.local, false);
  assert.ok(Array.isArray(d.series) && d.series.includes('cpu/total/usage'));
  assert.equal(typeof d.lastSeenAt, 'number');
  assert.equal(d.spec.chip, 'Fake Silicon');
  assert.equal(d.helper.state, 'failed', 'the helper build fails in this test: the state says so');
  assert.equal(d.removedAt, null);
  assert.equal(s.views.length, 1);
  assert.equal(s.settings.retentionDays, 30);
  assert.equal(s.settings.warningRules.length, 5);
  assert.deepEqual(Object.keys(s.settings).sort(), ['retentionDays', 'warningRules']);
  assert.ok(s.warnings.length >= 1, 'the open warnings are part of the first screen');
  assert.equal(s.warnings[0].deviceId, 'm01');
  assert.ok(['active', 'unknown'].includes(s.warnings[0].state));
  for (const k of ['id', 'deviceId', 'ruleId', 'series', 'state', 'startedAt', 'endedAt', 'peak']) assert.ok(Object.hasOwn(s.warnings[0], k), k);
  // the latest sample: values (also the computed ones), the failed list, the time
  const l = s.latest.m01;
  assert.equal(typeof l.ts, 'number');
  assert.equal(typeof l.v['cpu/total/usage'], 'number');
  assert.equal(typeof l.v['ram/main/usedPct'], 'number');
  assert.ok(Array.isArray(l.f));
  assert.ok(s.now >= before && s.now <= Date.now());
  assert.equal(s.isHubLocal, true, 'a plain request from the hub machine addressed to localhost');
});

test('GET /api/state: a removed device is not listed; a never-connected device has series null; the latest never shows names outside the series', async (t) => {
  const env = await online(t, { devices: ['m01', 'm03'], fake: { m03: { kind: 'mac', connectError: 'timeout' } } });
  const s1 = (await call(env, { path: '/api/state' })).json;
  assert.deepEqual(s1.devices.map((d) => d.id), ['m01', 'm03']);
  const m5 = s1.devices.find((d) => d.id === 'm03');
  assert.equal(m5.series, null);
  assert.equal(s1.latest.m03, undefined, 'no values for a device that never answered');
  // a cached value whose name is not in the device's stored series is "cannot measure": never sent
  env.hub.server.latest.set('m01', { ts: Date.now(), v: { 'cpu/total/usage': 3, 'gpu/9/usage': 77 }, f: ['gpu/9/usage', 'cpu/total/load1'], at: { 'cpu/total/usage': 5, 'gpu/9/usage': 6 } });
  const s2 = (await call(env, { path: '/api/state' })).json;
  assert.deepEqual(s2.latest.m01.v, { 'cpu/total/usage': 3 });
  assert.deepEqual(s2.latest.m01.f, ['cpu/total/load1']);
  assert.deepEqual(s2.latest.m01.at, { 'cpu/total/usage': 5 });
  await call(env, { method: 'DELETE', path: '/api/devices/m03' });
  const s3 = (await call(env, { path: '/api/state' })).json;
  assert.deepEqual(s3.devices.map((d) => d.id), ['m01']);
});

// ---------------------------------------------------------------- history / procs / warnings

test('GET /api/history: the series of a window with the step the store chose, and its errors', async (t) => {
  const env = await online(t);
  await waitFor(() => env.store.history({ deviceId: 'm01', series: ['cpu/total/usage'], from: Date.now() - 60_000, to: Date.now() }).series['cpu/total/usage'].length >= 3, { label: 'history points' });
  const to = Date.now();
  const q = (extra) => `/api/history?device=m01&series=${encodeURIComponent('cpu/total/usage,disk/Macintosh HD/used,gpu/5/usage')}${extra}`;
  const r = await call(env, { path: q(`&from=${to - 60_000}&to=${to}`) });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['series', 'step']);
  assert.equal(typeof r.json.step, 'number');
  const cpu = r.json.series['cpu/total/usage'];
  assert.ok(cpu.length >= 3);
  assert.equal(cpu[0].length, 4, '[ts, avg, min, max]');
  for (const [ts, avg, min, max] of cpu) { assert.equal(typeof ts, 'number'); assert.ok(min <= avg && avg <= max); }
  assert.deepEqual(r.json.series['gpu/5/usage'], [], 'a name without data is an empty list, not zeros');
  // a range name instead of from
  const byRange = await call(env, { path: q(`&range=live&to=${to}`) });
  assert.equal(byRange.status, 200);
  assert.ok(byRange.json.series['cpu/total/usage'].length >= 1);
  const pts = await call(env, { path: q(`&from=${to - 60_000}&to=${to}&points=300`) });
  assert.equal(pts.status, 200);

  const bad = async (path, code = 'bad_request') => assertErrorBody(await call(env, { path }), code);
  await bad('/api/history');
  await bad('/api/history?series=cpu/total/usage&range=live');
  await bad('/api/history?device=nobody&series=cpu/total/usage&range=live');
  await bad('/api/history?device=bad%20name!&series=cpu/total/usage&range=live');
  await bad('/api/history?device=m01&range=live');
  await bad('/api/history?device=m01&series=&range=live');
  await bad('/api/history?device=m01&series=cpu/total/nonsense&range=live');
  await bad('/api/history?device=m01&series=cpu/total/usage,bogus&range=live');
  await bad('/api/history?device=m01&series=cpu/total/usage');
  await bad('/api/history?device=m01&series=cpu/total/usage&range=forever');
  for (const t of ['abc', '-5', '1.5', '1e3', '0x10', '99999999999999999']) {
    await bad(`/api/history?device=m01&series=cpu/total/usage&from=${t}&to=10`);
    await bad(`/api/history?device=m01&series=cpu/total/usage&from=1&to=${t}`);
  }
  await bad(`/api/history?device=m01&series=cpu/total/usage&from=${to}&to=${to - 1}`);
  await bad(`/api/history?device=m01&series=cpu/total/usage&from=${to - 1000}&to=${to}&points=0`);
  await bad(`/api/history?device=m01&series=cpu/total/usage&from=${to - 1000}&to=${to}&points=lots`);
  assert.ok(Object.keys(RANGES).length === 5);
});

test('GET /api/history and /api/procs: a removed device is 404 not_found', async (t) => {
  const env = await online(t, { devices: ['m01', 'm03'], fake: { m03: { kind: 'mac' } } });
  await call(env, { method: 'DELETE', path: '/api/devices/m03' });
  assertErrorBody(await call(env, { path: '/api/history?device=m03&series=cpu/total/usage&range=live' }), 'not_found');
  assertErrorBody(await call(env, { path: '/api/procs?device=m03' }), 'not_found');
});

test('GET /api/procs: the nearest minute snapshot within two minutes, otherwise null', async (t) => {
  const env = await online(t);
  const t0 = Date.now();
  env.store.saveProcs('m01', t0 - 30 * DAY, { cpu: [{ name: '<script>alert(1)</script>', pid: 7, cpu: 90, ram: 1000, gpu: null }], ram: [], gpu: null });
  const hit = await call(env, { path: `/api/procs?device=m01&at=${t0 - 30 * DAY + 20_000}` });
  assert.equal(hit.status, 200);
  assert.deepEqual(Object.keys(hit.json).sort(), ['cpu', 'gpu', 'ram', 'ts']);
  assert.equal(hit.json.cpu[0].name, '<script>alert(1)</script>', 'device-reported text is passed through unchanged, as a JSON string');
  assert.match(hit.text, /"name":"<script>alert\(1\)<\/script>"/);
  assert.match(hit.headers['content-type'], /^application\/json; charset=utf-8$/);
  assert.equal(hit.headers['x-content-type-options'], 'nosniff');
  const far = await call(env, { path: `/api/procs?device=m01&at=${t0 - 30 * DAY + 10 * 60_000}` });
  assert.equal(far.status, 200);
  assert.equal(far.json, null);
  assert.equal(far.text, 'null');
  const now = await call(env, { path: '/api/procs?device=m01' });
  assert.equal(now.status, 200, 'at defaults to now');
  await waitFor(async () => (await call(env, { path: '/api/procs?device=m01' })).json !== null, { label: 'a stored snapshot near now' });
  assertErrorBody(await call(env, { path: '/api/procs' }), 'bad_request');
  assertErrorBody(await call(env, { path: '/api/procs?device=nobody' }), 'bad_request');
  assertErrorBody(await call(env, { path: '/api/procs?device=m01&at=soon' }), 'bad_request');
  assertErrorBody(await call(env, { path: '/api/procs?device=m01&at=-1' }), 'bad_request');
});

test('GET /api/warnings: open warnings first, then past ones; since is checked', async (t) => {
  const env = await online(t, { fake: { m01: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3, hot: true } } } });
  await waitFor(() => env.engine.openWarnings().length > 0, { label: 'warning' });
  const t0 = Date.now();
  // an older cleared one
  env.store.addWarning({ deviceId: 'm01', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'cleared', startedAt: t0 - 3 * DAY, endedAt: t0 - 3 * DAY + 60_000, peak: 91 });
  const all = await call(env, { path: '/api/warnings' });
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.json));
  const states = all.json.map((w) => w.state);
  assert.ok(states.includes('cleared') && (states.includes('active') || states.includes('unknown')));
  assert.equal(states.lastIndexOf('active') < states.indexOf('cleared') || !states.includes('active'), true, 'open ones come first');
  for (const k of ['id', 'deviceId', 'ruleId', 'series', 'state', 'startedAt', 'endedAt', 'peak']) assert.ok(Object.hasOwn(all.json[0], k), k);
  const recent = await call(env, { path: `/api/warnings?since=${t0 - DAY}` });
  assert.ok(recent.json.every((w) => w.state !== 'cleared' || w.startedAt >= t0 - DAY || w.endedAt >= t0 - DAY));
  assert.ok(recent.json.length < all.json.length);
  assertErrorBody(await call(env, { path: '/api/warnings?since=yesterday' }), 'bad_request');
  assertErrorBody(await call(env, { path: '/api/warnings?since=-1' }), 'bad_request');
});

// ---------------------------------------------------------------- views

test('/api/views: list, create, replace and delete, with their errors', async (t) => {
  const env = await makeHub(t);
  assert.deepEqual((await call(env, { path: '/api/views' })).json, []);
  const created = await call(env, { method: 'POST', path: '/api/views', body: VIEW });
  assert.equal(created.status, 201);
  assert.match(created.headers['content-type'], /application\/json; charset=utf-8/);
  const id = created.json.id;
  assert.equal(typeof id, 'string');
  assert.equal(created.json.name, '작업용');
  assert.equal(typeof created.json.updatedAt, 'number');
  assert.deepEqual((await call(env, { path: '/api/views' })).json.map((v) => v.id), [id]);

  assertErrorBody(await call(env, { method: 'POST', path: '/api/views', body: VIEW }), 'duplicate_name');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/views', body: { ...VIEW, name: '' } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/views', body: { ...VIEW, name: '다른', mode: 'sideways' } }), 'bad_request');

  const { layout: _layout, ...withoutLayout } = VIEW;
  const replaced = await call(env, { method: 'PUT', path: `/api/views/${id}`, body: { ...withoutLayout, name: '새 이름', range: '24h' } });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.json.id, id);
  assert.equal(replaced.json.name, '새 이름');
  assert.equal(replaced.json.range, '24h');
  assert.equal(replaced.json.layout, undefined, 'a missing layout is removed (whole replacement)');
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/views/nope', body: VIEW }), 'not_found');
  const second = await call(env, { method: 'POST', path: '/api/views', body: { ...VIEW, name: '둘째' } });
  assertErrorBody(await call(env, { method: 'PUT', path: `/api/views/${second.json.id}`, body: { ...VIEW, name: '새 이름' } }), 'duplicate_name');

  const del = await call(env, { method: 'DELETE', path: `/api/views/${id}` });
  assert.equal(del.status, 200);
  assert.equal(del.json.id, id);
  assertErrorBody(await call(env, { method: 'DELETE', path: `/api/views/${id}` }), 'not_found');
  assert.deepEqual((await call(env, { path: '/api/views' })).json.map((v) => v.name), ['둘째']);
});

test('request bodies: must be a JSON object, and are size-limited', async (t) => {
  const env = await makeHub(t, { start: { server: { heartbeatMs: 60_000, maxBodyBytes: 2048 } } });
  const post = (rawBody, headers = {}) => call(env, { method: 'POST', path: '/api/views', rawBody, headers: { 'content-type': 'application/json', ...headers } });
  assertErrorBody(await post('{not json'), 'bad_request');
  assertErrorBody(await post('[1,2]'), 'bad_request');
  assertErrorBody(await post('"text"'), 'bad_request');
  assertErrorBody(await post('null'), 'bad_request');
  assertErrorBody(await post(''), 'bad_request');
  assertErrorBody(await post('   '), 'bad_request');
  const tooBig = await post(JSON.stringify({ ...VIEW, name: 'x', filler: 'y'.repeat(5000) }));
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.error.code, 'bad_request');
  assert.match(tooBig.json.error.message, /너무 큽니다/);
  assert.equal(env.config.listViews().length, 0);
  const small = await post(JSON.stringify(VIEW));
  assert.equal(small.status, 201, 'the hub is still serving after a refusal');
  // a body whose size is not declared (chunked) is cut off at the limit as well
  const chunked = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: env.port, method: 'POST', path: '/api/views', headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write('{"pad":"');
    for (let i = 0; i < 3; i += 1) req.write('z'.repeat(1000));
    req.end('"}');
  });
  assert.equal(chunked, 413);
  // on a hub-only route too
  const dev = await call(env, { method: 'POST', path: '/api/devices', rawBody: JSON.stringify({ id: 'm03', pad: 'z'.repeat(5000) }), headers: { 'content-type': 'application/json' } });
  assert.equal(dev.status, 413);
});

// ---------------------------------------------------------------- devices

test('POST /api/devices: adds a device the manager then picks up; every refusal has its code', async (t) => {
  const env = await online(t, { hostNames: ['m01', 'm03', 'newbox', 'plain'], fake: { newbox: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } } });
  const r = await call(env, { method: 'POST', path: '/api/devices', body: { id: 'newbox' } });
  assert.equal(r.status, 201);
  assert.equal(r.json.id, 'newbox');
  assert.equal(r.json.displayName, 'newbox');
  assert.match(r.json.color, /^#[0-9a-f]{6}$/i);
  for (const k of SPEC31) assert.ok(Object.hasOwn(r.json, k), k);
  assert.equal(r.json.status, 'connecting');
  await waitFor(() => env.manager.getStatus('newbox')?.status === 'online', { label: 'newbox online' });
  const state = (await call(env, { path: '/api/state' })).json;
  assert.deepEqual(state.devices.map((d) => d.id), ['m01', 'newbox']);
  assert.equal(state.devices[1].status, 'online');
  // refusals
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: 'newbox' } }), 'duplicate');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: 'bad name' } }), 'invalid_name');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: '-x' } }), 'invalid_name');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: 'x'.repeat(65) } }), 'invalid_name');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: 'not-in-ssh-config' } }), 'unknown_host_name');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: '*' } }), 'invalid_name');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: {} }), 'bad_request');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: 5 } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices', body: { id: ['m03'] } }), 'bad_request');
  assert.equal(env.spawn.calls.filter((c) => c.host === 'not-in-ssh-config' || c.host === 'bad name').length, 0, 'no connection for a refused name');
});

test('POST /api/devices: adding a removed device again revives it (name, colour, history) and restores its warnings', async (t) => {
  const env = await online(t, { devices: ['m01', 'm03'], hostNames: ['m01', 'm03'], fake: { m03: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } } });
  await call(env, { method: 'PATCH', path: '/api/devices/m03', body: { displayName: '내 맥북', color: '#112233' } });
  const calls = [];
  const orig = env.engine.restoreDevice.bind(env.engine);
  env.engine.restoreDevice = (id) => { calls.push(id); return orig(id); };
  const removed = await call(env, { method: 'DELETE', path: '/api/devices/m03' });
  assert.equal(removed.status, 200);
  assert.equal(typeof removed.json.removedAt, 'number');
  assert.deepEqual(calls, [], 'removing does not restore');
  const again = await call(env, { method: 'POST', path: '/api/devices', body: { id: 'm03' } });
  assert.equal(again.status, 201);
  assert.equal(again.json.displayName, '내 맥북');
  assert.equal(again.json.color, '#112233');
  assert.equal(again.json.removedAt, null);
  assert.deepEqual(calls, ['m03']);
  // a brand-new device does not call restore
  const fresh = await online(t, { hostNames: ['m01', 'brandnew'], fake: { brandnew: { kind: 'mac' } } });
  const spy = [];
  fresh.engine.restoreDevice = (id) => spy.push(id);
  await call(fresh, { method: 'POST', path: '/api/devices', body: { id: 'brandnew' } });
  assert.deepEqual(spy, []);
});

test('PATCH /api/devices/:id: name, colour and order; its refusals', async (t) => {
  const env = await online(t, { devices: ['m01', 'm03'] });
  const r = await call(env, { method: 'PATCH', path: '/api/devices/m03', body: { displayName: '두번째', color: '#aabbcc', order: 7 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.displayName, '두번째');
  assert.equal(r.json.color, '#aabbcc');
  assert.equal(r.json.order, 7);
  assert.ok(Object.hasOwn(r.json, 'status'));
  assertErrorBody(await call(env, { method: 'PATCH', path: '/api/devices/m03', body: { color: 'red' } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PATCH', path: '/api/devices/m03', body: { displayName: '' } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PATCH', path: '/api/devices/m03', body: { displayName: 'x'.repeat(41) } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PATCH', path: '/api/devices/m03', body: { kind: 'windows' } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PATCH', path: '/api/devices/nobody', body: { displayName: 'x' } }), 'not_found');
  assertErrorBody(await call(env, { method: 'PATCH', path: '/api/devices/m03', body: [1] }), 'bad_request');
  assert.equal(env.config.getDevice('m03').displayName, '두번째');
});

test('DELETE /api/devices/:id: the device leaves the screen, its warnings close, the manager stops its session', async (t) => {
  const env = await online(t, { devices: ['m01', 'm03'], fake: { m03: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3, hot: true } } } });
  await waitFor(() => env.engine.openWarnings('m03').length > 0, { label: 'warning on m03' });
  assert.ok(env.manager.getStatus('m03'));
  const calls = [];
  const orig = env.engine.removeDevice.bind(env.engine);
  env.engine.removeDevice = (id, ts) => { calls.push([id, typeof ts]); return orig(id, ts); };
  const r = await call(env, { method: 'DELETE', path: '/api/devices/m03' });
  assert.equal(r.status, 200);
  assert.equal(r.json.id, 'm03');
  assert.deepEqual(calls, [['m03', 'number']]);
  assert.equal(env.engine.openWarnings('m03').length, 0, 'its open warnings are closed');
  assert.ok(env.store.warningsSince(0).some((w) => w.deviceId === 'm03' && w.state === 'cleared'), 'and stay in the list of past warnings');
  await waitFor(() => env.manager.getStatus('m03') === null, { label: 'm03 session stopped' });
  const state = (await call(env, { path: '/api/state' })).json;
  assert.deepEqual(state.devices.map((d) => d.id), ['m01']);
  assert.equal(state.warnings.filter((w) => w.deviceId === 'm03').length, 0);
  assertErrorBody(await call(env, { method: 'DELETE', path: '/api/devices/m03' }), 'not_found');
  assertErrorBody(await call(env, { method: 'DELETE', path: '/api/devices/nobody' }), 'not_found');
});

test('DELETE /api/devices/:id: the hub itself cannot be removed', async (t) => {
  const env = await makeHub(t, { self: 'm01', devices: ['m01'] });
  const r = await call(env, { method: 'DELETE', path: '/api/devices/m01' });
  assertErrorBody(r, 'cannot_remove_self');
  assert.equal(env.config.getDevice('m01').removedAt, null);
});

test('POST /api/devices/:id/helper: reinstall result, and its refusals', async (t) => {
  const env = await online(t, { devices: ['m01', 'w1'], hostNames: ['m01', 'w1'], fake: { w1: { kind: 'windows', collector: { kind: 'windows', intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } } });
  const r = await call(env, { method: 'POST', path: '/api/devices/m01/helper' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.reason, 'failed');
  assert.equal(r.json.helper.state, 'failed');
  assert.match(r.json.message, /[가-힣]/, 'a Korean sentence for the owner');
  await waitFor(() => env.manager.getStatus('w1')?.status === 'online', { label: 'w1 online' });
  const win = await call(env, { method: 'POST', path: '/api/devices/w1/helper' });
  assert.equal(win.status, 200);
  assert.equal(win.json.ok, false);
  assert.equal(win.json.reason, 'not_needed');
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices/nobody/helper' }), 'not_found');
  await call(env, { method: 'DELETE', path: '/api/devices/w1' });
  assertErrorBody(await call(env, { method: 'POST', path: '/api/devices/w1/helper' }), 'not_found');
});

test('GET /api/host-names: SSH names that are not listed; removed ones flagged', async (t) => {
  const env = await makeHub(t, { devices: ['m01', 'm03'], hostNames: ['m01', 'm03', 'm02', 'prod-server', 'bad name', '-dash'] });
  const r = await call(env, { path: '/api/host-names' });
  assert.equal(r.status, 200);
  // (m02 was removed before the hub started and had no history, so the hub already forgot it: not flagged)
  assert.deepEqual(r.json, [{ name: 'm02', removed: false }, { name: 'prod-server', removed: false }]);
  await call(env, { method: 'DELETE', path: '/api/devices/m03' });
  const r2 = await call(env, { path: '/api/host-names' });
  assert.deepEqual(r2.json, [{ name: 'm02', removed: false }, { name: 'm03', removed: true }, { name: 'prod-server', removed: false }]);
  assert.deepEqual(Object.keys(r2.json[0]), ['name', 'removed']);
});

// ---------------------------------------------------------------- settings

test('PUT /api/settings: warning rule edits', async (t) => {
  const env = await makeHub(t);
  const r = await call(env, { method: 'PUT', path: '/api/settings', body: { warningRules: [{ id: 'gpu-temp', threshold: 80, sustainSec: 10 }] } });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['retentionDays', 'warningRules']);
  const rule = r.json.warningRules.find((x) => x.id === 'gpu-temp');
  assert.equal(rule.threshold, 80);
  assert.equal(rule.sustainSec, 10);
  assert.equal(rule.target, 'gpu/*/temp');
  assert.equal((await call(env, { path: '/api/state' })).json.settings.warningRules.find((x) => x.id === 'gpu-temp').threshold, 80);
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/settings', body: { warningRules: [{ id: 'gpu-temp', target: 'gpu/*/power' }] } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/settings', body: { warningRules: [{ id: 'made-up', threshold: 1 }] } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/settings', body: { warningRules: [{ id: 'gpu-temp', threshold: 'hot' }] } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/settings', body: { theme: 'dark' } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/settings', body: { confirmErase: 'yes' } }), 'bad_request');
  assertErrorBody(await call(env, { method: 'PUT', path: '/api/settings', body: [] }), 'bad_request');
  assert.equal(env.config.getSettings().warningRules.find((x) => x.id === 'gpu-temp').threshold, 80);
});

test('PUT /api/settings: shortening the retention needs a confirmation when it would erase something', async (t) => {
  const env = await makeHub(t);
  const now = Date.now();
  env.store.ingest('oldbox', now - 20 * DAY, { 'cpu/total/usage': 5 });
  env.store.ingest('oldbox', now - 20 * DAY + 60_000, { 'cpu/total/usage': 6 });
  env.store.flush();
  const put = (body) => call(env, { method: 'PUT', path: '/api/settings', body });
  // without confirmation: 409 with what would be erased, and nothing changes
  const need = await put({ retentionDays: 10 });
  assertErrorBody(need, 'confirm_required');
  assert.equal(need.json.error.detail.olderThanDays, 10);
  assert.equal(need.json.error.detail.deviceCount, 1);
  assert.ok(need.json.error.detail.oldestTs <= now - 19 * DAY);
  assert.deepEqual(Object.keys(need.json.error.detail).sort(), ['deviceCount', 'olderThanDays', 'oldestTs']);
  assert.match(need.json.error.message, /10일/);
  assert.equal(env.config.getSettings().retentionDays, 30);
  assert.ok(env.store.hasHistory('oldbox'));
  const stillThere = env.store.previewRetention(10);
  assert.equal(stillThere.deviceCount, 1, 'nothing was erased');
  // confirmErase false is the same as none
  assertErrorBody(await put({ retentionDays: 10, confirmErase: false }), 'confirm_required');
  // with the confirmation: saved and erased
  const ok = await put({ retentionDays: 10, confirmErase: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.retentionDays, 10);
  assert.equal(env.config.getSettings().retentionDays, 10);
  assert.equal(env.store.previewRetention(10).deviceCount, 0);
  assert.equal(env.store.hasHistory('oldbox'), false, 'the old records are gone');
  // retention values outside 1..365 or not whole numbers are refused before anything happens
  for (const bad of [0, -3, 366, 1.5, '30', null, NaN]) assertErrorBody(await put({ retentionDays: bad, confirmErase: true }), 'bad_request');
  assert.equal(env.config.getSettings().retentionDays, 10);
});

test('PUT /api/settings: raising or keeping the retention needs no confirmation; EVERY shortening does, even where nothing would be erased; the store follows', async (t) => {
  const env = await makeHub(t);
  const now = Date.now();
  const put = (body) => call(env, { method: 'PUT', path: '/api/settings', body });
  // shortening with only recent data: nothing would be erased, and it is STILL refused without the confirmation
  const shorter = await put({ retentionDays: 20 });
  assertErrorBody(shorter, 'confirm_required');
  assert.equal(shorter.status, 409);
  assert.equal(shorter.json.error.detail.deviceCount, 0, 'the detail is the store preview, which may report zero devices');
  assert.equal(shorter.json.error.detail.olderThanDays, 20);
  assert.equal(shorter.json.error.detail.oldestTs, null);
  assert.equal(env.config.getSettings().retentionDays, 30, 'nothing changed');
  assertErrorBody(await put({ retentionDays: 29, confirmErase: false }), 'confirm_required');
  assert.equal((await put({ retentionDays: 30 })).status, 200, 'keeping the value needs no confirmation');
  const confirmed = await put({ retentionDays: 20, confirmErase: true });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.retentionDays, 20);
  // raising: the store keeps data older than the previous setting from now on
  const raised = await put({ retentionDays: 90 });
  assert.equal(raised.status, 200);
  env.store.ingest('oldbox', now - 45 * DAY, { 'cpu/total/usage': 9 });
  env.store.flush();
  env.store.maintain();
  assert.equal(env.store.hasHistory('oldbox'), true, 'the store applies 90 days, not 20 or 30');
  // the same value again, and a rule edit together with a shortening
  assert.equal((await put({ retentionDays: 90 })).status, 200);
  const both = await put({ retentionDays: 60, confirmErase: true, warningRules: [{ id: 'disk-full', threshold: 80 }] });
  assert.equal(both.status, 200);
  assert.equal(both.json.warningRules.find((x) => x.id === 'disk-full').threshold, 80);
  assert.equal(env.store.hasHistory('oldbox'), true, '45 days are inside 60 days: still there');
  const cut = await put({ retentionDays: 30 });
  assertErrorBody(cut, 'confirm_required');
  assert.equal(cut.json.error.detail.deviceCount, 1);
});

test('PUT /api/settings: if erasing fails after the setting was saved, setting and store stay on the SAME (new) value', async (t) => {
  const env = await makeHub(t);
  const now = Date.now();
  env.store.ingest('oldbox', now - 20 * DAY, { 'cpu/total/usage': 5 });
  env.store.flush();
  const put = (body) => call(env, { method: 'PUT', path: '/api/settings', body });
  // an injected failure of the real store's applyRetention: it adopts the new value and then fails, like the real store when erasing breaks
  const realApply = env.store.applyRetention.bind(env.store);
  let calls = 0;
  env.store.applyRetention = (days) => {
    calls += 1;
    realApply(days);
    throw new Error('disk I/O error');
  };
  const r = await put({ retentionDays: 10, confirmErase: true });
  assert.equal(calls, 1);
  assert.equal(r.status, 500);
  assert.deepEqual(Object.keys(r.json), ['error']);
  assert.equal(r.json.error.code, 'bad_request');
  assert.match(r.json.error.message, /보관 기간 설정은 10일로 바뀌었/);
  assert.match(r.json.error.message, /곧 이어서 마칩니다/);
  assert.doesNotMatch(r.json.error.message, /disk I\/O/, 'internal text is not shown to the owner');
  assert.equal(env.config.getSettings().retentionDays, 10, 'the new setting stays saved');
  // the store is on 10 days as well: a record 15 days old is expired by its own maintenance
  env.store.ingest('midbox', now - 15 * DAY, { 'cpu/total/usage': 7 });
  env.store.flush();
  env.store.maintain();
  assert.equal(env.store.hasHistory('midbox'), false, 'the store keeps the new retention (10), not the old one (30)');
  assert.equal(env.store.hasHistory('oldbox'), false);
  const log = await env.logLines();
  const entry = log.find((l) => l.event === 'retention_apply_failed');
  assert.equal(entry.days, 10);
  assert.equal(entry.from, 30);
  assert.equal(log.some((l) => l.event === 'settings_changed'), false);
});

test('PUT /api/settings: a store that is already closed (hub stopping) leaves the new setting saved for the next start', async (t) => {
  const env = await makeHub(t);
  const put = (body) => call(env, { method: 'PUT', path: '/api/settings', body });
  env.store.close();
  const r = await put({ retentionDays: 12, confirmErase: true });
  assert.equal(r.status, 500);
  assert.match(r.json.error.message, /12일로 바뀌었/);
  assert.equal(env.config.getSettings().retentionDays, 12, 'the next start opens the store with this value');
});

// ---------------------------------------------------------------- unknown routes and methods, text safety

test('unknown API routes are not_found; a wrong method says which methods are allowed; every API answer is UTF-8 JSON', async (t) => {
  const env = await makeHub(t);
  for (const path of ['/api', '/api/', '/api/nothing', '/api/devices/m01/other', '/api/state/extra', '/api/views/a/b']) {
    const r = await call(env, { path });
    assertErrorBody(r, 'not_found');
    assert.equal(r.status, 404, path);
  }
  const post = await call(env, { method: 'POST', path: '/api/state' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET');
  assert.equal(post.json.error.code, 'bad_request');
  assert.match(post.json.error.message, /GET/);
  const del = await call(env, { method: 'DELETE', path: '/api/devices' });
  assert.equal(del.status, 405);
  assert.equal(del.headers.allow, 'POST');
  const put = await call(env, { method: 'PUT', path: '/api/devices/m01' });
  assert.equal(put.status, 405);
  assert.equal(put.headers.allow, 'PATCH, DELETE');
  assert.equal((await call(env, { method: 'OPTIONS', path: '/api/state' })).status, 405, 'no CORS preflight is ever answered');
  assert.equal((await call(env, { method: 'HEAD', path: '/api/state' })).status, 405);
  const enc = await call(env, { path: '/api/devices/%E0%A4%A' });
  assert.ok([404, 400].includes(enc.status));
  assert.equal(enc.headers['content-type'], 'application/json; charset=utf-8');
});

test('text from devices (spec card, process names) is passed through as JSON strings, never built into markup', async (t) => {
  const env = await online(t);
  const evil = '<img src=x onerror=alert(1)>"\'&</script>';
  env.config.updateRuntime('m01', { spec: { model: evil, chip: null, cores: null, ramTotal: null, gpus: [{ name: evil, memory: null }], osName: null, osVersion: null, hostname: evil } });
  const r = await call(env, { path: '/api/state' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  const d = r.json.devices[0];
  assert.equal(d.spec.model, evil);
  assert.equal(d.spec.gpus[0].name, evil);
  assert.equal(d.spec.hostname, evil);
  assert.ok(!r.text.includes('&lt;'), 'nothing was HTML-escaped');
  assert.ok(r.text.includes('<img src=x onerror=alert(1)>'), 'the raw characters sit inside JSON strings');
});
