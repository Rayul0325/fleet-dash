// The wiring in hub/main.js: startup refusals, event wiring, logging, development mode, graceful stop,
// and the real process (`node hub/main.js`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigFileError } from '../config/index.js';
import { parseArgs, resolveDataDir, startHub } from '../main.js';
import { createLogger } from './logger.js';
import { fakeCall, call, makeHub, openStream, readLog, sleep, waitFor } from './testkit.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAIN = join(REPO, 'hub', 'main.js');
const DAY = 86_400_000;

function tmp(t, prefix = 'fd-wire-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

// ---------------------------------------------------------------- logger

test('log file: one JSON line per entry, size limit with one previous file kept, never throws', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'logs', 'hub.log');
  let clock = Date.UTC(2026, 11, 5, 3, 4, 5);
  const logger = createLogger({ file, maxBytes: 600, now: () => clock });
  logger.log('start', { port: 4780, addresses: ['127.0.0.1'] });
  const first = JSON.parse(readFileSync(file, 'utf8').trim());
  assert.deepEqual(Object.keys(first).slice(0, 2), ['at', 'event']);
  assert.equal(first.at, '2026-12-05T03:04:05.000Z');
  assert.equal(first.event, 'start');
  assert.deepEqual(first.addresses, ['127.0.0.1']);
  for (let i = 0; i < 40; i += 1) { clock += 1000; logger.log('tick', { i, text: 'x'.repeat(60) }); }
  assert.ok(existsSync(`${file}.1`), 'rotated');
  assert.ok(statSync(file).size <= 600, 'the live file stays within the limit');
  assert.ok(statSync(`${file}.1`).size <= 600);
  const names = readdirSync(join(dir, 'logs')).sort();
  assert.deepEqual(names, ['hub.log', 'hub.log.1'], 'only one previous file is kept');
  const lines = [...readFileSync(`${file}.1`, 'utf8').trim().split('\n'), ...readFileSync(file, 'utf8').trim().split('\n')].map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).i, 39, 'the newest entry is in the live file');
  assert.ok(lines.every((l) => typeof l.event === 'string'));
  // a long string is cut, an Error becomes its message, a failing disk does not throw
  logger.log('long', { s: 'y'.repeat(5000), e: new Error('boom') });
  const last = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1));
  assert.ok(last.s.length < 400);
  assert.equal(last.e, 'boom');
  const errors = [];
  const broken = createLogger({ file: join(dir, 'logs'), onError: (e) => errors.push(e) }); // a directory: appending fails
  assert.doesNotThrow(() => broken.log('x'));
  assert.equal(errors.length, 1);
});

// ---------------------------------------------------------------- startup refusals

test('a corrupt settings file: the hub refuses to start with a Korean message and leaves the file alone', async (t) => {
  const dir = tmp(t);
  const file = join(dir, 'settings.json');
  for (const content of ['{ this is not json', '{"version":1}', '']) {
    writeFileSync(file, content);
    await assert.rejects(
      () => startHub({ port: 0, dataDir: dir, interfaces: () => ({}), out: () => {}, hostNames: () => [], spawn: () => { throw new Error('must not run'); } }),
      (error) => {
        assert.equal(error.name, 'HubStartError');
        assert.equal(error.code, 'config_unusable');
        assert.match(error.message, /설정 파일/);
        assert.match(error.message, /시작하지 않았습니다/);
        assert.ok(error.cause instanceof ConfigFileError);
        return true;
      },
      JSON.stringify(content),
    );
    assert.equal(readFileSync(file, 'utf8'), content, 'never overwritten with an empty configuration');
    assert.equal(existsSync(join(dir, 'history.db')), false, 'nothing else was opened');
  }
  const log = await readLog(join(dir, 'hub.log'));
  assert.ok(log.some((l) => l.event === 'start_failed'));
});

