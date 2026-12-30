import { test } from 'node:test';
import assert from 'node:assert/strict';
import { specCardModel, UNKNOWN_TEXT } from './spec-model.js';

const GB = 1024 ** 3;
const NOW = 9_000_000;
const FULL = {
  model: 'MacBook Pro', chip: 'Apple M5 Max', cores: 18, ramTotal: 64 * GB,
  gpus: [{ name: 'Apple M5 Max GPU', memory: null }, { name: 'Discrete', memory: 16 * GB }],
  osName: 'macOS', osVersion: '27.3', hostname: 'm03.local',
};
const dev = (over = {}) => ({
  id: 'm03', displayName: 'm03', color: '#2f6fed', kind: 'mac', status: 'online', statusReason: null,
  series: ['uptime/main/seconds', 'battery/main/percent', 'battery/main/charging', 'battery/main/health', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total', 'disk/all/readRate'],
  lastSeenAt: NOW, spec: FULL, ...over,
});
const entry = (v, f = [], at = {}) => ({ ts: NOW, v, f, at });
const row = (m, key) => m.rows.find((r) => r.key === key);

test('every field of 6.3 is shown with its value', () => {
  const m = specCardModel(dev(), entry({}), NOW);
  assert.equal(row(m, 'model').text, 'MacBook Pro');
  assert.equal(row(m, 'chip').text, 'Apple M5 Max');
  assert.equal(row(m, 'cores').text, '18코어');
  assert.equal(row(m, 'ramTotal').text, '64.0 GB');
  assert.equal(row(m, 'os').text, 'macOS 27.3');
  assert.equal(row(m, 'hostname').text, 'm03.local');
  assert.equal(row(m, 'gpus').items.length, 2);
  assert.equal(row(m, 'gpus').items[0].text, `Apple M5 Max GPU · 메모리 ${UNKNOWN_TEXT}`);
  assert.equal(row(m, 'gpus').items[1].text, 'Discrete · 16.0 GB');
  assert.ok(m.rows.every((r) => !r.unknown));
  assert.deepEqual(m.rows.map((r) => r.key), ['model', 'chip', 'cores', 'ramTotal', 'gpus', 'os', 'hostname']);
});

test('unknown fields say 알 수 없음 (null, missing, empty, wrong type)', () => {
  const m = specCardModel(dev({ spec: { model: null, chip: '  ', cores: 'x', ramTotal: -1, gpus: null, osName: null, osVersion: null } }), entry({}), NOW);
  for (const r of m.rows) {
    assert.equal(r.unknown, true, r.key);
    assert.equal(r.text, UNKNOWN_TEXT, r.key);
  }
});

test('a spec of null (never connected) is all unknown and says the device never connected', () => {
  const m = specCardModel(dev({ spec: null, series: null, status: 'unreachable' }), undefined, NOW);
  assert.equal(m.neverConnected, true);
  assert.ok(m.rows.every((r) => r.unknown));
  assert.equal(m.battery, null, 'nothing is known, so no battery section is invented');
  assert.match(m.notice, /아직 연결된 적 없음/);
});

test('a half-known operating system shows what is known', () => {
  assert.equal(row(specCardModel(dev({ spec: { ...FULL, osVersion: null } }), entry({}), NOW), 'os').text, 'macOS');
  assert.equal(row(specCardModel(dev({ spec: { ...FULL, osName: null } }), entry({}), NOW), 'os').text, '27.3');
  const gpuNoName = specCardModel(dev({ spec: { ...FULL, gpus: [{ name: null, memory: 8 * GB }] } }), entry({}), NOW);
  assert.equal(row(gpuNoName, 'gpus').items[0].text, `GPU ${UNKNOWN_TEXT} · 8.00 GB`);
});

test('device-sent strings are carried as they are (markup stays text, a long name is not cut here)', () => {
  const markup = '<img src=x onerror=window.__pwned=5>';
  const long = 'L'.repeat(300);
  const m = specCardModel(dev({ spec: { ...FULL, model: markup, hostname: long, gpus: [{ name: markup, memory: null }] } }), entry({}), NOW);
  assert.equal(row(m, 'model').text, markup);
  assert.equal(row(m, 'hostname').text, long);
  assert.ok(row(m, 'gpus').items[0].text.startsWith(markup));
});

test('with a battery: charge, charging state and health; without one: no battery section at all', () => {
  const m = specCardModel(dev(), entry({ 'battery/main/percent': 87, 'battery/main/charging': 1, 'battery/main/health': 92 }), NOW);
  assert.deepEqual(m.battery.map((b) => b.key), ['percent', 'charging', 'health']);
  assert.equal(m.battery[0].line.text, '87%');
  assert.equal(m.battery[1].line.text, '충전 중');
  assert.equal(m.battery[2].line.text, '92%');
  const off = specCardModel(dev(), entry({ 'battery/main/percent': 40, 'battery/main/charging': 0, 'battery/main/health': 80 }), NOW);
  assert.equal(off.battery[1].line.text, '충전 안 함');

  const noBattery = specCardModel(dev({ series: ['uptime/main/seconds', 'cpu/total/usage'] }), entry({}), NOW);
  assert.equal(noBattery.battery, null);
});

test('a battery that lacks one value says 측정 불가 for that one; a failed read is dimmed with the mark; zero charge is zero', () => {
  const m = specCardModel(dev({ series: ['battery/main/percent', 'battery/main/charging'] }), entry({ 'battery/main/percent': 0, 'battery/main/charging': 1 }, ['battery/main/charging'], { 'battery/main/charging': NOW - 1000 }), NOW);
  assert.equal(m.battery[0].line.text, '0.0%', 'zero percent is shown as zero');
  assert.equal(m.battery[1].line.state, 'failed');
  assert.equal(m.battery[1].line.text, '충전 중');
  assert.equal(m.battery[1].line.dim, true);
  assert.match(m.battery[1].line.flag.text, /^읽기 실패/);
  assert.equal(m.battery[2].line.state, 'unsupported');
  assert.equal(m.battery[2].line.flag.text, '측정 불가');
  assert.equal(m.battery[2].line.text, '');
});

test('uptime: a value, a failed read, not measurable, still reading', () => {
  const ok = specCardModel(dev(), entry({ 'uptime/main/seconds': 3 * 86400 + 4 * 3600 }), NOW);
  assert.equal(ok.uptime.line.text, '3일 4시간째 켜져 있음');
  assert.equal(specCardModel(dev(), entry({ 'uptime/main/seconds': 0 }), NOW).uptime.line.text, '0초째 켜져 있음');
  assert.equal(specCardModel(dev(), undefined, NOW).uptime.line.state, 'pending');
  assert.equal(specCardModel(dev({ series: ['cpu/total/usage'] }), entry({}), NOW).uptime.line.state, 'unsupported');
  const failed = specCardModel(dev(), entry({ 'uptime/main/seconds': 100 }, ['uptime/main/seconds']), NOW);
  assert.equal(failed.uptime.line.state, 'failed');
  assert.equal(failed.uptime.line.dim, true);
});

test('a device that does not answer: the numbers are the last ones received, and the card says so', () => {
  const away = specCardModel(dev({ status: 'unreachable', lastSeenAt: NOW - 300_000 }), entry({ 'uptime/main/seconds': 50 }), NOW);
  assert.equal(away.stale, true);
  assert.match(away.notice, /응답 없음 · 마지막 응답 5분 전/);
  assert.equal(specCardModel(dev(), entry({}), NOW).stale, false);
  assert.equal(specCardModel(dev(), entry({}), NOW).notice, null);
});

test('storage devices and sizes come from the measured totals of the volumes', () => {
  const m = specCardModel(dev({ series: ['disk/Macintosh HD/total', 'disk/데이터/total', 'disk/all/readRate', 'disk/C/used'] }), entry({ 'disk/Macintosh HD/total': 500 * GB }), NOW);
  assert.deepEqual(m.storage.map((s) => s.name), ['Macintosh HD', '데이터']);
  assert.equal(m.storage[0].line.text, '500 GB');
  assert.equal(m.storage[1].line.state, 'failed', 'listed but not received: a failed read, not zero');
  assert.equal(specCardModel(dev({ series: ['cpu/total/usage'] }), entry({}), NOW).storage.length, 0);
});
