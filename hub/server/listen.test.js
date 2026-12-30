// Where the hub listens: 127.0.0.1 always, the Tailscale IPv4 address when there is one, never anything else.
// The lookup of the machine's interfaces is injected; no real non-loopback socket is opened.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { findTailscaleAddress, isTailscaleRangeAddress, resolveListenAddresses } from './listen.js';
import { call, makeHub, waitFor } from './testkit.js';

const iface = (address, extra = {}) => ({ address, family: 'IPv4', internal: false, netmask: '255.255.255.255', ...extra });
const LOOPBACK = { lo0: [iface('127.0.0.1', { internal: true }), { address: '::1', family: 'IPv6', internal: true }] };
const WITH_TAILSCALE = { ...LOOPBACK, en0: [iface('192.168.0.14')], utun4: [iface('100.101.102.103'), { address: 'fd7a:115c:a1e0::1', family: 'IPv6', internal: false }] };

test('the range 100.64.0.0/10 is recognised exactly', () => {
  for (const a of ['100.64.0.0', '100.64.0.1', '100.100.100.100', '100.127.255.255']) assert.equal(isTailscaleRangeAddress(a), true, a);
  for (const a of ['100.63.255.255', '100.128.0.0', '101.64.0.1', '10.64.0.1', '192.168.0.1', '127.0.0.1', '0.0.0.0', '100.64.0', '100.64.0.256', 'abc', '', undefined, null, '::1']) assert.equal(isTailscaleRangeAddress(a), false, String(a));
});

test('Tailscale address present: the list is 127.0.0.1 and that address', () => {
  const r = resolveListenAddresses({ dev: false, interfaces: () => WITH_TAILSCALE });
  assert.deepEqual(r.addresses, ['127.0.0.1', '100.101.102.103']);
  assert.equal(r.tailscale, '100.101.102.103');
  assert.equal(r.note, null);
});

test('Tailscale address absent: 127.0.0.1 only, with a Korean note for the log', () => {
  for (const interfaces of [{}, LOOPBACK, { ...LOOPBACK, en0: [iface('192.168.0.14')], en1: [iface('10.0.0.5')], utun0: [iface('100.63.1.1'), iface('100.128.0.9')] }]) {
    const r = resolveListenAddresses({ dev: false, interfaces: () => interfaces });
    assert.deepEqual(r.addresses, ['127.0.0.1']);
    assert.equal(r.tailscale, null);
    assert.match(r.note, /테일스케일 주소를 찾지 못해/);
    assert.match(r.note, /127\.0\.0\.1/);
  }
  assert.deepEqual(resolveListenAddresses({ interfaces: () => { throw new Error('no interfaces'); } }).addresses, ['127.0.0.1'], 'a failing lookup falls back to loopback');
  assert.deepEqual(resolveListenAddresses({ interfaces: () => undefined }).addresses, ['127.0.0.1']);
});

test('development mode: 127.0.0.1 only, even when a Tailscale address exists', () => {
  const r = resolveListenAddresses({ dev: true, interfaces: () => WITH_TAILSCALE });
  assert.deepEqual(r.addresses, ['127.0.0.1']);
  assert.equal(r.tailscale, null);
});

test('never 0.0.0.0, never another interface; exactly one Tailscale address is chosen', () => {
  const many = {
    ...WITH_TAILSCALE,
    en5: [iface('100.90.1.1')], // a provider network inside the same range
    anyname: [iface('0.0.0.0'), iface('172.16.0.4')],
  };
  const r = resolveListenAddresses({ interfaces: () => many });
  assert.deepEqual(r.addresses, ['127.0.0.1', '100.101.102.103'], 'the utun (Tailscale) interface wins over another 100.64/10 address');
  assert.ok(!r.addresses.includes('0.0.0.0'));
  assert.ok(!r.addresses.includes('192.168.0.14'));
  const named = findTailscaleAddress({ eth7: [iface('100.70.0.1')], tailscale0: [iface('100.71.0.2')] });
  assert.equal(named, '100.71.0.2');
  assert.equal(findTailscaleAddress({ eth7: [iface('100.70.0.1')] }), null, 'without a tunnel-looking name nothing is chosen');
  assert.equal(findTailscaleAddress({ utun1: [iface('100.70.0.1', { internal: true })] }), null, 'internal interfaces are skipped');
  assert.equal(findTailscaleAddress({ utun1: [{ address: '100.70.0.1', family: 6, internal: false }] }), null);
  assert.equal(findTailscaleAddress({ utun1: [{ address: '100.70.0.1', family: 4, internal: false }] }), '100.70.0.1', 'numeric family of older Node versions');
});

