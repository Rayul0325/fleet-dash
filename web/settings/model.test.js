import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../app/store.js';
import { RULES } from './constants.js';
import { SELF_REMOVE_REASON, authGuidance, buildSettingsModel, describeRule, formatSustain, removalConsequences } from './model.js';

const NOW = 1_800_000_000_000;
const dev = (id, over = {}) => ({
  id, displayName: id, color: '#2f6fed', order: 0, kind: 'mac', local: false, status: 'online', statusReason: null,
  helper: { state: 'installed', reason: null, leftover: false }, series: ['cpu/total/usage'], lastSeenAt: NOW - 1000, spec: null, removedAt: null, ...over,
});
const rulesOf = (over = {}) => RULES.map((r) => ({ id: r.id, target: r.target, op: r.op, threshold: r.threshold, sustainSec: r.sustainSec, ...(over[r.id] ?? {}) }));
const stateOf = (over = {}) => initialState({
  loaded: true,
  isHubLocal: true,
  hubNow: NOW,
  devices: [
    dev('m01', { order: 0 }),
    dev('m02', { order: 1, local: true }),
    dev('win1', { order: 2, kind: 'windows', helper: { state: 'not_needed', reason: null, leftover: false } }),
  ],
  settings: { warningRules: rulesOf(), retentionDays: 30 },
  ...over,
});

test('rows come in the order of `order`, with the position and the neighbours that exist', () => {
  const s = stateOf({ devices: [dev('b', { order: 5 }), dev('a', { order: 1 }), dev('c', { order: 9 })] });
  const m = buildSettingsModel(s, { now: NOW });
  assert.deepEqual(m.devices.map((d) => d.id), ['a', 'b', 'c']);
  assert.deepEqual(m.devices.map((d) => d.position), [1, 2, 3]);
  assert.deepEqual(m.devices.map((d) => d.controls.move), [{ up: false, down: true }, { up: true, down: true }, { up: true, down: false }]);
});

test('a row carries colour, names, kind, status label with the reason, last response and helper state', () => {
  const s = stateOf({
    devices: [
      dev('m01', { order: 0, color: '#e0683c', displayName: '서재 맥' }),
      dev('win1', { order: 1, kind: 'windows', status: 'unreachable', lastSeenAt: NOW - 5 * 60_000, helper: { state: 'not_needed', reason: null, leftover: false } }),
      dev('win2', { order: 2, kind: 'unknown', status: 'connecting', series: null, lastSeenAt: null, helper: { state: 'pending', reason: null, leftover: false } }),
      dev('m03', { order: 3, status: 'auth_failed', statusReason: 'host_key_unknown', helper: { state: 'failed', reason: '컴파일러가 없습니다', leftover: true } }),
    ],
  });
  const [a, b, c, d] = buildSettingsModel(s, { now: NOW }).devices;
  assert.deepEqual([a.color, a.displayName, a.id, a.kindLabel, a.statusLabel, a.lastResponse], ['#e0683c', '서재 맥', 'm01', '맥', '연결됨', '지금 응답 중']);
  assert.deepEqual([b.kindLabel, b.statusLabel, b.lastResponse, b.away], ['윈도우', '응답 없음', '5분 전', true]);
  assert.deepEqual([c.statusLabel, c.lastResponse, c.helper.label], ['연결 중', '아직 연결된 적 없음', '설치 대기 중']);
  assert.deepEqual([d.statusLabel, d.bad, d.reasonCode, d.helper.label, d.helper.reason, d.helper.leftover], ['접속 거부', true, 'host_key_unknown', '설치 실패', '컴파일러가 없습니다', true]);
  assert.equal(a.helper.label, '설치됨');
  assert.equal(b.helper.label, '필요 없음');
});

test('the helper reason is shown only while the helper failed', () => {
  const s = stateOf({ devices: [dev('m01', { helper: { state: 'installed', reason: 'stale', leftover: false } })] });
  assert.equal(buildSettingsModel(s).devices[0].helper.reason, null);
});

test('hub machine: every row has its controls; reinstall only for a Mac; the hub itself cannot be removed, with a reason', () => {
  const m = buildSettingsModel(stateOf(), { now: NOW });
  assert.equal(m.readOnly, false);
  const [mac, self, win] = m.devices;
  assert.deepEqual(mac.controls, { rename: true, color: true, move: { up: false, down: true }, remove: { available: true, reason: null }, reinstall: true });
  assert.deepEqual(self.controls.remove, { available: false, reason: SELF_REMOVE_REASON });
  assert.equal(self.controls.reinstall, true);
  assert.equal(win.controls.reinstall, false);
  assert.equal(win.controls.remove.available, true);
  assert.notEqual(m.add, null);
  assert.ok(m.rules.every((r) => r.editable));
  assert.equal(m.retention.editable, true);
  assert.equal(m.notice, null);
});

