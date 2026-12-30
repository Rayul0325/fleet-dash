import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeDevice, overallPass } from './verdict.js';

const GB = 1024 ** 3;
const WIN_SPEC = { model: 'Fake PC', chip: 'Fake CPU', cores: 2, ramTotal: 64 * GB, gpus: [{ name: 'NVIDIA GeForce RTX 4090', memory: 24 * GB }], osName: 'Microsoft Windows 11', osVersion: '10.0', hostname: 'PC' };
const WIN_SERIES = ['cpu/total/usage', 'cpu/core0/usage', 'cpu/core1/usage', 'ram/main/used', 'ram/main/total', 'disk/C/used', 'disk/C/total', 'disk/all/readRate', 'disk/all/writeRate', 'net/Wi-Fi/rxRate', 'net/Wi-Fi/txRate', 'uptime/main/seconds', 'gpu/0/usage', 'gpu/0/temp', 'gpu/0/power', 'gpu/0/fan', 'vram/0/used', 'vram/0/total'];

/** An observation in which every announced name arrived in every round. */
function obsFor(id, series, { rounds = 20, onlineAt = 3000, failed = {}, procs = 3 } = {}) {
  const times = Array.from({ length: rounds }, (_, i) => 1_000_000 + i * 2000);
  const delivered = {};
  const last = {};
  for (const n of series) { delivered[n] = rounds; last[n] = 1; }
  return {
    id,
    statuses: [{ atMs: 0, status: 'connecting', statusReason: null }, { atMs: onlineAt, status: 'online', statusReason: null }],
    firstOnlineAtMs: onlineAt,
    sampleTimes: times,
    delivered, failed, last,
    procs: { count: procs, lastRows: { cpu: [{ name: 'node' }], ram: [], gpu: null }, keyProblems: [], nameProblems: [] },
  };
}

const stateFor = (over = {}) => ({ id: 'win1', kind: 'windows', status: 'online', statusReason: null, helper: { state: 'not_needed', reason: null, leftover: false }, series: WIN_SERIES, spec: WIN_SPEC, ...over });
const failing = (v) => v.checks.filter((c) => !c.ok && c.severity === 'fail').map((c) => c.id);
const judge = (over = {}, obs, state) => judgeDevice({ id: 'win1', obs: obs ?? obsFor('win1', WIN_SERIES), state: state ?? stateFor(), ...over });

test('verdict: a healthy Windows PC passes every check', () => {
  const v = judge();
  assert.deepEqual(failing(v), []);
  assert.equal(v.pass, true);
  assert.equal(v.onlineAtMs, 3000);
  assert.equal(v.samples.count, 20);
  assert.equal(v.samples.avgMs, 2000);
  assert.equal(v.samples.minMs, 2000);
  assert.equal(v.samples.maxMs, 2000);
});

test('verdict: online later than the limit fails only the online check', () => {
  const v = judge({}, obsFor('win1', WIN_SERIES, { onlineAt: 61_000 }));
  assert.deepEqual(failing(v), ['online']);
  assert.match(v.checks.find((c) => c.id === 'online').detail, /61\.0초 만에 연결됨 \(한도 60\.0초\)/);
  assert.equal(judge({ limits: { onlineLimitMs: 5000 } }).pass, true);
});

test('verdict: a missing expected value name is reported by name', () => {
  const series = WIN_SERIES.filter((n) => n !== 'gpu/0/fan');
  const v = judge({}, obsFor('win1', series), stateFor({ series }));
  assert.deepEqual(failing(v), ['series-missing']);
  assert.deepEqual(v.missing, ['gpu/0/fan']);
});

test('verdict: an unexpected extra value name fails and says the spec excludes it', () => {
  const series = [...WIN_SERIES, 'fan/0/rpm'];
  const v = judge({}, obsFor('win1', series), stateFor({ series }));
  assert.deepEqual(failing(v), ['series-unexpected']);
  assert.match(v.checks.find((c) => c.id === 'series-unexpected').detail, /fan\/0\/rpm.*명세가 이 기종에 없다고 한 것/);
});

