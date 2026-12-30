// A hub that started before Tailscale was up opens the Tailscale address later by itself
// (hub.js `syncAddresses` / `watchAddresses`, wired in hub/main.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { makeHub, waitFor } from './testkit.js';

/** GET /api/state on an arbitrary local address. @param {string} host @param {number} port */
function getState(host, port) {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path: '/api/state', method: 'GET', family: host.includes(':') ? 6 : 4 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(text) }); } catch (error) { reject(error); }
      });
    });
    req.once('error', reject);
    req.end();
  });
}

/** Does this machine have the IPv6 loopback address? */
const hasV6Loopback = Object.values(networkInterfaces()).some((list) => (list ?? []).some((i) => i.address === '::1'));

/** A second bindable local address besides 127.0.0.1 and ::1 (macOS: `fe80::1%lo0`), or null. */
function thirdLocalAddress() {
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.internal && i.family === 'IPv6' && i.address.startsWith('fe80:')) return `${i.address}%${name}`;
    }
  }
  return null;
}

// TEST-NET-1 (RFC 5737): never an address of this machine, so binding it fails with EADDRNOTAVAIL.
const NOT_OURS = '192.0.2.1';

test('an address that appears after the start is opened on the same port and named in /api/state; one that cannot be bound is logged once and nothing breaks', { skip: !hasV6Loopback && 'no ::1 on this machine' }, async (t) => {
  const env = await makeHub(t);
  const { server } = env.hub;
  const before = (await getState('127.0.0.1', env.port)).json.urls;
  assert.deepEqual(before, [`http://127.0.0.1:${env.port}/`]);
  await assert.rejects(() => getState('::1', env.port), /ECONNREFUSED/, 'not served before');

  assert.deepEqual(await server.syncAddresses(['127.0.0.1', '::1']), { added: ['::1'], removed: [] });
  const viaNew = await getState('::1', env.port);
  assert.equal(viaNew.status, 200);
  assert.deepEqual(viaNew.json.urls, [`http://127.0.0.1:${env.port}/`, `http://[::1]:${env.port}/`], 'loopback first, then the new address');
  assert.deepEqual(await server.syncAddresses(['127.0.0.1', '::1']), { added: [], removed: [] }, 'asking again changes nothing');

  // an address that does not exist (yet): no throw, the others keep working, one log line however often it is tried
  assert.deepEqual(await server.syncAddresses(['127.0.0.1', NOT_OURS]), { added: [], removed: [] });
  assert.deepEqual(await server.syncAddresses(['127.0.0.1', NOT_OURS]), { added: [], removed: [] });
  assert.equal((await getState('::1', env.port)).status, 200, 'an address is not closed just because it is no longer wanted');
  assert.equal((await getState('127.0.0.1', env.port)).status, 200);
  const log = await env.logLines();
  assert.equal(log.filter((l) => l.event === 'listen_added' && l.address === '::1' && l.port === env.port).length, 1);
  assert.equal(log.filter((l) => l.event === 'listen_wait' && l.address === NOT_OURS).length, 1, 'logged once, not every round');
});

test('when the address changes, the new one is opened and the old one closed; the loopback address is never closed', { skip: (!hasV6Loopback || thirdLocalAddress() === null) && 'needs ::1 and a link-local loopback address' }, async (t) => {
  const env = await makeHub(t);
  const { server } = env.hub;
  const other = /** @type {string} */ (thirdLocalAddress());
  await server.syncAddresses(['127.0.0.1', '::1']);
  assert.deepEqual(await server.syncAddresses([other]), { added: [other], removed: ['::1'] }, 'loopback stays although it was not in the list');
  await assert.rejects(() => getState('::1', env.port), /ECONNREFUSED/);
  assert.equal((await getState('127.0.0.1', env.port)).status, 200);
  const urls = (await getState('127.0.0.1', env.port)).json.urls;
  assert.equal(urls.length, 2);
  assert.equal(urls[0], `http://127.0.0.1:${env.port}/`);
  const log = await env.logLines();
  assert.equal(log.filter((l) => l.event === 'listen_removed' && l.address === '::1').length, 1);
});

test('after stop nothing is opened any more', { skip: !hasV6Loopback && 'no ::1 on this machine' }, async (t) => {
  const env = await makeHub(t);
  const { server } = env.hub;
  const port = env.port;
  await env.hub.stop();
  assert.deepEqual(await server.syncAddresses(['127.0.0.1', '::1']), { added: [], removed: [] });
  await assert.rejects(() => getState('::1', port), /ECONNREFUSED/);
});

test('an address whose bind finishes while the hub is closing is shut again at once and never added', { skip: !hasV6Loopback && 'no ::1 on this machine' }, async (t) => {
  const env = await makeHub(t);
  const { server } = env.hub;
  const port = env.port;
  // Deterministic race: syncAddresses() starts the bind of ::1 synchronously, but the socket only
  // reports "listening" on a later tick. close() runs in between, so the bind completes after
  // `closed` was set. Without the guard in syncAddresses the socket would stay open.
  try {
    const pending = server.syncAddresses(['127.0.0.1', '::1']);
    const closing = server.close();
    assert.deepEqual(await pending, { added: [], removed: [] }, 'an address that finished binding during close is not added');
    await closing;
    await assert.rejects(() => getState('::1', port), /ECONNREFUSED/, 'the late-bound listener must not keep serving after the hub stopped');
    await assert.rejects(() => getState('127.0.0.1', port), /ECONNREFUSED/);
    assert.ok(!(await env.logLines()).some((l) => l.event === 'listen_added'), 'no listen_added after close');
  } finally {
    // If the guard is missing, a listening socket on ::1 is leaked and would keep the test process
    // alive: close any server still listening on this port so that the failure stays a failure.
    for (const h of process._getActiveHandles()) {
      if (typeof h.listening === 'boolean' && h.listening && typeof h.address === 'function' && h.address()?.port === port) h.close();
    }
  }
});

test('a running hub keeps looking for the Tailscale address by itself (not in development mode)', async (t) => {
  let up = false;
  const interfaces = () => (up ? { utun7: [{ address: '100.127.255.254', family: 'IPv4', internal: false }] } : {});
  const env = await makeHub(t, { start: { interfaces, addressWatchMs: 20 } });
  assert.deepEqual(env.hub.addresses, ['127.0.0.1']);
  assert.ok((await env.logLines()).some((l) => l.event === 'listen_loopback_only'));
  up = true; // "Tailscale came up": the address is not really ours, so the bind attempt is what we can observe
  await waitFor(async () => (await env.logLines()).some((l) => (l.event === 'listen_wait' || l.event === 'listen_added') && l.address === '100.127.255.254'), { label: 'the hub tried the new Tailscale address', timeoutMs: 4000 });
  assert.equal((await getState('127.0.0.1', env.port)).status, 200);
});