test('the command line with a corrupt settings file or a taken port exits non-zero with a Korean message', async (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, 'settings.json'), '{ broken');
  const r = spawnSync(process.execPath, [MAIN, '--dev', '--port', '0', '--data-dir', dir], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /본체를 시작하지 못했습니다/);
  assert.match(r.stderr, /설정 파일/);
  assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), '{ broken');
  assert.equal(r.stdout.includes('시작했습니다'), false);
  // a taken port
  const blocker = createServer();
  await new Promise((res) => blocker.listen(0, '127.0.0.1', res));
  t.after(() => blocker.close());
  const port = blocker.address().port;
  const dir2 = tmp(t);
  const r2 = spawnSync(process.execPath, [MAIN, '--dev', '--port', String(port), '--data-dir', dir2], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, new RegExp(`포트 ${port}번`));
  // a bad option
  const r3 = spawnSync(process.execPath, [MAIN, '--nonsense'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /알 수 없는 옵션/);
});

test('parseArgs and the data folder rule', () => {
  assert.deepEqual(parseArgs([]), { dev: false, help: false });
  assert.deepEqual(parseArgs(['--dev', '--port', '4999', '--data-dir', '/x/y', '--self', 'm03']), { dev: true, help: false, port: 4999, dataDir: '/x/y', selfDeviceId: 'm03' });
  assert.deepEqual(parseArgs(['--port=0', '--self=m01', '--data-dir=/a']), { dev: false, help: false, port: 0, selfDeviceId: 'm01', dataDir: '/a' });
  assert.equal(parseArgs(['--help']).help, true);
  for (const bad of [['--port'], ['--port', 'abc'], ['--port', '70000'], ['--port', '-1'], ['--self', 'bad name'], ['--self'], ['--x'], ['stray'], ['--data-dir']]) {
    assert.throws(() => parseArgs(bad), (e) => e.name === 'HubStartError' && e.code === 'bad_arguments' && /[가-힣]/.test(e.message), JSON.stringify(bad));
  }
  assert.equal(resolveDataDir({ dev: false }), join(REPO, 'data'));
  assert.equal(resolveDataDir({ dev: true }), join(REPO, 'data-dev'));
  assert.equal(resolveDataDir({ dev: true, dataDir: '/tmp/x' }), '/tmp/x');
  const ignore = readFileSync(join(REPO, '.gitignore'), 'utf8').split('\n');
  assert.ok(ignore.includes('data') && ignore.includes('data-dev'), 'both default folders are git-ignored');
});

// ---------------------------------------------------------------- wiring

test('the manager writes samples to the store; the server does not write them a second time', async (t) => {
  const env = await makeHub(t);
  await waitFor(() => env.hub.server.latest.get('m01'), { label: 'first sample' });
  const ingests = [];
  const orig = env.store.ingest.bind(env.store);
  env.store.ingest = (id, ts, v, f) => { ingests.push([id, ts]); return orig(id, ts, v, f); };
  const seen = [];
  env.manager.on('sample', (s) => seen.push([s.deviceId, s.ts]));
  await waitFor(() => seen.length >= 8, { label: 'eight samples' });
  await sleep(30);
  assert.equal(new Set(ingests.map((x) => x.join())).size, ingests.length, 'no sample is stored twice');
  assert.ok(Math.abs(ingests.length - seen.length) <= 1, `${ingests.length} stored for ${seen.length} samples seen`);
});

test('status events reach the warning engine: a device that stops answering turns its open warning into unknown', async (t) => {
  const env = await makeHub(t, { fake: { m01: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 0, slowEvery: 3, hot: true, die: { afterSamples: 25 } } } } });
  await waitFor(() => env.engine.openWarnings().some((w) => w.state === 'active'), { label: 'active warning' });
  env.spawn.config.devices.m01.connectError = 'timeout'; // it will not come back
  await waitFor(() => env.manager.getStatus('m01')?.status === 'unreachable', { label: 'unreachable' });
  await waitFor(() => env.engine.openWarnings().every((w) => w.state === 'unknown') && env.engine.openWarnings().length > 0, { label: 'warnings unknown' });
  const state = (await call(env, { path: '/api/state' })).json;
  assert.ok(state.warnings.every((w) => w.state === 'unknown'));
});