test('verdict: a name announced but never delivered fails the delivered check', () => {
  const obs = obsFor('win1', WIN_SERIES);
  delete obs.delivered['net/Wi-Fi/txRate'];
  const v = judge({}, obs);
  assert.deepEqual(failing(v), ['delivered']);
  assert.deepEqual(v.announcedNeverDelivered, ['net/Wi-Fi/txRate']);
});

test('verdict: read failures - a one-off is a note in the detail, a persistent one fails', () => {
  const once = judge({}, obsFor('win1', WIN_SERIES, { failed: { 'gpu/0/temp': 1 } }));
  assert.equal(once.pass, true);
  assert.match(once.checks.find((c) => c.id === 'failed-reads').detail, /가끔 실패: gpu\/0\/temp 1\/20회/);
  const often = judge({}, obsFor('win1', WIN_SERIES, { failed: { 'gpu/0/temp': 12 } }));
  assert.deepEqual(failing(often), ['failed-reads']);
  assert.deepEqual(often.failedReads.persistent, ['gpu/0/temp']);
  const twice = judge({}, obsFor('win1', WIN_SERIES, { failed: { 'gpu/0/temp': 2 } }));
  assert.equal(twice.pass, true, 'two failures stay below the minimum count');
});

test('verdict: the interval check needs enough rounds and an average near 2 s', () => {
  const slow = obsFor('win1', WIN_SERIES, { rounds: 10 });
  slow.sampleTimes = slow.sampleTimes.map((t, i) => 1_000_000 + i * 5000);
  assert.deepEqual(failing(judge({}, slow)), ['samples']);
  assert.deepEqual(failing(judge({}, obsFor('win1', WIN_SERIES, { rounds: 3 }))), ['samples']);
});

test('verdict: a connection that dropped after going online fails the stay-online check', () => {
  const obs = obsFor('win1', WIN_SERIES);
  obs.statuses.push({ atMs: 40_000, status: 'unreachable', statusReason: null }, { atMs: 46_000, status: 'online', statusReason: null });
  const v = judge({}, obs);
  assert.deepEqual(failing(v), ['stayed-online']);
});

test('verdict: "connecting" and "online" in the same millisecond is a normal start, not a drop', () => {
  const obs = obsFor('win1', WIN_SERIES);
  const t = obs.firstOnlineAtMs;
  obs.statuses = [{ atMs: t, status: 'connecting', statusReason: null }, { atMs: t, status: 'online', statusReason: null }];
  assert.deepEqual(failing(judge({}, obs)), []);
});

test('verdict: process rows with a path or extra fields fail the procs check', () => {
  const obs = obsFor('win1', WIN_SERIES);
  obs.procs.nameProblems = ['/usr/bin/x: contains a path separator'];
  assert.deepEqual(failing(judge({}, obs)), ['procs']);
  const obs2 = obsFor('win1', WIN_SERIES);
  obs2.procs.keyProblems = ['cmdline'];
  assert.deepEqual(failing(judge({}, obs2)), ['procs']);
  assert.deepEqual(failing(judge({}, obsFor('win1', WIN_SERIES, { procs: 0 }))), ['procs']);
});

test('verdict: an unknown basic spec card field fails, an unknown model does not', () => {
  assert.deepEqual(failing(judge({}, undefined, stateFor({ spec: { ...WIN_SPEC, hostname: null } }))), ['spec-card']);
  const v = judge({}, undefined, stateFor({ spec: { ...WIN_SPEC, model: null } }));
  assert.equal(v.pass, true);
  assert.deepEqual(v.spec.unknown, ['model']);
});

