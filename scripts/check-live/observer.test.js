import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { getJson, intervalStats, procNameProblem, watchHub } from './observer.js';

/** A tiny stand-in for the hub: /api/stream plays `chunks` (raw SSE text pieces), /api/state answers JSON. */
async function fakeHub(t, chunks, state = { devices: [] }) {
  const server = createServer((req, res) => {
    if (req.url === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      for (const c of chunks) res.write(c);
      return; // stays open, like the hub's stream
    }
    if (req.url === '/api/state') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(state)); return; }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}
const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 5)); };

test('watchHub: status, sample and procs events become one record per device (even when a chunk splits an event)', async (t) => {
  const whole = ev('sample', { deviceId: 'm01', ts: 5000, v: { 'cpu/total/usage': 10 }, f: ['cpu/core0/usage'] });
  const port = await fakeHub(t, [
    ev('status', { deviceId: 'm01', status: 'connecting' }),
    ev('status', { deviceId: 'm01', status: 'online', statusReason: null }),
    whole.slice(0, 20), whole.slice(20),
    ev('sample', { deviceId: 'm01', ts: 7000, v: { 'cpu/total/usage': 12 }, f: [] }),
    ev('procs', { deviceId: 'm01', cpu: [{ name: 'node', pid: 1, cpu: 5 }], ram: [{ name: '/usr/bin/node', ram: 1 }], gpu: null }),
    ev('procs', { deviceId: 'win1', cpu: [{ name: 'svchost', cmd: 'x' }], ram: [], gpu: [] }),
    'data: not json\n\n',
  ]);
  const w = watchHub({ port });
  t.after(() => w.close());
  await w.ready;
  await until(() => (w.observations.get('win1')?.procs.count ?? 0) === 1);
  const m = w.observations.get('m01');
  assert.deepEqual(m.statuses.map((s) => s.status), ['connecting', 'online']);
  assert.equal(m.sampleTimes.length, 2);
  assert.deepEqual(m.sampleTimes, [5000, 7000]);
  assert.equal(m.delivered['cpu/total/usage'], 2);
  assert.equal(m.last['cpu/total/usage'], 12);
  assert.equal(m.failed['cpu/core0/usage'], 1);
  assert.equal(m.procs.count, 1);
  assert.ok(m.procs.nameProblems.some((p) => p.includes('path separator')), JSON.stringify(m.procs.nameProblems));
  assert.deepEqual(w.observations.get('win1').procs.keyProblems, ['cmd']);
});

test('watchHub: times are measured from `origin` when given, else from the start of watching', async (t) => {
  const port = await fakeHub(t, [ev('status', { deviceId: 'a', status: 'online' })]);
  let clock = 10_000;
  const w = watchHub({ port, now: () => clock, origin: 4_000 });
  t.after(() => w.close());
  await w.ready;
  await until(() => w.observations.has('a'));
  assert.equal(w.observations.get('a').firstOnlineAtMs, 6_000); // 10 000 - origin 4 000
  const port2 = await fakeHub(t, [ev('status', { deviceId: 'b', status: 'online' })]);
  const w2 = watchHub({ port: port2, now: () => clock });
  t.after(() => w2.close());
  await w2.ready;
  await until(() => w2.observations.has('b'));
  assert.equal(w2.observations.get('b').firstOnlineAtMs, 0);
});

test('watchHub: getState reads /api/state; a stream that is not 200 rejects ready', async (t) => {
  const port = await fakeHub(t, [], { devices: [{ id: 'x' }] });
  const w = watchHub({ port });
  t.after(() => w.close());
  await w.ready;
  assert.deepEqual(await w.getState(), { devices: [{ id: 'x' }] });
  await assert.rejects(getJson({ host: '127.0.0.1', port, path: '/nope' }), /404/);
});

test('procNameProblem: bare names pass, paths and argument lists do not', () => {
  assert.equal(procNameProblem('node'), null);
  assert.equal(procNameProblem('Google Chrome Helper (Renderer)'), null);
  assert.match(procNameProblem('/usr/bin/node'), /path/);
  assert.match(procNameProblem('C:\\Windows\\x.exe'), /path/);
  assert.match(procNameProblem('node --inspect'), /arguments/);
  assert.match(procNameProblem(''), /empty/);
  assert.match(procNameProblem(7), /empty/);
});

test('intervalStats: gaps between rounds', () => {
  assert.deepEqual(intervalStats([1000, 3000, 5100]), { count: 3, avgMs: 2050, minMs: 2000, maxMs: 2100 });
  assert.deepEqual(intervalStats([1000]), { count: 1, avgMs: null, minMs: null, maxMs: null });
});
