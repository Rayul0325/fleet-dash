import test from 'node:test';
import assert from 'node:assert/strict';
import { clipWidth, displayWidth, padWidth, renderDeviceBlock, renderReport, renderSideChecks, renderSummaryTable, renderTable } from './render.js';

test('displayWidth: ASCII is 1 column, Hangul is 2, mixed text adds up', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('한글'), 4);
  assert.equal(displayWidth('m03 통과'), 3 + 1 + 4);
  assert.equal(displayWidth(''), 0);
  assert.equal(displayWidth('ａｂ'), 4); // full-width Latin letters
  assert.equal(displayWidth('é'), 1); // a combining accent takes no column
});

test('padWidth pads by display width, on either side', () => {
  assert.equal(padWidth('한글', 6), '한글  ');
  assert.equal(padWidth('ab', 5, 'right'), '   ab');
  assert.equal(padWidth('한글한글', 4), '한글한글'); // never cuts
});

test('clipWidth cuts to a display width and marks the cut', () => {
  assert.equal(clipWidth('abc', 10), 'abc');
  const clipped = clipWidth('가나다라마바사', 9);
  assert.ok(displayWidth(clipped) <= 9, clipped);
  assert.ok(clipped.endsWith('...'));
});

test('renderTable: every line has the same display width even with Korean cells', () => {
  const table = renderTable(['기기', '판정', 'n'], [['m01', '통과', '12'], ['win2', '응답 없음으로 잡힘', '0'], ['한글이름', '실패', '1234']], { align: ['left', 'left', 'right'] });
  const widths = new Set(table.split('\n').map((l) => displayWidth(l)));
  assert.equal(widths.size, 1, `line widths: ${[...widths].join(',')}\n${table}`);
  assert.ok(table.includes('응답 없음으로 잡힘'));
});

test('renderTable: an empty table still has a header', () => {
  const table = renderTable(['a', '가'], []);
  assert.equal(table.split('\n').length, 4);
});

const device = (over = {}) => ({
  id: 'm01', owner: 'MacBook', expectedKind: 'mac', mayBeDown: false, finalStatus: 'online', statusReason: null, kind: 'mac',
  onlineAtMs: 3200, unreachableAtMs: null, timeline: [], samples: { count: 40, avgMs: 2010, minMs: 1900, maxMs: 2600 },
  series: ['cpu/total/usage'], conditions: { battery: true }, missing: [], unexpected: [], excludedBySpec: [], optionalAbsent: [],
  announcedNeverDelivered: [], failedReads: { names: {}, persistent: [] },
  helper: { state: 'installed', reason: null, delivered: { fan: [{ name: 'fan/0/rpm', last: 2400.4 }], temp: [], power: [], ssd: [], cores: [{ name: 'cpu/core0/usage', last: 1 }] } },
  procs: { arrived: 3, namesOnly: true, issues: [], sample: { cpu: [{ name: 'node' }], ram: [{ name: 'Safari' }], gpu: null } },
  spec: { values: { model: 'MacBook', chip: 'Apple M1 Max', cores: 10, ramTotal: 34359738368, gpus: [{ name: 'Apple M1 Max' }], osName: 'macOS', osVersion: '27.3', hostname: 'h' }, unknown: [], requiredUnknown: [] },
  diag: null, cost: { method: '측정 방법', steadyPct: 1.234, sincePct: 1.5 },
  checks: [
    { id: 'online', label: '연결됨', ok: true, severity: 'fail', detail: '3.2초 만에 연결됨.' },
    { id: 'cost', label: '수집기 부담', ok: true, severity: 'note', detail: '한 코어의 1.23%.' },
  ],
  pass: true,
  ...over,
});