test('verdict: dropped lines and values for unannounced names fail the clean-lines check', () => {
  assert.deepEqual(failing(judge({ diag: { badLines: 2, unlisted: 0, sessions: 1 } })), ['clean-lines']);
  assert.deepEqual(failing(judge({ diag: { badLines: 0, unlisted: 3, sessions: 1 } })), ['clean-lines']);
  assert.deepEqual(failing(judge({ diag: { badLines: 0, unlisted: 0, sessions: 1 } })), []);
});

test('verdict: the owner says the machine is a Mac but it reports Windows', () => {
  const v = judge({ id: 'm03' }, obsFor('m03', WIN_SERIES), stateFor({ id: 'm03' }));
  assert.ok(failing(v).includes('kind'));
});

// ---------------------------------------------------------------- devices that never came online

const neverOnline = (statuses) => ({ id: 'win2', statuses, firstOnlineAtMs: null, sampleTimes: [], delivered: {}, failed: {}, last: {}, procs: { count: 0, lastRows: null, keyProblems: [], nameProblems: [] } });
const downState = (over = {}) => ({ id: 'win2', kind: 'unknown', status: 'unreachable', statusReason: null, helper: { state: 'pending', reason: null, leftover: false }, series: null, spec: null, ...over });

test('verdict: the known-down device reported unreachable in time is a pass', () => {
  const v = judgeDevice({ id: 'win2', obs: neverOnline([{ atMs: 0, status: 'connecting', statusReason: null }, { atMs: 10_400, status: 'unreachable', statusReason: null }]), state: downState() });
  assert.equal(v.pass, true);
  assert.equal(v.unreachableAtMs, 10_400);
  assert.deepEqual(v.checks.map((c) => c.id), ['unreachable']);
});

test('verdict: the known-down device that took too long to be reported unreachable fails', () => {
  const v = judgeDevice({ id: 'win2', obs: neverOnline([{ atMs: 45_000, status: 'unreachable', statusReason: null }]), state: downState() });
  assert.equal(v.pass, false);
});

test('verdict: an authentication failure is a failure with its reason, also for the known-down device', () => {
  const v = judgeDevice({ id: 'win2', obs: neverOnline([{ atMs: 900, status: 'auth_failed', statusReason: 'key_rejected' }]), state: downState({ status: 'auth_failed', statusReason: 'key_rejected' }) });
  assert.equal(v.pass, false);
  assert.match(v.checks[0].detail, /접속이 거부되었습니다: key_rejected/);
});

test('verdict: a device that should answer but stayed unreachable fails with the connection manager diagnostic', () => {
  const v = judgeDevice({ id: 'win1', obs: neverOnline([{ atMs: 10_000, status: 'unreachable', statusReason: null }]), state: downState({ id: 'win1' }), diag: { detail: 'session ended (exit 255): ssh: connect to host x port 22: Operation timed out' } });
  assert.equal(v.pass, false);
  assert.match(v.checks[0].detail, /Operation timed out/);
});

test('verdict: the known-down device that is up after all is judged like any other device', () => {
  const state = stateFor({ id: 'win2' });
  const v = judgeDevice({ id: 'win2', obs: obsFor('win2', WIN_SERIES), state });
  assert.equal(v.pass, true);
  assert.ok(v.checks.length > 5);
});

test('verdict: a device the hub does not list fails', () => {
  const v = judgeDevice({ id: 'zz', obs: undefined, state: null });
  assert.equal(v.pass, false);
  assert.equal(v.checks[0].id, 'listed');
});

// ---------------------------------------------------------------- Macs

