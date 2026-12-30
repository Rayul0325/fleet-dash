// GET /api/stream: the six events, heartbeat, slow and dead clients.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SSE_EVENTS } from '../contract.js';
import { StreamHub } from './stream.js';
import { call, makeHub, openStream, sleep, waitFor } from './testkit.js';

const FAST = { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 };
const SERIES1 = ['cpu/total/usage', 'ram/main/used', 'ram/main/total', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total', 'ssd/disk0/health'];
const SERIES2 = [...SERIES1, 'fan/0/rpm'];

test('all six events reach a real HTTP client: sample, status, procs, warning, devices, views', async (t) => {
  // the first run announces one series list and a healthy disk; after its session is cut, the device
  // comes back with another series list and a failing disk
  const collector = (attempt) => (attempt === 1
    ? { ...FAST, series: SERIES1, values: { 'ssd/disk0/health': 0 } }
    : { ...FAST, series: SERIES2, values: { 'ssd/disk0/health': 2 } });
  const env = await makeHub(t, { fake: { m01: { kind: 'mac', collector } } });
  await waitFor(() => env.manager.getStatus('m01')?.status === 'online' && env.hub.server.latest.get('m01'), { label: 'first sample' });
  await sleep(100); // the announcement of the first hello has gone out
  const client = openStream(env);
  await client.ready;
  assert.equal(client.status, 200);

  const sample = await client.waitEvent('sample');
  assert.deepEqual(Object.keys(sample.data).sort(), ['deviceId', 'f', 'ts', 'v']);
  assert.equal(sample.data.deviceId, 'm01');
  assert.equal(typeof sample.data.ts, 'number');
  assert.equal(typeof sample.data.v['cpu/total/usage'], 'number');
  assert.ok(Array.isArray(sample.data.f));
  await client.waitEvent('sample', (d) => d.v['ram/main/usedPct'] !== undefined, 'sample with a computed value');

  const procs = await client.waitEvent('procs');
  assert.deepEqual(Object.keys(procs.data).sort(), ['cpu', 'deviceId', 'gpu', 'ram', 'ts']);
  assert.equal(procs.data.deviceId, 'm01');
  assert.equal(procs.data.cpu[0].name, 'Safari');

  // cut the session
  assert.equal(client.of('devices').length, 0);
  env.spawn.calls.filter((c) => c.role === 'collect').at(-1).child.kill();
  const status = await client.waitEvent('status', (d) => d.status === 'unreachable', 'status unreachable');
  assert.deepEqual(Object.keys(status.data).sort(), ['deviceId', 'helper', 'lastSeenAt', 'status', 'statusReason']);
  await client.waitEvent('status', (d) => d.status === 'online', 'status online again');

  const warning = await client.waitEvent('warning', (d) => d.ruleId === 'ssd-health' && d.state === 'active', 'ssd warning');
  assert.deepEqual(Object.keys(warning.data).sort(), ['deviceId', 'endedAt', 'id', 'peak', 'ruleId', 'series', 'startedAt', 'state']);
  assert.equal(warning.data.deviceId, 'm01');
  assert.equal(warning.data.series, 'ssd/disk0/health');

  // the hello changed `series`: the config and the manager both announce it, the browser gets ONE `devices`
  await client.waitEvent('devices');
  await sleep(120);
  assert.equal(client.of('devices').length, 1, 'one devices event for one change');
  assert.deepEqual(client.of('devices')[0].data, {});

  const view = await call(env, { method: 'POST', path: '/api/views', body: { name: 'a', deviceIds: 'all', chips: ['cpu'], mode: 'compare', range: 'live', forms: {} } });
  assert.equal(view.status, 201);
  await client.waitEvent('views');
  await sleep(40);
  assert.equal(client.of('views').length, 1);
  assert.deepEqual(client.of('views')[0].data, {});

  // exactly these names and no others
  const names = new Set(client.events.map((e) => e.event));
  assert.deepEqual([...names].sort(), [...SSE_EVENTS].sort());
  client.close();
});

test('adding, changing and removing a device announce `devices`; changing a setting does too, so open screens re-read the state', async (t) => {
  const env = await makeHub(t, { hostNames: ['m01', 'newbox'], fake: { newbox: { kind: 'mac', collector: { ...FAST, intervalMs: 5000 } } } });
  const client = openStream(env);
  await client.ready;
  const count = () => client.of('devices').length;
  await call(env, { method: 'POST', path: '/api/devices', body: { id: 'newbox' } });
  await waitFor(() => count() >= 1, { label: 'devices after add' });
  const afterAdd = count();
  await waitFor(() => env.manager.getStatus('newbox')?.status === 'online', { label: 'newbox online' });
  await sleep(80); // the hello of the new device is another change
  const before = count();
  assert.ok(before >= afterAdd);
  await call(env, { method: 'PATCH', path: '/api/devices/newbox', body: { displayName: '새 기기' } });
  await waitFor(() => count() === before + 1, { label: 'devices after patch' });
  await call(env, { method: 'PUT', path: '/api/settings', body: { warningRules: [{ id: 'gpu-temp', threshold: 70 }] } });
  await waitFor(() => count() === before + 2, { label: 'devices after settings change' });
  await call(env, { method: 'DELETE', path: '/api/devices/newbox' });
  await waitFor(() => count() === before + 3, { label: 'devices after remove' });
  await sleep(60);
  assert.equal(count(), before + 3, 'one event per change');
  client.close();
});

test('the stream sends no history on connect (the screen reads /api/state first), only headers and a comment', async (t) => {
  const env = await makeHub(t, { fake: { m01: { kind: 'mac', collector: { intervalMs: 60_000, procsIntervalMs: 0 } } } });
  await waitFor(() => env.manager.getStatus('m01')?.status === 'online' && env.hub.server.latest.get('m01'), { label: 'first sample' });
  await sleep(100); // the announcement of the first hello has gone out
  const client = openStream(env);
  await client.ready;
  await waitFor(() => client.comments.length >= 1, { label: 'first comment' });
  await sleep(100);
  assert.equal(client.events.length, 0);
  assert.equal(client.status, 200);
  assert.equal(client.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.match(client.headers['cache-control'], /no-cache/);
  assert.equal(client.headers['x-content-type-options'], 'nosniff');
  assert.match(client.headers['content-security-policy'], /default-src 'none'/);
  client.close();
});

test('a heartbeat comment line keeps idle connections open', async (t) => {
  const env = await makeHub(t, { fake: { m01: { kind: 'mac', collector: { intervalMs: 60_000, procsIntervalMs: 0 } } }, start: { server: { heartbeatMs: 25 } } });
  await waitFor(() => env.manager.getStatus('m01')?.status === 'online' && env.hub.server.latest.get('m01'), { label: 'first sample' });
  await sleep(100);
  const client = openStream(env);
  await client.ready;
  await waitFor(() => client.comments.filter((c) => c.startsWith(': heartbeat')).length >= 3, { label: 'three heartbeats' });
  assert.equal(client.events.length, 0, 'comments only: nothing else happened');
  client.close();
});

test('a client that disconnects is forgotten; stopping the hub ends the others', async (t) => {
  const env = await makeHub(t);
  const stream = env.hub.server.stream;
  const a = openStream(env);
  const b = openStream(env);
  await Promise.all([a.ready, b.ready]);
  await waitFor(() => stream.size === 2, { label: 'two clients' });
  a.close();
  await waitFor(() => stream.size === 1, { label: 'one client after a disconnect' });
  assert.equal(stream.timer !== null, true, 'the heartbeat runs while someone is connected');
  b.close();
  await waitFor(() => stream.size === 0, { label: 'no client' });
  assert.equal(stream.timer, null, 'and stops when nobody is');
  const c = openStream(env);
  await c.ready;
  await waitFor(() => stream.size === 1);
  await env.hub.stop();
  await waitFor(() => c.closed, { label: 'the stream ended with the hub' });
  assert.equal(stream.size, 0);
});

test('a slow client does not block another one and is dropped when its buffer grows past the limit', async (t) => {
  const env = await makeHub(t, { start: { server: { heartbeatMs: 60_000, maxBufferedBytes: 64 * 1024 } } });
  const stream = env.hub.server.stream;
  const slow = openStream(env, { pause: true });
  const fast = openStream(env);
  await Promise.all([slow.ready, fast.ready]);
  await waitFor(() => stream.size === 2, { label: 'two clients' });
  const pad = 'x'.repeat(30_000);
  let sent = 0;
  while (stream.size === 2 && sent < 2000) {
    stream.broadcast('devices', { pad });
    sent += 1;
    await new Promise((r) => setImmediate(r)); // let the fast client read
  }
  assert.equal(stream.size, 1, `the slow client was dropped (after ${sent} events of 30 KB)`);
  // the other one kept receiving everything the whole time
  await waitFor(() => fast.of('devices').filter((e) => e.data.pad).length === sent, { label: 'the fast client got every event' });
  const log = await env.logLines();
  assert.ok(log.some((l) => l.event === 'stream_client_dropped' && l.reason === 'slow'));
  stream.broadcast('devices', { after: true });
  await waitFor(() => fast.of('devices').some((e) => e.data.after), { label: 'still serving' });
  slow.close();
  fast.close();
});

// ---------------------------------------------------------------- StreamHub on its own (fake connections)

function fakeResponse({ writableLength = 0, throwOnWrite = false } = {}) {
  const res = new EventEmitter();
  Object.assign(res, {
    destroyed: false,
    writableEnded: false,
    writableLength,
    written: [],
    headStatus: 0,
    socket: { remoteAddress: '127.0.0.1' },
    writeHead(status) { this.headStatus = status; },
    write(text) { if (throwOnWrite) throw new Error('EPIPE'); this.written.push(text); return true; },
    end() { this.writableEnded = true; },
    destroy() { if (!this.destroyed) { this.destroyed = true; setImmediate(() => this.emit('close')); } },
  });
  return res;
}
const fakeRequest = () => Object.assign(new EventEmitter(), { socket: { remoteAddress: '127.0.0.1' } });

test('StreamHub: only the six contract events can be sent', () => {
  const hub = new StreamHub({ heartbeatMs: 0 });
  assert.throws(() => hub.broadcast('settings', {}), TypeError);
  assert.throws(() => hub.broadcast('', {}), TypeError);
  const res = fakeResponse();
  hub.add(fakeRequest(), res);
  for (const name of SSE_EVENTS) hub.broadcast(name, { n: name });
  const text = res.written.join('');
  for (const name of SSE_EVENTS) assert.ok(text.includes(`event: ${name}\ndata: {"n":"${name}"}\n\n`), name);
  hub.close();
});

test('StreamHub: a client past the buffer limit, and one whose write fails, are dropped; the others are served', () => {
  const gone = [];
  const hub = new StreamHub({ heartbeatMs: 0, maxBufferedBytes: 1000, onClientGone: (g) => gone.push(g.reason) });
  const fine = fakeResponse();
  const slow = fakeResponse();
  const broken = fakeResponse();
  for (const r of [slow, fine, broken]) hub.add(fakeRequest(), r);
  assert.equal(hub.size, 3);
  slow.writableLength = 5000; // its kernel buffers are full and its output queue keeps growing
  broken.write = () => { throw new Error('EPIPE'); };
  hub.broadcast('views', {});
  assert.equal(hub.size, 1);
  assert.deepEqual(gone.sort(), ['error', 'slow']);
  assert.equal(slow.destroyed, true);
  assert.equal(broken.destroyed, true);
  assert.ok(fine.written.join('').includes('event: views'));
  hub.broadcast('views', {});
  assert.equal(fine.written.filter((w) => w.startsWith('event: views')).length, 2);
  hub.close();
  assert.equal(hub.size, 0);
  // a client that arrives after close() is refused
  const late = fakeResponse();
  hub.add(fakeRequest(), late);
  assert.equal(late.headStatus, 503);
});
