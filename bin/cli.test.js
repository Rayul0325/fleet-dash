// Unit tests of the command logic with a fake `fetch`: argument parsing, every command's output and
// error handling, hub-not-running, and the scripts behind start/stop/restart/uninstall.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT, parseArgs, resolvePort } from './cli.js';
import { DEFAULT_RULES, settingNames } from '../hub/contract.js';
import { displayWidth } from './text.js';
import { fakeFetch, hubError, reply, runFake, tempDir, writeScript } from './testkit.js';

const ESC = '\u001b';

/** A device record the way /api/state returns it. */
const dev = (id, o = {}) => ({
  id, displayName: id, color: '#2f6fed', order: 0, kind: 'mac', local: false, status: 'online', statusReason: null,
  helper: { state: 'installed', reason: null, leftover: false }, series: ['cpu/total/usage'], lastSeenAt: 1_000_000, spec: null,
  removedAt: null, ...o,
});

const settings = () => ({ warningRules: DEFAULT_RULES.map((r) => ({ ...r })), retentionDays: 30 });

const stateReply = (devices, o = {}) => reply(200, { devices, views: [], settings: settings(), warnings: [], latest: {}, isHubLocal: true, now: 1_000_000, ...o });

// ---------------------------------------------------------------- parsing

test('parseArgs: help forms', () => {
  assert.deepEqual(parseArgs([]), { kind: 'help' });
  assert.deepEqual(parseArgs(['help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['--help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['-h']), { kind: 'help' });
  assert.deepEqual(parseArgs(['device', '--help']), { kind: 'help' });
});

test('parseArgs: every documented command parses', () => {
  const cmd = (argv) => { const p = parseArgs(argv); assert.equal(p.kind, 'command', JSON.stringify(argv)); return p; };
  assert.equal(cmd(['status']).command, 'status');
  assert.equal(cmd(['device', 'list']).command, 'device-list');
  assert.deepEqual([cmd(['device', 'add', 'm03']).command, cmd(['device', 'add', 'm03']).args], ['device-add', ['m03']]);
  assert.deepEqual([cmd(['device', 'remove', 'm03']).command, cmd(['device', 'remove', 'm03']).args], ['device-remove', ['m03']]);
  assert.equal(cmd(['settings', 'get']).command, 'settings-get');
  const set = cmd(['settings', 'set', 'retentionDays', '7', '--yes']);
  assert.deepEqual([set.command, set.args, set.yes], ['settings-set', ['retentionDays', '7'], true]);
  assert.equal(cmd(['settings', 'set', 'retentionDays', '7']).yes, false);
});

test('parseArgs: --port anywhere, with space or equals sign', () => {
  assert.equal(parseArgs(['--port', '5000', 'status']).port, '5000');
  assert.equal(parseArgs(['status', '--port', '5000']).port, '5000');
  assert.equal(parseArgs(['status', '--port=5000']).port, '5000');
  assert.equal(parseArgs(['status']).port, null);
  assert.equal(parseArgs(['status', '--port']).kind, 'usage-error');
});

test('parseArgs: negative numbers are values, not options', () => {
  const p = parseArgs(['settings', 'set', 'rule.gpu-temp.threshold', '-5']);
  assert.equal(p.kind, 'command');
  assert.deepEqual(p.args, ['rule.gpu-temp.threshold', '-5']);
});

test('parseArgs: wrong usage is a usage error', () => {
  for (const argv of [
    ['frobnicate'], ['device'], ['device', 'list', 'x'], ['device', 'add'], ['device', 'add', 'a', 'b'], ['device', 'remove'],
    ['device', 'bogus'], ['settings'], ['settings', 'get', 'x'], ['settings', 'set', 'retentionDays'], ['settings', 'set', 'a', 'b', 'c'],
    ['status', 'extra'], ['status', '--bogus'], ['device', 'list', '--yes'], ['device', 'add', 'x', '--yes'],
  ]) {
    assert.equal(parseArgs(argv).kind, 'usage-error', JSON.stringify(argv));
  }
});

test('parseArgs: script commands keep everything after the command word unchanged', () => {
  assert.deepEqual(parseArgs(['start']), { kind: 'script', script: 'service', args: ['start'], port: null });
  assert.deepEqual(parseArgs(['stop', '--foo', 'bar', '--port', '9']), { kind: 'script', script: 'service', args: ['stop', '--foo', 'bar', '--port', '9'], port: null });
  assert.deepEqual(parseArgs(['restart']).args, ['restart']);
  assert.deepEqual(parseArgs(['uninstall']), { kind: 'script', script: 'uninstall', args: [], port: null });
  assert.deepEqual(parseArgs(['uninstall', '--purge-data']).args, ['--purge-data']);
  assert.equal(parseArgs(['--port', '5000', 'start']).port, '5000');
});

test('resolvePort: flag beats environment beats default; bad values are refused', () => {
  assert.deepEqual(resolvePort(null, {}), { port: 4780 });
  assert.deepEqual(resolvePort(null, { FLEET_DASH_PORT: '5001' }), { port: 5001 });
  assert.deepEqual(resolvePort('5002', { FLEET_DASH_PORT: '5001' }), { port: 5002 });
  assert.deepEqual(resolvePort(null, { FLEET_DASH_PORT: '' }), { port: 4780 });
  for (const bad of ['0', '65536', 'abc', '12.5', '-1', '']) assert.ok('error' in resolvePort(bad, {}), bad);
  assert.ok('error' in resolvePort(null, { FLEET_DASH_PORT: 'x' }));
});

test('help prints Korean usage on standard output and exits 0; wrong usage exits 2 and sends nothing', async () => {
  for (const argv of [[], ['help'], ['--help']]) {
    const r = await runFake(argv);
    assert.equal(r.status, EXIT.OK);
    assert.match(r.out, /사용법: fleet-dash/);
    assert.match(r.out, /종료 코드/);
    assert.equal(r.err, '');
  }
  const bad = await runFake(['frobnicate']); // runFake's fetch throws if it is called
  assert.equal(bad.status, EXIT.USAGE);
  assert.match(bad.err, /알 수 없는 명령입니다: frobnicate/);
  const badPort = await runFake(['status', '--port', 'abc']);
  assert.equal(badPort.status, EXIT.USAGE);
  assert.match(badPort.err, /포트 번호가 아닙니다/);
});

// ---------------------------------------------------------------- 127.0.0.1 only, port choice

test('every request goes to 127.0.0.1 on the chosen port (flag, then environment, then 4780)', async () => {
  const cases = [
    { argv: ['status'], env: {}, port: 4780 },
    { argv: ['status'], env: { FLEET_DASH_PORT: '5111' }, port: 5111 },
    { argv: ['status', '--port', '5222'], env: { FLEET_DASH_PORT: '5111' }, port: 5222 },
  ];
  for (const c of cases) {
    const { fetch, calls } = fakeFetch(() => stateReply([dev('m01')]));
    const r = await runFake(c.argv, { fetch, env: c.env });
    assert.equal(r.status, 0);
    assert.ok(calls.length >= 1);
    for (const call of calls) assert.ok(call.url.startsWith(`http://127.0.0.1:${c.port}/`), call.url);
  }
});

// ---------------------------------------------------------------- status / device list

test('status: one line per device with Korean labels, notes and the warning count', async () => {
  const devices = [
    dev('m01', { displayName: '맥 스튜디오', order: 1, local: true }),
    dev('win1', { displayName: '윈도우 PC', order: 2, kind: 'windows', status: 'unreachable', lastSeenAt: 1_000_000 - 7 * 60_000, helper: { state: 'not_needed', reason: null, leftover: false } }),
    dev('win2', { order: 3, status: 'unreachable', series: null, lastSeenAt: null, kind: 'unknown', helper: { state: 'pending', reason: null, leftover: false } }),
    dev('m03', { order: 4, status: 'auth_failed', statusReason: 'host_key_unknown', helper: { state: 'failed', reason: 'no_compiler', leftover: true } }),
    dev('lnx', { order: 5, kind: 'unsupported', status: 'unsupported', helper: { state: 'not_needed', reason: null, leftover: false } }),
    dev('new', { order: 6, status: 'connecting', series: null, lastSeenAt: null, kind: 'unknown', helper: { state: 'pending', reason: null, leftover: false } }),
  ];
  const warnings = [{ state: 'active' }, { state: 'unknown' }, { state: 'active' }];
  const { fetch, calls } = fakeFetch(() => stateReply(devices, { warnings }));
  const r = await runFake(['status', '--port', '4999'], { fetch });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /api/state']);
  assert.match(r.out, /본체: 실행 중 \(http:\/\/127\.0\.0\.1:4999\/\)/);
  assert.doesNotMatch(r.out, /화면을 여는 주소/, 'no address list when the hub reports none');
  const lines = r.out.split('\n');
  const row = (id) => lines.find((l) => new RegExp(`\\s${id}\\s`).test(l)) ?? assert.fail(`no row for ${id}\n${r.out}`);
  assert.match(row('m01'), /^맥 스튜디오\s+m01\s+연결됨\s+본체가 있는 컴퓨터 · 보조 프로그램 설치됨$/);
  assert.match(row('win1'), /^윈도우 PC\s+win1\s+응답 없음\s+마지막 응답 7분 전$/);
  assert.match(row('win2'), /win2\s+응답 없음\s+아직 연결된 적 없음$/); // kind unknown: no helper note
  assert.doesNotMatch(row('win2'), /마지막 응답/);
  assert.match(row('m03'), /m03\s+접속 거부\s+처음 보는 기기라 확인이 필요함 · 보조 프로그램 설치 실패 \(no_compiler\) · 기기에 보조 프로그램 파일이 남아 있음/);
  assert.match(row('lnx'), /lnx\s+지원하지 않는 종류\s*$/);
  assert.match(row('new'), /new\s+연결 중\s+아직 연결된 적 없음/);
  assert.match(r.out, /ssh m03/); // unknown host key: one line the owner can copy
  assert.match(r.out, /진행 중인 경고: 3개 \(그중 1개는 기기가 응답하지 않아 지금 확인할 수 없음\)/);
  assert.match(r.out, /기기 6대/);
});

test('status: lists every address the hub says it serves, cleaned, and says when it is this computer only', async () => {
  const both = fakeFetch(() => stateReply([], { urls: ['http://127.0.0.1:4999/', 'http://100.64.1.2:4999/'] }));
  const r = await runFake(['status', '--port', '4999'], { fetch: both.fetch });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /화면을 여는 주소:\n {4}http:\/\/127\.0\.0\.1:4999\/ {2}\(이 컴퓨터에서만\)\n {4}http:\/\/100\.64\.1\.2:4999\/ {2}\(테일스케일로 연결된 다른 기기에서\)\n/);
  assert.doesNotMatch(r.out, /테일스케일 주소가 없어/);
  const one = fakeFetch(() => stateReply([], { urls: ['http://127.0.0.1:4999/\u001b[31m', 7] }));
  const r1 = await runFake(['status', '--port', '4999'], { fetch: one.fetch });
  assert.equal(r1.status, 0, r1.err);
  assert.match(r1.out, /테일스케일 주소가 없어 이 컴퓨터에서만 열립니다/);
  assert.doesNotMatch(r1.out, /\u001b/);
});

