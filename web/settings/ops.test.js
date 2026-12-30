import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOps } from './ops.js';

class ApiErrorLike extends Error {
  constructor(status, code, message, detail = null) { super(message); this.status = status; this.code = code; this.detail = detail; }
}

function fake(handler) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    return handler({ method, path, body });
  };
  return { calls, request };
}

test('add sends only the connection name', async () => {
  const f = fake(() => ({ id: 'win2' }));
  const ops = createOps({ request: f.request });
  const r = await ops.addDevice('win2');
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls, [{ method: 'POST', path: '/api/devices', body: { id: 'win2' } }]);
});

test('host names are read from the hub route and normalised', async () => {
  const f = fake(() => [{ name: 'a', removed: true }, { name: 'b' }, { nope: 1 }, null]);
  const r = await createOps({ request: f.request }).hostNames();
  assert.deepEqual(r.data, [{ name: 'a', removed: true }, { name: 'b', removed: false }]);
  assert.equal(f.calls[0].path, '/api/host-names');
  const bad = await createOps({ request: fake(() => ({})).request }).hostNames();
  assert.equal(bad.ok, false);
});

test('rename: validated first (nothing sent when wrong), then PATCH with the trimmed name only', async () => {
  const f = fake(() => ({}));
  const ops = createOps({ request: f.request });
  const bad = await ops.renameDevice('m01', '   ');
  assert.equal(bad.ok, false);
  assert.match(bad.invalid, /1자 이상/);
  assert.equal(f.calls.length, 0);
  const tooLong = await ops.renameDevice('m01', 'x'.repeat(41));
  assert.match(tooLong.invalid, /40자/);
  assert.equal(f.calls.length, 0);
  const ok = await ops.renameDevice('m01', '  서재 맥 ');
  assert.equal(ok.ok, true);
  assert.deepEqual(f.calls, [{ method: 'PATCH', path: '/api/devices/m01', body: { displayName: '서재 맥' } }]);
});

test('colour: only palette colours are sent', async () => {
  const f = fake(() => ({}));
  const ops = createOps({ request: f.request });
  assert.equal((await ops.setColor('m01', '#123456')).ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal((await ops.setColor('m01', '#e0683c')).ok, true);
  assert.deepEqual(f.calls[0].body, { color: '#e0683c' });
});

test('move: two PATCHes with the swapped order values; the first refusal stops the rest', async () => {
  const devices = [{ id: 'a', order: 0 }, { id: 'b', order: 1 }, { id: 'c', order: 2 }];
  const f = fake(() => ({}));
  const r = await createOps({ request: f.request }).moveDevice(devices, 'b', -1);
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls.map((c) => [c.path, c.body]), [['/api/devices/b', { order: 0 }], ['/api/devices/a', { order: 1 }]]);
  const g = fake(() => { throw new ApiErrorLike(404, 'not_found', 'x'); });
  const r2 = await createOps({ request: g.request }).moveDevice(devices, 'b', -1);
  assert.equal(r2.ok, false);
  assert.equal(r2.error.reread, true);
  assert.equal(g.calls.length, 1);
  const none = fake(() => ({}));
  assert.deepEqual((await createOps({ request: none.request }).moveDevice(devices, 'a', -1)).data, { moved: false });
  assert.equal(none.calls.length, 0);
});

test('remove: DELETE of the device; cannot_remove_self comes back explained', async () => {
  const f = fake(() => { throw new ApiErrorLike(409, 'cannot_remove_self', '본체 자신'); });
  const r = await createOps({ request: f.request }).removeDevice('m02');
  assert.deepEqual(f.calls, [{ method: 'DELETE', path: '/api/devices/m02', body: undefined }]);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'cannot_remove_self');
  assert.equal(r.error.hubMessage, '본체 자신');
});

test('helper reinstall: a POST without a body; a refusal inside a 200 is explained', async () => {
  const f = fake(() => ({ ok: false, reason: 'unreachable', message: '응답 없음' }));
  const r = await createOps({ request: f.request }).reinstallHelper('m01');
  assert.deepEqual(f.calls, [{ method: 'POST', path: '/api/devices/m01/helper', body: undefined }]);
  assert.equal(r.ok, true);
  assert.equal(r.data.ok, false);
  assert.match(r.data.message, /응답하지 않아/);
  const g = fake(() => ({ ok: true, helper: {}, message: '설치했습니다' }));
  assert.deepEqual((await createOps({ request: g.request }).reinstallHelper('m01')).data, { ok: true, message: '설치했습니다' });
});

test('save rule: checks both numbers, sends only id, threshold and sustainSec', async () => {
  const f = fake(() => ({}));
  const ops = createOps({ request: f.request });
  assert.equal((await ops.saveRule('gpu-temp', '500', '30')).ok, false);
  assert.equal((await ops.saveRule('gpu-temp', '80', '-1')).ok, false);
  assert.equal((await ops.saveRule('nope', '80', '30')).ok, false);
  assert.equal(f.calls.length, 0);
  const r = await ops.saveRule('gpu-temp', '80', '45');
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls, [{ method: 'PUT', path: '/api/settings', body: { warningRules: [{ id: 'gpu-temp', threshold: 80, sustainSec: 45 }] } }]);
  assert.deepEqual(Object.keys(f.calls[0].body.warningRules[0]).sort(), ['id', 'sustainSec', 'threshold']);
});

test('reset rule: sends the contract defaults of that rule', async () => {
  const f = fake(() => ({}));
  const ops = createOps({ request: f.request });
  await ops.resetRule('ram-full');
  assert.deepEqual(f.calls[0].body, { warningRules: [{ id: 'ram-full', threshold: 92, sustainSec: 60 }] });
  assert.equal((await ops.resetRule('nope')).ok, false);
});

test('hub_only from any change is reported through onHubOnly (the screen then shows the notice)', async () => {
  const seen = [];
  const f = fake(() => { throw new ApiErrorLike(403, 'hub_only', '본체에서만'); });
  const ops = createOps({ request: f.request, onHubOnly: (e) => seen.push(e.code) });
  await ops.addDevice('x1');
  await ops.removeDevice('m01');
  await ops.saveRule('gpu-temp', '80', '30');
  await ops.setColor('m01', '#e0683c');
  assert.deepEqual(seen, ['hub_only', 'hub_only', 'hub_only', 'hub_only']);
});

test('a network failure is explained as a connection problem', async () => {
  const f = fake(() => { throw new ApiErrorLike(0, 'network', '본체와 연결할 수 없습니다'); });
  const r = await createOps({ request: f.request }).removeDevice('m01');
  assert.equal(r.error.code, 'network');
  assert.match(r.error.message, /연결/);
});

test('device ids are encoded in paths', async () => {
  const f = fake(() => ({}));
  await createOps({ request: f.request }).removeDevice('a/b c');
  assert.equal(f.calls[0].path, '/api/devices/a%2Fb%20c');
});