test('on start the store gets the retention of the settings, so a longer setting is not cut back to 30 days', async (t) => {
  const env = await makeHub(t, { prepare: (c) => c.setSettings({ retentionDays: 90 }) });
  env.store.ingest('oldbox', Date.now() - 60 * DAY, { 'cpu/total/usage': 4 });
  env.store.flush();
  env.store.maintain();
  assert.equal(env.store.hasHistory('oldbox'), true);
  assert.equal(env.config.getSettings().retentionDays, 90);
});

test('the log records start, listen addresses, status changes, helper results, device add/remove, settings changes and every hub_only rejection (without bodies)', async (t) => {
  // the guard is replaced by a stub that refuses on request, so this test is about the log and not about the four conditions
  const stubGuard = (req) => (req.headers['x-refuse'] ? { ok: false, reason: req.headers['x-refuse'] } : { ok: true });
  const env = await makeHub(t, { hostNames: ['m01', 'newbox'], fake: { newbox: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } } }, start: { server: { heartbeatMs: 60_000, guard: stubGuard } } });
  await waitFor(() => env.manager.getStatus('m01')?.status === 'online', { label: 'online' });
  await call(env, { method: 'POST', path: '/api/devices', body: { id: 'newbox' } });
  await waitFor(() => env.manager.getStatus('newbox')?.status === 'online', { label: 'newbox online' });
  await call(env, { method: 'DELETE', path: '/api/devices/newbox' });
  await call(env, { method: 'PUT', path: '/api/settings', body: { retentionDays: 45, warningRules: [{ id: 'gpu-temp', threshold: 77 }] } });
  await call(env, { method: 'POST', path: '/api/devices/m01/helper' });
  const rejected = await fakeCall(env.hub.server.handler, {
    remote: '100.101.102.103', method: 'POST', url: '/api/devices?token=abc', headers: { 'x-refuse': 'remote', host: 'localhost:4780', 'content-type': 'application/json' }, body: '{"id":"SECRET-BODY-TEXT"}',
  });
  assert.equal(rejected.status, 403);
  const wrongHost = await call(env, { method: 'PUT', path: '/api/settings', headers: { 'x-refuse': 'host' }, body: { retentionDays: 1, secret: 'ANOTHER-SECRET-BODY' } });
  assert.equal(wrongHost.status, 403);
  const raw = readFileSync(env.hub.logFile, 'utf8');
  const log = raw.trim().split('\n').map((l) => JSON.parse(l));
  const find = (event, pred = () => true) => log.find((l) => l.event === event && pred(l));
  assert.deepEqual(find('start').addresses, ['127.0.0.1']);
  assert.equal(typeof find('start').port, 'number');
  assert.ok(find('status', (l) => l.deviceId === 'm01' && l.status === 'online'), 'status change');
  assert.ok(find('helper', (l) => l.deviceId === 'm01' && l.state === 'failed'), 'helper result');
  assert.ok(find('helper_reinstall', (l) => l.deviceId === 'm01'), 'helper reinstall');
  assert.ok(find('device_added', (l) => l.deviceId === 'newbox'));
  assert.ok(find('device_removed', (l) => l.deviceId === 'newbox'));
  const settings = find('settings_changed');
  assert.deepEqual(settings.retentionDays, { from: 30, to: 45 });
  assert.equal(settings.warningRules.find((r) => r.id === 'gpu-temp').threshold, 77);
  const rej = log.filter((l) => l.event === 'hub_only_rejected');
  assert.equal(rej.length, 2);
  assert.deepEqual({ ...rej[0], at: undefined }, { at: undefined, event: 'hub_only_rejected', reason: 'remote', remote: '100.101.102.103', method: 'POST', path: '/api/devices' });
  assert.equal(rej[1].reason, 'host');
  assert.ok(!raw.includes('SECRET-BODY-TEXT') && !raw.includes('ANOTHER-SECRET-BODY'), 'request bodies are never logged');
  assert.ok(!raw.includes('token=abc'), 'nor query strings');
  await env.hub.stop();
  const after = (await readLog(env.hub.logFile)).at(-1);
  assert.equal(after.event, 'stop');
});