test('status: table columns stay aligned with Korean names', async () => {
  const devices = [dev('a', { displayName: '맥 스튜디오', order: 1 }), dev('b', { displayName: 'ab', order: 2 }), dev('c', { displayName: '윈도우', order: 3 })];
  const { fetch } = fakeFetch(() => stateReply(devices));
  const r = await runFake(['status'], { fetch });
  const rows = r.out.split('\n').filter((l) => /^(이름|맥 스튜디오|ab|윈도우)\s/.test(l));
  assert.equal(rows.length, 4);
  const idCol = rows.map((l, i) => displayWidth(l.slice(0, l.indexOf(['ID', 'a', 'b', 'c'][i], l.search(/\s/)))));
  assert.equal(new Set(idCol).size, 1, `ID column starts: ${idCol}`);
});

test('status: no warnings, no devices', async () => {
  const { fetch } = fakeFetch(() => stateReply([]));
  const r = await runFake(['status'], { fetch });
  assert.equal(r.status, 0);
  assert.match(r.out, /등록된 기기가 없습니다/);
  assert.match(r.out, /진행 중인 경고: 0개/);
});

test('device names from the hub cannot rewrite the terminal', async () => {
  const hostile = `${ESC}[2J${ESC}]0;owned\u0007${ESC}[31mEVIL`;
  const devices = [dev('m01', { displayName: hostile, helper: { state: 'failed', reason: `${ESC}[1mx`, leftover: false } })];
  const { fetch } = fakeFetch(() => stateReply(devices));
  for (const argv of [['status'], ['device', 'list']]) {
    const r = await runFake(argv, { fetch });
    assert.equal(r.status, 0);
    assert.ok(!r.out.includes(ESC), `escape character survived in ${argv.join(' ')}`);
    assert.ok(!r.out.includes('\u0007'));
    assert.match(r.out, /EVIL/);
  }
});