test('a 100.64.0.0/10 address on a non-tunnel interface (Wi-Fi, Ethernet) is never bound', () => {
  for (const name of ['en0', 'en1', 'eth0', 'wlan0', 'Wi-Fi', 'Ethernet', 'bridge0', 'xtailscale0', 'utunx', 'tun0']) {
    const interfaces = { ...LOOPBACK, [name]: [iface('100.90.1.1')] };
    assert.equal(findTailscaleAddress(interfaces), null, name);
    const r = resolveListenAddresses({ interfaces: () => interfaces });
    assert.deepEqual(r.addresses, ['127.0.0.1'], name);
    assert.match(r.note, /테일스케일 주소를 찾지 못해/, name);
  }
  // the carrier-grade address on en0 does not shadow the real one on the tunnel interface
  assert.deepEqual(resolveListenAddresses({ interfaces: () => ({ ...LOOPBACK, en0: [iface('100.90.1.1')], utun4: [iface('100.101.102.103')] }) }).addresses, ['127.0.0.1', '100.101.102.103']);
  for (const name of ['utun0', 'utun12', 'tailscale0', 'Tailscale']) {
    assert.equal(findTailscaleAddress({ [name]: [iface('100.101.102.103')] }), '100.101.102.103', name);
  }
});

test('the hub binds exactly the addresses it was told to: loopback only when there is no Tailscale address', async (t) => {
  const env = await makeHub(t, { start: { interfaces: () => LOOPBACK } });
  assert.deepEqual(env.hub.addresses, ['127.0.0.1']);
  assert.deepEqual(env.hub.urls, [`http://127.0.0.1:${env.hub.port}/`]);
  const log = await env.logLines();
  assert.deepEqual(log.find((l) => l.event === 'start').addresses, ['127.0.0.1']);
  assert.match(log.find((l) => l.event === 'listen_loopback_only').note, /테일스케일 주소를 찾지 못해/);
  assert.equal((await call(env, { path: '/api/state' })).status, 200);
});

test('with a Tailscale address that this machine does not have, the hub still runs on loopback and logs the skipped address', async (t) => {
  // 100.64.12.34 is in the Tailscale range but not an address of this machine: binding it fails, the hub carries on.
  const env = await makeHub(t, { start: { interfaces: () => ({ utun9: [iface('100.64.12.34')] }) } });
  assert.deepEqual(env.hub.addresses, ['127.0.0.1']);
  const log = await env.logLines();
  const skipped = log.find((l) => l.event === 'listen_skipped');
  assert.equal(skipped.address, '100.64.12.34');
  assert.deepEqual(log.find((l) => l.event === 'start').addresses, ['127.0.0.1']);
});

test('development mode binds loopback only even with a Tailscale address', async (t) => {
  const env = await makeHub(t, { start: { dev: true, interfaces: () => WITH_TAILSCALE } });
  assert.deepEqual(env.hub.addresses, ['127.0.0.1']);
  const log = await env.logLines();
  assert.equal(log.some((l) => l.event === 'listen_skipped'), false, 'it did not even try the Tailscale address');
});

test('a port that is already taken is a clear Korean error, and nothing is left open', async (t) => {
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  t.after(() => blocker.close());
  const port = /** @type {import('node:net').AddressInfo} */ (blocker.address()).port;
  const { startHub } = await import('../main.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'fd-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(
    () => startHub({ port, dataDir: dir, interfaces: () => ({}), out: () => {}, hostNames: () => [], spawn: () => { throw new Error('must not be called'); } }),
    (error) => {
      assert.equal(error.name, 'HubStartError');
      assert.equal(error.code, 'port_in_use');
      assert.match(error.message, new RegExp(`${port}`));
      assert.match(error.message, /이미/);
      return true;
    },
  );
  // the other server on that port is untouched
  await waitFor(() => blocker.listening);
});