// ---------------------------------------------------------------- graceful stop

test('stop: no child process is left, the port is released, the store and the config are closed, a second stop is harmless', async (t) => {
  const env = await makeHub(t, { mode: 'process', devices: ['m01', 'm03'], hostNames: ['m01', 'm03'], fake: {
    m01: { kind: 'mac', collector: { intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } },
    m03: { kind: 'windows', collector: { kind: 'windows', intervalMs: 20, procsIntervalMs: 60, slowEvery: 3 } },
  } });
  await waitFor(() => env.manager.getStatus('m01')?.status === 'online' && env.manager.getStatus('m03')?.status === 'online', { label: 'both online' });
  const stream = openStream(env);
  await stream.ready;
  const pids = [...new Set(env.spawn.calls.map((c) => c.child?.pid).filter(Number.isInteger))];
  assert.ok(pids.length >= 2, `real child processes were started (${pids.length})`);
  assert.ok(pids.some(alive), 'some are running now');
  const port = env.port;
  await env.hub.stop();
  await waitFor(() => pids.every((p) => !alive(p)), { label: 'every child process gone', timeoutMs: 4000 });
  assert.equal(env.spawn.live.size, 0);
  await waitFor(() => stream.closed, { label: 'stream closed' });
  // the port can be bound again
  await new Promise((resolveListen, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(port, '127.0.0.1', () => s.close(resolveListen));
  });
  await assert.rejects(() => call(env, { path: '/api/state' }), /ECONNREFUSED/);
  assert.throws(() => env.store.history({ deviceId: 'm01', series: [], from: 0, to: 1 }), /closed/i, 'the store is closed');
  assert.throws(() => env.config.setSettings({ retentionDays: 5 }), (e) => e instanceof ConfigFileError && e.kind === 'closed', 'the config is closed');
  await env.hub.stop();
});

// ---------------------------------------------------------------- development mode