test('hub error messages are cleaned too', async () => {
  const { fetch } = fakeFetch(() => hubError(409, 'duplicate', `${ESC}[2Jdoppelt`));
  const r = await runFake(['device', 'add', 'x'], { fetch });
  assert.ok(!r.err.includes(ESC));
  assert.match(r.err, /doppelt/);
});

test('device list: id, display name, kind and status in order', async () => {
  const devices = [
    dev('m03', { order: 2, displayName: '노트북' }),
    dev('win1', { order: 1, displayName: '윈도우 PC', kind: 'windows', status: 'unreachable' }),
    dev('x', { order: 3, kind: 'unsupported', status: 'unsupported' }),
    dev('y', { order: 4, kind: 'unknown', status: 'connecting' }),
  ];
  const { fetch } = fakeFetch(() => stateReply(devices));
  const r = await runFake(['device', 'list'], { fetch });
  assert.equal(r.status, 0);
  const lines = r.out.trimEnd().split('\n');
  assert.match(lines[0], /^ID\s+이름\s+종류\s+상태$/);
  assert.match(lines[1], /^win1\s+윈도우 PC\s+윈도우\s+응답 없음$/);
  assert.match(lines[2], /^m03\s+노트북\s+맥\s+연결됨$/);
  assert.match(lines[3], /^x\s+x\s+지원하지 않는 종류\s+지원하지 않는 종류$/);
  assert.match(lines[4], /^y\s+y\s+아직 모름\s+연결 중$/);
  assert.equal(lines.length, 5);
});