const MAC_SPEC = { model: 'MacBook Pro (Fake)', chip: 'Apple Fake', cores: 2, ramTotal: 32 * GB, gpus: [{ name: 'Apple Fake', memory: null }], osName: 'macOS', osVersion: '27', hostname: 'm' };
const MAC_SERIES = ['cpu/total/usage', 'cpu/total/load1', 'gpu/0/usage', 'vram/0/used', 'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/pressure', 'disk/all/readRate', 'disk/all/writeRate', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total', 'net/en0/rxRate', 'net/en0/txRate', 'battery/main/percent', 'battery/main/charging', 'battery/main/health', 'uptime/main/seconds', 'cpu/core0/usage', 'cpu/core1/usage', 'fan/0/rpm', 'temp/soc/celsius', 'power/system/watts', 'ssd/disk0/health'];
const macState = (over = {}) => ({ id: 'm01', kind: 'mac', status: 'online', statusReason: null, helper: { state: 'installed', reason: null, leftover: false }, series: MAC_SERIES, spec: MAC_SPEC, ...over });

test('verdict: a Mac with the helper installed passes, lists what the helper delivered and notes the cost', () => {
  const v = judgeDevice({ id: 'm01', obs: obsFor('m01', MAC_SERIES), state: macState(), cost: { steadyPct: 1.5, sincePct: 2, method: 'x' } });
  assert.equal(v.pass, true, JSON.stringify(failing(v)));
  assert.deepEqual(v.helper.delivered.fan, [{ name: 'fan/0/rpm', last: 1 }]);
  assert.equal(v.helper.delivered.cores.length, 2);
  assert.ok(v.optionalAbsent.includes('power/cpu/watts'));
  const cost = v.checks.find((c) => c.id === 'cost');
  assert.equal(cost.severity, 'note');
  assert.equal(cost.ok, true);
});

test('verdict: the cost line names the biggest consumers, small ones left out', () => {
  const v = judgeDevice({ id: 'm01', obs: obsFor('m01', MAC_SERIES), state: macState(), cost: { steadyPct: 4.2, sincePct: 4.5, method: 'x', byProcessPct: { perl: 1.2, 'perl (끝난 자식들)': 2.5, iostat: 0.4, 'fleet-helper': 0.1, sh: 0.01 } } });
  const detail = v.checks.find((c) => c.id === 'cost').detail;
  assert.match(detail, /\(perl \(끝난 자식들\) 2\.50%, perl 1\.20%, iostat 0\.40%, fleet-helper 0\.10%\)/);
  assert.doesNotMatch(detail, /sh 0/);
});

test('verdict: a cost above the 3 percent target is shown but does not fail the device', () => {
  const v = judgeDevice({ id: 'm01', obs: obsFor('m01', MAC_SERIES), state: macState(), cost: { steadyPct: 4.2, sincePct: 4.5, method: 'x' } });
  assert.equal(v.pass, true);
  const cost = v.checks.find((c) => c.id === 'cost');
  assert.equal(cost.ok, false);
  assert.match(cost.detail, /4\.20%.*목표 초과/);
});

test('verdict: a Mac whose helper failed fails the helper check and the helper values are no longer expected', () => {
  const series = MAC_SERIES.filter((n) => !/^(fan|temp|power|ssd)\//.test(n) && !/core/.test(n));
  const v = judgeDevice({ id: 'm01', obs: obsFor('m01', series), state: macState({ series, helper: { state: 'failed', reason: '컴파일 실패', leftover: false } }) });
  assert.deepEqual(failing(v), ['helper']);
});

test('verdict: a Mac with the helper installed but no fan value fails the missing check', () => {
  const series = MAC_SERIES.filter((n) => n !== 'fan/0/rpm');
  const v = judgeDevice({ id: 'm01', obs: obsFor('m01', series), state: macState({ series }) });
  assert.deepEqual(failing(v), ['series-missing']);
  assert.deepEqual(v.missing, ['fan/<n>/rpm (1개 이상)']);
});

// ---------------------------------------------------------------- overall

test('overallPass: needs every device and every side check, notes do not count', () => {
  const ok = { pass: true };
  const bad = { pass: false };
  assert.equal(overallPass([ok, ok], [{ ok: true }]), true);
  assert.equal(overallPass([ok, bad], []), false);
  assert.equal(overallPass([ok], [{ ok: false, severity: 'fail' }]), false);
  assert.equal(overallPass([ok], [{ ok: false, severity: 'note' }]), true);
});