test('development mode: the six default devices of both kinds, fake spawn, loopback only, only its own data folder written', async (t) => {
  const dir = tmp(t, 'fd-dev-');
  const out = [];
  const hub = await startHub({
    dev: true, port: 0, dataDir: dir, interfaces: () => ({ utun3: [{ address: '100.101.102.103', family: 'IPv4', internal: false }] }), out: (l) => out.push(l),
  });
  let stopped = false;
  t.after(async () => { if (!stopped) await hub.stop(); });
  assert.deepEqual(hub.addresses, ['127.0.0.1']);
  const env = { port: hub.port };
  assert.ok(out.some((l) => l.includes(`http://127.0.0.1:${hub.port}/`)));
  assert.ok(out.some((l) => /개발 모드/.test(l)));
  assert.ok(!out.some((l) => l.includes('100.101.102.103')));
  // never real ssh: the manager's spawn is the fake one
  assert.equal(typeof hub.manager.spawn.calls?.length, 'number', 'the fake spawn function');
  const state0 = (await call(env, { path: '/api/state' })).json;
  assert.deepEqual(state0.devices.map((d) => d.id), ['m01', 'm02', 'm03', 'win1', 'win2', 'win3']);
  assert.deepEqual(state0.urls, [`http://127.0.0.1:${hub.port}/`], 'the state names exactly the addresses being served');
  await waitFor(async () => {
    const s = (await call(env, { path: '/api/state' })).json;
    const by = Object.fromEntries(s.devices.map((d) => [d.id, d]));
    return by.m01.status === 'online' && by['win1'].status === 'online' && by['win3'].status === 'online' && by['win2'].status === 'unreachable' && by.m02.status === 'online';
  }, { label: 'fake devices online / the silent one unreachable', timeoutMs: 8000 });
  const s = (await call(env, { path: '/api/state' })).json;
  const by = Object.fromEntries(s.devices.map((d) => [d.id, d]));
  assert.equal(by.m02.local, true);
  assert.equal(by['win1'].kind, 'windows');
  assert.equal(by.m01.kind, 'mac');
  assert.equal(by['win2'].series, null, 'never answered: "아직 연결된 적 없음"');
  assert.ok(by['win3'].series.some((n) => n.includes('데이터 볼륨')), 'Korean volume names');
  await waitFor(async () => (await call(env, { path: '/api/state' })).json.devices.find((d) => d.id === 'm01').helper.state === 'installed', { label: 'fake helper installed on a fake mac', timeoutMs: 8000 });
  assert.ok(hub.manager.spawn.calls.every((c) => c.command === 'ssh' || c.role === 'local' || c.command.endsWith('/ssh')), 'only the fake handled every call');
  // everything written lies in the given data folder
  const files = readdirSync(dir).sort();
  for (const f of ['hub.log', 'settings.json', 'history.db', 'dev-homes', 'dev-helper']) assert.ok(files.includes(f), f);
  assert.ok(existsSync(join(dir, 'dev-homes', 'm01', '.fleet-dash', 'fleet-helper')), 'the fake mac received the fake helper in its own fake home');
  await hub.stop();
  stopped = true;
});

// ---------------------------------------------------------------- the real process

test('an unexpected error is written to the log, the hub closes its files and exits with 1', async (t) => {
  const dir = tmp(t, 'fd-crash-');
  const script = `import { main } from ${JSON.stringify(MAIN)}; await main(['--dev', '--port', '0', '--data-dir', ${JSON.stringify(dir)}]); setTimeout(() => { throw new Error('kaboom'); }, 150);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /예상하지 못한 문제로 본체를 끕니다/);
  assert.match(r.stderr, /kaboom/);
  const log = await readLog(join(dir, 'hub.log'));
  assert.ok(log.some((l) => l.event === 'uncaught_exception' && l.message.includes('kaboom')));
  assert.equal(log.at(-1).event, 'stop', 'the hub shut down in order');
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`node hub/main.js --dev: prints the addresses in Korean, serves state and events, ${signal} ends it with exit 0 and nothing left`, async (t) => {
    const dir = tmp(t, 'fd-proc-');
    const child = spawn(process.execPath, [MAIN, '--dev', '--port', '0', '--data-dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (alive(child.pid)) child.kill('SIGKILL'); });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const exited = new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
    const m = await waitFor(() => /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout), { label: 'the start-up line', timeoutMs: 15_000 });
    const port = Number(m[1]);
    await waitFor(() => stdout.includes('끄려면 Ctrl+C'), { label: 'the last start-up line' });
    assert.match(stdout, /fleet-dash 본체를 시작했습니다 \(개발 모드/);
    const state = await call({ port }, { path: '/api/state' });
    assert.equal(state.status, 200);
    assert.equal(state.json.devices.length, 6);
    const stream = openStream({ port });
    await stream.ready;
    await stream.waitEvent('sample');
    stream.close();
    const pid = child.pid;
    child.kill(signal);
    const { code } = await exited;
    assert.equal(code, 0, `exit code (stderr: ${stderr.slice(0, 300)})`);
    assert.match(stdout, /본체를 껐습니다/);
    assert.equal(alive(pid), false);
    await assert.rejects(() => call({ port }, { path: '/api/state' }), /ECONNREFUSED/);
    const last = (await readLog(join(dir, 'hub.log'))).at(-1);
    assert.equal(last.event, 'stop');
  });
}