test('device list with no devices says so', async () => {
  const { fetch } = fakeFetch(() => stateReply([]));
  const r = await runFake(['device', 'list'], { fetch });
  assert.equal(r.status, 0);
  assert.match(r.out, /등록된 기기가 없습니다/);
});

// ---------------------------------------------------------------- device add / remove

test('device add: posts the id as JSON and explains what happens next', async () => {
  const { fetch, calls } = fakeFetch(() => reply(201, dev('m03')));
  const r = await runFake(['device', 'add', 'm03'], { fetch });
  assert.equal(r.status, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ['POST', '/api/devices', { id: 'm03' }]);
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.match(r.out, /'m03' 기기를 추가했습니다\. 본체가 곧 연결을 시작하며, 연결되지 않는 기기도 목록에 남아 '응답 없음'으로 표시됩니다\./);
});

test('device add: each documented error code shows the hub message and the code, exit 1', async () => {
  const cases = [
    ['invalid_name', 400, '기기 이름은 영문자·숫자로 시작하는 64자 이하여야 합니다.'],
    ['duplicate', 409, '이미 등록된 기기입니다.'],
    ['hub_only', 403, '이 작업은 본체가 있는 컴퓨터에서만 할 수 있습니다.'],
  ];
  for (const [code, status, message] of cases) {
    const { fetch } = fakeFetch(() => hubError(status, code, message));
    const r = await runFake(['device', 'add', 'x'], { fetch });
    assert.equal(r.status, EXIT.HUB_ERROR, code);
    assert.ok(r.err.includes(`오류: ${message}`), code);
    assert.ok(r.err.includes(`오류 코드: ${code}`), code);
    assert.equal(r.out, '', code);
  }
});

test('device add: unknown_host_name also lists the names that can be added, marking removed ones', async () => {
  const { fetch, calls } = fakeFetch((method, path) => {
    if (method === 'POST') return hubError(400, 'unknown_host_name', '본체의 SSH 설정에 없는 이름입니다.');
    if (path === '/api/host-names') return reply(200, [{ name: 'win1', removed: false }, { name: 'm03', removed: true }]);
    return undefined;
  });
  const r = await runFake(['device', 'add', 'nope'], { fetch });
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류: 본체의 SSH 설정에 없는 이름입니다\./);
  assert.match(r.err, /오류 코드: unknown_host_name/);
  assert.match(r.err, /추가할 수 있는 이름:\n {2}win1\n {2}m03 {2}\(전에 뺀 기기/);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /api/devices', 'GET /api/host-names']);
});