test('READ-ONLY SWITCH: not on the hub machine there is no control of any kind, only the notice', () => {
  const m = buildSettingsModel(stateOf({ isHubLocal: false }), { now: NOW, urls: ['http://127.0.0.1:4780/', 'http://100.64.0.9:4780/'] });
  assert.equal(m.readOnly, true);
  assert.ok(m.devices.length === 3);
  for (const d of m.devices) assert.equal(d.controls, null, `${d.id} must have no controls`);
  assert.equal(m.add, null);
  assert.ok(m.rules.every((r) => r.editable === false));
  assert.equal(m.retention.editable, false);
  assert.ok(m.notice && m.notice.options.length >= 2);
  // the information itself is still there
  assert.equal(m.rules.length, 5);
  assert.equal(m.retention.days, 30);
  assert.equal(m.devices[0].statusLabel, '연결됨');
});

test('READ-ONLY SWITCH: a hub_only refusal turns the same screen read-only although the hint said hub-local', () => {
  const s = stateOf({ isHubLocal: true });
  assert.equal(buildSettingsModel(s).readOnly, false);
  const m = buildSettingsModel(s, { forcedReadOnly: true });
  assert.equal(m.readOnly, true);
  assert.equal(m.devices[0].controls, null);
  assert.equal(m.add, null);
  assert.ok(m.notice);
});

test('isHubLocal missing or not exactly true counts as not the hub machine', () => {
  for (const v of [false, undefined, null, 'true', 1]) {
    const s = stateOf();
    s.isHubLocal = v;
    assert.equal(buildSettingsModel(s).readOnly, true, String(v));
  }
});

test('add section: names the hub offers, removed ones marked, empty list flagged', () => {
  const ready = buildSettingsModel(stateOf(), { hostNames: { status: 'ready', names: [{ name: 'win2', removed: true }, { name: 'nas' }] } });
  assert.deepEqual(ready.add.names, [{ name: 'win2', removed: true }, { name: 'nas', removed: false }]);
  assert.equal(ready.add.empty, false);
  const empty = buildSettingsModel(stateOf(), { hostNames: { status: 'ready', names: [] } });
  assert.equal(empty.add.empty, true);
  const loading = buildSettingsModel(stateOf(), { hostNames: { status: 'loading', names: [] } });
  assert.equal(loading.add.empty, false);
});

test('rules: five, in contract order, with the saved values, defaults, and a sentence', () => {
  const s = stateOf({ settings: { warningRules: rulesOf({ 'gpu-temp': { threshold: 80, sustainSec: 90 } }), retentionDays: 45 } });
  const m = buildSettingsModel(s);
  assert.deepEqual(m.rules.map((r) => r.id), ['gpu-temp', 'sensor-temp', 'disk-full', 'ram-full', 'ssd-health']);
  assert.deepEqual(m.rules[0].current, { threshold: 80, sustainSec: 90 });
  assert.deepEqual(m.rules[0].defaults, { threshold: 85, sustainSec: 30 });
  assert.equal(m.rules[0].isDefault, false);
  assert.equal(m.rules[1].isDefault, true);
  assert.equal(m.rules[0].summary, '그래픽카드(GPU)의 온도가 80°C 이상인 상태가 1분 30초 동안 이어지면 경고합니다.');
  assert.equal(m.retention.days, 45);
});

test('a rule the state does not carry is shown as unknown and cannot be edited (never invented)', () => {
  const s = stateOf({ settings: { warningRules: rulesOf().slice(0, 3), retentionDays: 30 } });
  const m = buildSettingsModel(s);
  assert.equal(m.rules[3].current, null);
  assert.equal(m.rules[3].summary, null);
  assert.equal(m.rules[3].editable, false);
  assert.equal(m.rules[0].editable, true);
});

test('only threshold and sustain time are editable per rule: the model exposes no id/target/op to change', () => {
  const r = buildSettingsModel(stateOf()).rules[0];
  assert.equal(Object.hasOwn(r, 'target'), false);
  assert.equal(Object.hasOwn(r, 'op'), false);
  assert.deepEqual(Object.keys(r.current).sort(), ['sustainSec', 'threshold']);
});