test('renderSummaryTable: one aligned row per device with the Korean verdict', () => {
  const rows = [device(), device({ id: 'win2', kind: null, finalStatus: 'unreachable', onlineAtMs: null, unreachableAtMs: 10400, samples: { count: 0, avgMs: null, minMs: null, maxMs: null }, helper: null, cost: null, pass: true }), device({ id: 'win1', kind: 'windows', pass: false, helper: null, cost: null })];
  const table = renderSummaryTable(rows);
  const lines = table.split('\n');
  assert.equal(new Set(lines.map((l) => displayWidth(l))).size, 1, table);
  assert.ok(lines.some((l) => l.includes('win2') && l.includes('응답 없음') && l.includes('10.4초(응답 없음)')));
  assert.ok(lines.some((l) => l.includes('win1') && l.includes('실패')));
  assert.ok(lines.some((l) => l.includes('m01') && l.includes('통과') && l.includes('1.23%') && l.includes('2.01 / 1.90 / 2.60')));
});

test('renderDeviceBlock: failing checks are marked, notes are labelled, helper values listed', () => {
  const block = renderDeviceBlock(device({
    pass: false,
    checks: [{ id: 'series-missing', label: '기대하는 값 이름이 모두 있음', ok: false, severity: 'fail', detail: '빠진 값 이름: fan/<n>/rpm.' }, { id: 'cost', label: '수집기 부담', ok: false, severity: 'note', detail: '목표 초과.' }],
  }));
  assert.match(block, /^\[실패\] m01 - MacBook/);
  assert.match(block, /> 실패 {2}기대하는 값 이름이 모두 있음: 빠진 값 이름: fan\/<n>\/rpm\./);
  assert.match(block, /> 주의 {2}수집기 부담: 목표 초과\./);
  assert.match(block, /팬: fan\/0\/rpm=2400\.4/);
  assert.match(block, /코어별 CPU: 1개/);
  assert.match(block, /알 수 없는 항목: 없음/);
});

test('renderReport: title, five sections and the overall line', () => {
  const result = { startedAtText: '2026. 12. 5. 오후 3:04:05', watchSeconds: 90, devices: [device(), device({ id: 'win1', pass: false })], windowsChecks: [{ ok: true, device: 'win1', label: 'TEMP', detail: '같음' }], macChecks: [{ ok: false, device: 'm01', label: '폴더', detail: '다름' }], stopChecks: [], pass: false };
  const text = renderReport(result);
  for (const heading of ['1) 기기별 판정표', '2) 기기별 자세한 내용', '3) 윈도우 기기에 아무것도 쓰지 않았는지', '4) 맥에는 보조 프로그램 폴더만', '5) 점검용 본체가 내려간 뒤']) assert.ok(text.includes(heading), heading);
  assert.match(text, /종합: 실패 - 문제가 있는 기기: win1 \/ 문제가 있는 부가 점검 1건/);
  assert.match(renderReport({ ...result, devices: [device()], macChecks: [], pass: true }), /종합: 통과/);
});

test('renderSideChecks: a note that is not ok is labelled as a caution, never as a failure', () => {
  const text = renderSideChecks([{ ok: false, severity: 'note', device: 'm01', label: 'x', detail: 'y' }, { ok: true, severity: 'fail', device: 'm01', label: 'z', detail: 'w' }]);
  assert.match(text, /> 주의 {2}m01 - x: y/);
  assert.doesNotMatch(text, /실패/);
  assert.match(text, / {3}통과 {2}m01 - z: w/);
});

test('renderReport: the count of problem side checks leaves notes out', () => {
  const result = { startedAtText: 't', watchSeconds: 1, devices: [device({ pass: false })], windowsChecks: [{ ok: false, severity: 'note', device: 'a', label: 'n', detail: 'd' }], macChecks: [{ ok: false, severity: 'fail', device: 'b', label: 'f', detail: 'd' }], stopChecks: [], pass: false };
  assert.match(renderReport(result), /문제가 있는 부가 점검 1건/);
  assert.doesNotMatch(renderReport({ ...result, macChecks: [] }), /부가 점검/);
});

test('renderSideChecks: empty list and marked failures', () => {
  assert.equal(renderSideChecks([]), '  (없음)');
  assert.match(renderSideChecks([{ ok: false, device: 'm01', label: 'x', detail: 'y' }]), /> 실패 {2}m01 - x: y/);
});