test('device add: unknown_host_name with nothing to add, or a failing host-names call, still exits 1', async () => {
  let names = reply(200, []);
  const { fetch } = fakeFetch((method) => (method === 'POST' ? hubError(400, 'unknown_host_name', '없는 이름') : names));
  let r = await runFake(['device', 'add', 'nope'], { fetch });
  assert.equal(r.status, 1);
  assert.match(r.err, /지금 추가할 수 있는 이름이 없습니다/);
  names = hubError(403, 'hub_only', '본체만');
  r = await runFake(['device', 'add', 'nope'], { fetch });
  assert.equal(r.status, 1);
  assert.match(r.err, /unknown_host_name/);
});

test('device remove: deletes, says the history is kept, and encodes the id in the path', async () => {
  const { fetch, calls } = fakeFetch(() => reply(200, dev('m03', { removedAt: 5 })));
  const r = await runFake(['device', 'remove', 'm03'], { fetch });
  assert.equal(r.status, 0);
  assert.deepEqual([calls[0].method, calls[0].path, calls[0].body], ['DELETE', '/api/devices/m03', undefined]);
  assert.match(r.out, /'m03' 기기를 목록에서 뺐습니다\. 지금까지의 기록은 보관 기간이 지날 때까지 남고/);
  const hostile = await fakeFetch(() => hubError(404, 'not_found', '없음'));
  await runFake(['device', 'remove', '../settings?x=1#y'], { fetch: hostile.fetch });
  assert.equal(hostile.calls[0].path, '/api/devices/..%2Fsettings%3Fx%3D1%23y');
});

test('device remove: cannot_remove_self and not_found show hub message and code', async () => {
  for (const [code, status, message] of [['cannot_remove_self', 409, '본체 자신은 뺄 수 없습니다.'], ['not_found', 404, '그런 기기가 없습니다.']]) {
    const { fetch } = fakeFetch(() => hubError(status, code, message));
    const r = await runFake(['device', 'remove', 'm02'], { fetch });
    assert.equal(r.status, EXIT.HUB_ERROR);
    assert.ok(r.err.includes(message) && r.err.includes(`오류 코드: ${code}`));
  }
});

// ---------------------------------------------------------------- settings

test('settings get: every setting name of the contract, with value and unit, one per line', async () => {
  const s = settings();
  s.retentionDays = 45;
  s.warningRules.find((r) => r.id === 'gpu-temp').threshold = 80.5;
  const { fetch } = fakeFetch(() => reply(200, { devices: [], views: [], settings: s, warnings: [], latest: {}, isHubLocal: true, now: 1 }));
  const r = await runFake(['settings', 'get'], { fetch });
  assert.equal(r.status, 0);
  const lines = r.out.trimEnd().split('\n');
  assert.equal(lines.length, settingNames().length + 1);
  for (const name of settingNames()) assert.ok(lines.some((l) => l.startsWith(`${name} `)), name);
  const line = (name) => lines.find((l) => l.startsWith(`${name} `));
  assert.match(line('retentionDays'), /^retentionDays\s+45 일\s+기록 보관 기간$/);
  assert.match(line('rule.gpu-temp.threshold'), /^rule\.gpu-temp\.threshold\s+80\.5 °C\s+GPU 온도 경고 기준$/);
  assert.match(line('rule.gpu-temp.sustainSec'), /^rule\.gpu-temp\.sustainSec\s+30 초\s+GPU 온도 경고 지속 시간$/);
  assert.match(line('rule.disk-full.threshold'), /^rule\.disk-full\.threshold\s+90 %\s/);
  assert.match(line('rule.ssd-health.threshold'), /^rule\.ssd-health\.threshold\s+0\s+SSD 상태 경고 기준$/);
});

test('settings set: a value that is not a number is refused before anything is sent', async () => {
  for (const bad of ['abc', '1e3', '0x10', '', '5 ', 'NaN', 'Infinity', '1,5']) {
    const r = await runFake(['settings', 'set', 'retentionDays', bad]); // fetch would throw
    assert.equal(r.status, EXIT.USAGE, JSON.stringify(bad));
    assert.match(r.err, /값은 숫자여야 합니다/);
  }
});

test('settings set: only the names of the contract are accepted', async () => {
  for (const name of ['retention', 'rule.nope.threshold', 'rule.gpu-temp.op', 'rule.gpu-temp', 'warningRules', '']) {
    const r = await runFake(['settings', 'set', name, '5']);
    assert.equal(r.status, EXIT.USAGE, name);
    assert.match(r.err, /알 수 없는 설정 이름입니다/);
    assert.match(r.err, /retentionDays, rule\.gpu-temp\.threshold/);
  }
});