test('describeRule wording for every rule, immediate and sustained', () => {
  const by = (id) => RULES.find((r) => r.id === id);
  assert.equal(describeRule(by('disk-full'), { threshold: 90, sustainSec: 0 }), '저장장치(볼륨) 중 하나라도 사용 비율이 90% 이상이 되면 바로 경고합니다.');
  assert.equal(describeRule(by('ram-full'), { threshold: 92, sustainSec: 60 }), '메모리(RAM) 사용 비율이 92% 이상인 상태가 1분 동안 이어지면 경고합니다.');
  assert.equal(describeRule(by('sensor-temp'), { threshold: 95, sustainSec: 30 }), '온도 센서 중 하나라도 95°C 이상인 상태가 30초 동안 이어지면 경고합니다.');
  assert.equal(describeRule(by('ssd-health'), { threshold: 0, sustainSec: 0 }), 'SSD 상태가 ‘정상’이 아니게 되면 바로 경고합니다.');
  assert.equal(describeRule(by('ssd-health'), { threshold: 1, sustainSec: 10 }), 'SSD 상태가 ‘주의’가 아닌 상태가 10초 동안 이어지면 경고합니다.');
});

test('formatSustain', () => {
  assert.deepEqual([0, 5, 59, 60, 90, 3600, 3661, 86400].map(formatSustain), ['0초', '5초', '59초', '1분', '1분 30초', '1시간', '1시간 1분 1초', '24시간']);
});

test('removal text says what happens: measuring stops, disappears, history kept and comes back, helper file', () => {
  const online = removalConsequences({ kind: 'mac', status: 'online' }, 30).join('\n');
  assert.match(online, /측정이 멈추고/);
  assert.match(online, /화면에서 바로 사라집니다/);
  assert.match(online, /보관 기간\(30일\)/);
  assert.match(online, /다시 추가하면 이름·색·기록이 그대로 돌아옵니다/);
  assert.match(online, /보조 프로그램 파일.*함께 지웁니다/);
  const offline = removalConsequences({ kind: 'mac', status: 'unreachable' }, 7).join('\n');
  assert.match(offline, /연결할 수 없어/);
  assert.match(offline, /남아 있다고 기록/);
  assert.match(offline, /보관 기간\(7일\)/);
  const win = removalConsequences({ kind: 'windows', status: 'online' }, 30).join('\n');
  assert.match(win, /설치된 파일이 없어서/);
  assert.doesNotMatch(win, /보조 프로그램 파일.*지웁니다/);
});

test('auth guidance: host key unknown carries the copyable ssh line, the others only words', () => {
  const g = authGuidance('win2', 'host_key_unknown');
  assert.equal(g.command, 'ssh win2');
  assert.match(g.text, /맥 스튜디오에서 이 기기에 한 번 직접 접속해 확인해 주세요/);
  assert.equal(authGuidance('win2', 'host_key_changed').command, null);
  assert.equal(authGuidance('win2', 'key_rejected').command, null);
  assert.equal(authGuidance('win2', null).command, null);
  assert.match(authGuidance('win2', 'host_key_changed').title, /신원/);
  assert.match(authGuidance('win2', 'key_rejected').title, /열쇠/);
  const row = buildSettingsModel(stateOf({ devices: [dev('win2', { status: 'auth_failed', statusReason: 'host_key_unknown' })] })).devices[0];
  assert.equal(row.guidance.command, 'ssh win2');
  const online = buildSettingsModel(stateOf()).devices[0];
  assert.equal(online.guidance, null);
});

test('addresses: loopback first, others after', () => {
  const m = buildSettingsModel(stateOf(), { urls: ['http://100.64.0.9:4780/', 'http://127.0.0.1:4780/'] });
  assert.deepEqual(m.addresses, [{ url: 'http://127.0.0.1:4780/', loopback: true }, { url: 'http://100.64.0.9:4780/', loopback: false }]);
});

test('markup in a name stays an ordinary string in the model (the view only ever sets text)', () => {
  const evil = '<img src=x onerror=window.__pwned=1>';
  const m = buildSettingsModel(stateOf({ devices: [dev('m01', { displayName: evil })] }));
  assert.equal(m.devices[0].displayName, evil);
});

test('does not mutate the state it was given', () => {
  const s = stateOf();
  const before = JSON.stringify(s);
  buildSettingsModel(s, { now: NOW, urls: ['http://127.0.0.1:1/'] });
  assert.equal(JSON.stringify(s), before);
});