test('settings set: rule values are sent as a rule patch, decimals and negatives allowed', async () => {
  const sent = [];
  const { fetch } = fakeFetch((method, path, body) => {
    sent.push(body);
    const s = settings();
    s.warningRules.find((r) => r.id === body.warningRules[0].id).threshold = body.warningRules[0].threshold ?? 85;
    return reply(200, s);
  });
  let r = await runFake(['settings', 'set', 'rule.gpu-temp.threshold', '82.5'], { fetch });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(sent[0], { warningRules: [{ id: 'gpu-temp', threshold: 82.5 }] });
  assert.match(r.out, /설정을 바꿨습니다: rule\.gpu-temp\.threshold = 82\.5 °C/);
  r = await runFake(['settings', 'set', 'rule.ram-full.sustainSec', '120'], { fetch });
  assert.deepEqual(sent[1], { warningRules: [{ id: 'ram-full', sustainSec: 120 }] });
  await runFake(['settings', 'set', 'rule.gpu-temp.threshold', '-5'], { fetch });
  assert.deepEqual(sent[2], { warningRules: [{ id: 'gpu-temp', threshold: -5 }] });
});

test('settings set: the hub keeps the last word on a value that is out of range', async () => {
  const { fetch } = fakeFetch(() => hubError(400, 'bad_request', '보관 기간은 1일 이상 365일 이하의 정수여야 합니다.'));
  const r = await runFake(['settings', 'set', 'retentionDays', '999'], { fetch });
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.match(r.err, /오류: 보관 기간은 1일 이상 365일 이하의 정수여야 합니다\./);
  assert.match(r.err, /오류 코드: bad_request/);
});

test('settings set retentionDays: raising needs no --yes and sends no confirmation', async () => {
  const { fetch, calls } = fakeFetch((m, p, body) => reply(200, { ...settings(), retentionDays: body.retentionDays }));
  const r = await runFake(['settings', 'set', 'retentionDays', '60'], { fetch });
  assert.equal(r.status, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { retentionDays: 60 });
  assert.match(r.out, /설정을 바꿨습니다: retentionDays = 60 일/);
});

const oldest = new Date(2026, 10, 1, 9, 5).getTime();
const shrinkHub = () => fakeFetch((m, p, body) => (body.confirmErase === true
  ? reply(200, { ...settings(), retentionDays: body.retentionDays })
  : hubError(409, 'confirm_required', '보관 기간을 7일로 줄이면 7일보다 오래된 기록 6개 기기분이 지워집니다. 계속하려면 확인이 필요합니다.', { olderThanDays: 7, deviceCount: 6, oldestTs: oldest })));

test('settings set retentionDays lower without --yes: shows what would be erased, changes nothing, exits 1', async () => {
  const { fetch, calls } = shrinkHub();
  const r = await runFake(['settings', 'set', 'retentionDays', '7'], { fetch });
  assert.equal(r.status, EXIT.HUB_ERROR);
  assert.equal(calls.length, 1);
  assert.ok(calls.every((c) => c.body.confirmErase === undefined), 'must not send a confirmation without --yes');
  assert.match(r.err, /7일보다 오래된 기록 6개 기기분이 지워집니다/);
  assert.match(r.err, /- 7일보다 오래된 기록/);
  assert.match(r.err, /- 해당하는 기기: 6개/);
  assert.match(r.err, /- 가장 오래된 기록: 2026-11-01 09:05 \(이 컴퓨터의 시간\)/);
  assert.match(r.err, /아무것도 바꾸지 않았습니다\. 정말 줄이려면 같은 명령 끝에 --yes/);
  assert.match(r.err, /오류 코드: confirm_required/);
  assert.equal(r.out, '');
});

test('settings set retentionDays lower with --yes: resends with the confirmation and succeeds', async () => {
  const { fetch, calls } = shrinkHub();
  const r = await runFake(['settings', 'set', 'retentionDays', '7', '--yes'], { fetch });
  assert.equal(r.status, 0, r.err);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { retentionDays: 7 });
  assert.deepEqual(calls[1].body, { retentionDays: 7, confirmErase: true });
  assert.match(r.err, /가장 오래된 기록: 2026-11-01 09:05/); // what is erased is still shown
  assert.match(r.out, /설정을 바꿨습니다: retentionDays = 7 일/);
});

test('settings set --yes on a value that needs no confirmation does not send one', async () => {
  const { fetch, calls } = fakeFetch((m, p, body) => reply(200, { ...settings(), retentionDays: body.retentionDays }));
  const r = await runFake(['settings', 'set', 'retentionDays', '90', '--yes'], { fetch });
  assert.equal(r.status, 0);
  assert.deepEqual(calls.map((c) => c.body), [{ retentionDays: 90 }]);
});

test('settings set retentionDays: a confirm_required with an empty range is still shown and still refused', async () => {
  const { fetch } = fakeFetch(() => hubError(409, 'confirm_required', '확인이 필요합니다.', { olderThanDays: 5, deviceCount: 0, oldestTs: null }));
  const r = await runFake(['settings', 'set', 'retentionDays', '5'], { fetch });
  assert.equal(r.status, 1);
  assert.match(r.err, /해당하는 기기: 0개/);
  assert.match(r.err, /가장 오래된 기록: 없음/);
});

// ---------------------------------------------------------------- hub not running, odd answers

test('hub not running (connection refused): Korean message, how to start, exit 3, for every hub command', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const { fetch } = fakeFetch(() => refused);
  for (const argv of [['status'], ['device', 'list'], ['device', 'add', 'x'], ['device', 'remove', 'x'], ['settings', 'get'], ['settings', 'set', 'retentionDays', '9']]) {
    const r = await runFake(argv, { fetch });
    assert.equal(r.status, EXIT.HUB_DOWN, argv.join(' '));
    assert.match(r.err, /본체가 켜져 있지 않습니다\. \(http:\/\/127\.0\.0\.1:4780 에 연결할 수 없었습니다\.\)/);
    assert.match(r.err, /fleet-dash start/);
    assert.equal(r.out, '');
  }
});

test('hub not answering in time: distinct message, same exit 3', async () => {
  const { fetch } = fakeFetch(() => new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  const r = await runFake(['status', '--port', '4700'], { fetch, timeoutMs: 3000 });
  assert.equal(r.status, EXIT.HUB_DOWN);
  assert.match(r.err, /본체가 제때 응답하지 않습니다\. \(http:\/\/127\.0\.0\.1:4700 에서 3초 안에 답이 없었습니다\.\)/);
});

test('the request really carries a timeout signal', async () => {
  let signal;
  const fetch = async (url, init) => { signal = init.signal; return new Response(JSON.stringify({ devices: [], settings: settings() }), { status: 200 }); };
  await runFake(['status'], { fetch });
  assert.ok(signal instanceof AbortSignal);
});

test('something that is not a hub on the port: exit 1, says so', async () => {
  for (const answer of [{ status: 200, json: '<html>hi</html>' }, { status: 502, json: 'Bad gateway' }, { status: 404, json: '{"nope":1}' }]) {
    const { fetch } = fakeFetch(() => answer);
    const r = await runFake(['status'], { fetch });
    assert.equal(r.status, EXIT.HUB_ERROR);
    assert.match(r.err, /fleet-dash 본체가 아닌 것이 응답했습니다/);
  }
  const { fetch } = fakeFetch(() => reply(200, { hello: 1 })); // JSON, but not a state
  assert.equal((await runFake(['device', 'list'], { fetch })).status, EXIT.HUB_ERROR);
});

// ---------------------------------------------------------------- start / stop / restart / uninstall

test('start and uninstall without their script: "아직 설치되지 않았습니다", where it looked, exit 4', async () => {
  const t = tempDir();
  try {
    for (const [argv, script] of [[['start'], 'service'], [['stop'], 'service'], [['restart'], 'service'], [['uninstall'], 'uninstall'], [['uninstall', '--purge-data'], 'uninstall']]) {
      const r = await runFake(argv, { repoRoot: t.dir });
      assert.equal(r.status, EXIT.NOT_INSTALLED, argv.join(' '));
      assert.ok(r.err.startsWith('아직 설치되지 않았습니다.'), r.err);
      assert.ok(r.err.includes(join(t.dir, 'scripts', script)), r.err);
      assert.equal(r.out, '');
    }
  } finally { t.cleanup(); }
});

test('a script that exists but is not executable counts as not installed', async () => {
  const t = tempDir();
  try {
    writeScript(t.dir, 'service', 'exit 0', 0o644);
    const r = await runFake(['start'], { repoRoot: t.dir });
    assert.equal(r.status, EXIT.NOT_INSTALLED);
    assert.match(r.err, /^아직 설치되지 않았습니다\./);
    assert.match(r.err, /실행할 수 있게 되어 있지 않습니다/);
  } finally { t.cleanup(); }
});

test('scripts/service receives the command word and the rest unchanged; its exit status is ours', async () => {
  const t = tempDir();
  try {
    const log = join(t.dir, 'args.log');
    writeScript(t.dir, 'service', `printf '%s\\n' "$@" > "${log}"\nexit "\${FAKE_EXIT:-0}"`);
    let r = await runFake(['start'], { repoRoot: t.dir, env: { ...process.env, FAKE_EXIT: '0' } });
    assert.equal(r.status, 0);
    assert.equal(readFileSync(log, 'utf8'), 'start\n');
    r = await runFake(['restart', '--foo', 'a b', '$(echo no)'], { repoRoot: t.dir, env: { ...process.env, FAKE_EXIT: '7' } });
    assert.equal(r.status, 7);
    assert.equal(readFileSync(log, 'utf8'), 'restart\n--foo\na b\n$(echo no)\n');
  } finally { t.cleanup(); }
});

test('scripts/uninstall receives only the arguments after the command word', async () => {
  const t = tempDir();
  try {
    const log = join(t.dir, 'args.log');
    writeScript(t.dir, 'uninstall', `printf 'n=%s\\n' "$#" > "${log}"\nfor a in "$@"; do printf '[%s]\\n' "$a" >> "${log}"; done\nexit 3`);
    const r = await runFake(['uninstall', '--purge-data'], { repoRoot: t.dir, env: { ...process.env } });
    assert.equal(r.status, 3);
    assert.equal(readFileSync(log, 'utf8'), 'n=1\n[--purge-data]\n');
  } finally { t.cleanup(); }
});

test('scripts are started with an argument array and inherited output, never through a shell', async () => {
  const t = tempDir();
  try {
    writeScript(t.dir, 'service', 'exit 0');
    const seen = [];
    const spawn = (cmd, args, opts) => {
      seen.push({ cmd, args, opts });
      const handlers = {};
      queueMicrotask(() => handlers.close?.(0, null));
      return { on: (ev, fn) => { handlers[ev] = fn; } };
    };
    const r = await runFake(['stop', 'x; rm -rf ~'], { repoRoot: t.dir, spawn, env: { A: '1' } });
    assert.equal(r.status, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, join(t.dir, 'scripts', 'service'));
    assert.deepEqual(seen[0].args, ['stop', 'x; rm -rf ~']);
    assert.equal(seen[0].opts.stdio, 'inherit');
    assert.equal(seen[0].opts.shell, undefined);
    assert.deepEqual(seen[0].opts.env, { A: '1' });
  } finally { t.cleanup(); }
});

test('a script killed by a signal exits 128 plus the signal number; a spawn error is "not installed"', async () => {
  const t = tempDir();
  try {
    writeScript(t.dir, 'service', 'exit 0');
    const make = (fire) => () => {
      const handlers = {};
      queueMicrotask(() => fire(handlers));
      return { on: (ev, fn) => { handlers[ev] = fn; } };
    };
    let r = await runFake(['stop'], { repoRoot: t.dir, spawn: make((h) => h.close(null, 'SIGTERM')) });
    assert.equal(r.status, 128 + 15);
    r = await runFake(['stop'], { repoRoot: t.dir, spawn: make((h) => h.error(new Error('spawn EACCES'))) });
    assert.equal(r.status, EXIT.NOT_INSTALLED);
    assert.match(r.err, /^아직 설치되지 않았습니다\./);
  } finally { t.cleanup(); }
});

test('--port before a script command reaches the script as FLEET_DASH_PORT', async () => {
  const t = tempDir();
  try {
    const out = join(t.dir, 'port.txt');
    writeScript(t.dir, 'service', `printf '%s' "$FLEET_DASH_PORT" > "${out}"`);
    const r = await runFake(['--port', '5123', 'start'], { repoRoot: t.dir, env: { ...process.env } });
    assert.equal(r.status, 0);
    assert.equal(readFileSync(out, 'utf8'), '5123');
    assert.ok(existsSync(out));
  } finally { t.cleanup(); }
});
