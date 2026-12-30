import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeWarning, durationText, markText, mergeFetched, mergeWarning, normalizeWarning, openByDevice, openSummary,
  peakInfo, periodSteps, reconcileOpen, rowModel, splitWarnings, tileMark, warningChip, MAX_PAST_ROWS, UNKNOWN_EXPLANATION,
} from './warnings-model.js';

const w = (over = {}) => ({
  id: 1, deviceId: 'm01', ruleId: 'disk-full', series: 'disk/Macintosh HD/usedPct', state: 'active',
  startedAt: 1_000_000, endedAt: null, peak: 93.4, ...over,
});
const ids = (list) => list.map((x) => x.id);

// ---------------------------------------------------------------- words

test('plain words for each of the five rules, from the rule id and the value name', () => {
  const table = [
    [{ ruleId: 'gpu-temp', series: 'gpu/0/temp' }, 'GPU 0 온도가 높습니다'],
    [{ ruleId: 'gpu-temp', series: 'gpu/1/temp' }, 'GPU 1 온도가 높습니다'],
    [{ ruleId: 'sensor-temp', series: 'temp/CPU die/celsius' }, '‘CPU die’ 센서의 온도가 높습니다'],
    [{ ruleId: 'disk-full', series: 'disk/Macintosh HD/usedPct' }, '‘Macintosh HD’ 저장 공간이 거의 찼습니다'],
    [{ ruleId: 'disk-full', series: 'disk/C/usedPct' }, '‘C’ 저장 공간이 거의 찼습니다'],
    [{ ruleId: 'ram-full', series: 'ram/main/usedPct' }, '메모리(RAM)가 거의 찼습니다'],
    [{ ruleId: 'ssd-health', series: 'ssd/disk0/health' }, 'SSD ‘disk0’ 상태가 정상이 아닙니다'],
  ];
  for (const [input, text] of table) assert.equal(describeWarning(input).title, text);
});

test('the wording depends on the rule: two rules on different values never share a sentence', () => {
  const titles = new Set([
    describeWarning({ ruleId: 'gpu-temp', series: 'gpu/0/temp' }).title,
    describeWarning({ ruleId: 'sensor-temp', series: 'temp/x/celsius' }).title,
    describeWarning({ ruleId: 'disk-full', series: 'disk/x/usedPct' }).title,
    describeWarning({ ruleId: 'ram-full', series: 'ram/main/usedPct' }).title,
    describeWarning({ ruleId: 'ssd-health', series: 'ssd/x/health' }).title,
  ]);
  assert.equal(titles.size, 5);
});

test('unusual names are put into the sentence as they are (markup, Korean, quotes, very long)', () => {
  const markup = '<img src=x onerror=window.__pwned=2>';
  assert.equal(describeWarning({ ruleId: 'disk-full', series: `disk/${markup}/usedPct` }).title, `‘${markup}’ 저장 공간이 거의 찼습니다`);
  assert.equal(describeWarning({ ruleId: 'disk-full', series: 'disk/데이터 볼륨/usedPct' }).title, '‘데이터 볼륨’ 저장 공간이 거의 찼습니다');
  assert.equal(describeWarning({ ruleId: 'sensor-temp', series: 'temp/"x" \'y\'/celsius' }).title, '‘"x" \'y\'’ 센서의 온도가 높습니다');
  const long = 'V'.repeat(500);
  assert.equal(describeWarning({ ruleId: 'disk-full', series: `disk/${long}/usedPct` }).target, long);
});

test('a value name that cannot be read, or a rule this screen does not know, still gets a sentence', () => {
  assert.equal(describeWarning({ ruleId: 'gpu-temp', series: 'nonsense' }).title, 'GPU 온도가 높습니다');
  assert.equal(describeWarning({ ruleId: 'disk-full', series: '' }).title, '저장 공간이 거의 찼습니다');
  assert.equal(describeWarning({ ruleId: 'new-rule', series: 'gpu/0/usage' }).title, '‘0’ 값이 기준을 넘었습니다');
  assert.equal(describeWarning({ ruleId: 'new-rule', series: 'bad' }).title, '기준을 넘은 값이 있습니다');
});

test('the peak comes with its unit; SSD health is shown as its state word', () => {
  assert.deepEqual(peakInfo(w({ peak: 93.4 })), { label: '최고', text: '93%' });
  assert.deepEqual(peakInfo(w({ ruleId: 'gpu-temp', series: 'gpu/0/temp', peak: 91.25 })), { label: '최고', text: '91.3℃' });
  assert.equal(peakInfo(w({ ruleId: 'gpu-temp', series: 'gpu/0/temp', peak: 0 })).text, '0.0℃', 'zero is a number, not missing');
  assert.equal(peakInfo(w({ ruleId: 'ssd-health', series: 'ssd/d/health', peak: 1 })).text, '주의');
  assert.equal(peakInfo(w({ ruleId: 'ssd-health', series: 'ssd/d/health', peak: 2 })).text, '고장');
  assert.equal(peakInfo(w({ ruleId: 'ssd-health', series: 'ssd/d/health', peak: 7 })).text, '알 수 없음');
  assert.equal(peakInfo(w({ peak: null })).text, '알 수 없음');
});

test('how long it lasted: still going, state unknown, or a finished duration', () => {
  const now = 1_000_000 + 5 * 60_000;
  assert.equal(durationText(w(), now), '진행 중 (5분째)');
  assert.equal(durationText(w(), 1_000_000 + 10_000), '진행 중');
  assert.equal(durationText(w({ state: 'unknown' }), now), '상태 모름');
  assert.equal(durationText(w({ state: 'cleared', endedAt: 1_000_000 + 125_000 }), now), '2분 지속');
  assert.equal(durationText(w({ state: 'cleared', endedAt: 1_000_000 + 400 }), now), '1초 미만 지속');
  assert.equal(durationText(w({ state: 'cleared', endedAt: null }), now), '해소됨');
});

test('an unknown warning explains itself; an active one does not', () => {
  const dev = { displayName: 'm01', color: '#123456' };
  const u = rowModel(w({ state: 'unknown' }), dev, 2_000_000);
  assert.equal(u.explanation, UNKNOWN_EXPLANATION);
  assert.match(u.explanation, /응답하지 않아/);
  assert.equal(rowModel(w(), dev, 2_000_000).explanation, null);
  assert.equal(u.stateLabel, '상태 모름');
  assert.equal(rowModel(w(), dev, 2_000_000).stateLabel, '진행 중');
});

test('a row of a device that is gone keeps the id as its name and says so', () => {
  const r = rowModel(w({ state: 'cleared', endedAt: 1_500_000 }), undefined, 2_000_000);
  assert.equal(r.removed, true);
  assert.equal(r.deviceName, 'm01');
  assert.equal(r.color, null);
  assert.ok(r.endText);
});

// ---------------------------------------------------------------- ordering and grouping

test('open warnings first (active, then unknown), then past ones newest first', () => {
  const list = [
    w({ id: 1, state: 'cleared', startedAt: 100, endedAt: 200 }),
    w({ id: 2, state: 'unknown', startedAt: 900 }),
    w({ id: 3, state: 'active', startedAt: 500 }),
    w({ id: 4, state: 'cleared', startedAt: 300, endedAt: 400 }),
    w({ id: 5, state: 'active', startedAt: 800 }),
    w({ id: 6, state: 'unknown', startedAt: 100 }),
  ];
  const { open, past } = splitWarnings(list, new Set(['m01']));
  assert.deepEqual(ids(open), [5, 3, 2, 6], 'active before unknown; newest start first inside each');
  assert.deepEqual(ids(past), [4, 1], 'cleared, newest first');
});

test('two warnings with the same start keep a stable order (larger id first)', () => {
  const list = [w({ id: 1, startedAt: 5 }), w({ id: 9, startedAt: 5 }), w({ id: 4, startedAt: 5 })];
  assert.deepEqual(ids(splitWarnings(list, new Set(['m01'])).open), [9, 4, 1]);
});

test('open warnings of a removed device are not listed as open; past ones stay', () => {
  const list = [
    w({ id: 1, deviceId: 'gone', state: 'active' }),
    w({ id: 2, deviceId: 'gone', state: 'unknown' }),
    w({ id: 3, deviceId: 'gone', state: 'cleared', endedAt: 9 }),
    w({ id: 4, deviceId: 'm01', state: 'active' }),
  ];
  const { open, past } = splitWarnings(list, new Set(['m01']));
  assert.deepEqual(ids(open), [4]);
  assert.deepEqual(ids(past), [3]);
});

test('the open count is active plus unknown, without removed devices (nothing for none: the caller shows no number)', () => {
  const list = [
    w({ id: 1, state: 'active' }), w({ id: 2, state: 'unknown' }), w({ id: 3, state: 'cleared', endedAt: 5 }),
    w({ id: 4, deviceId: 'gone', state: 'active' }), w({ id: 5, deviceId: 'gone', state: 'unknown' }),
    w({ id: 6, deviceId: 'm03', state: 'active' }),
  ];
  assert.deepEqual(openSummary(list, new Set(['m01', 'm03'])), { total: 3, active: 2, unknown: 1 });
  assert.deepEqual(openSummary(list, new Set(['m01'])), { total: 2, active: 1, unknown: 1 });
  assert.deepEqual(openSummary([], new Set(['m01'])), { total: 0, active: 0, unknown: 0 });
  assert.deepEqual(openSummary(list, new Set()), { total: 0, active: 0, unknown: 0 }, 'no device on screen yet: nothing counts');
  const per = openByDevice(list, new Set(['m01', 'm03']));
  assert.deepEqual(per.get('m01'), { total: 2, active: 1, unknown: 1 });
  assert.deepEqual(per.get('m03'), { total: 1, active: 1, unknown: 0 });
  assert.equal(per.has('gone'), false);
});

test('the number of drawn past rows is capped', () => {
  assert.ok(MAX_PAST_ROWS >= 50 && MAX_PAST_ROWS <= 1000);
});

// ---------------------------------------------------------------- which tile

test('the tile a warning belongs to follows the value it is about', () => {
  assert.equal(warningChip('gpu/0/temp'), 'gpu');
  assert.equal(warningChip('temp/CPU die/celsius'), 'temp');
  assert.equal(warningChip('disk/C/usedPct'), 'disk');
  assert.equal(warningChip('ram/main/usedPct'), 'ram');
  assert.equal(warningChip('ssd/disk0/health'), 'disk', 'SSD state is shown in the storage tile');
  assert.equal(warningChip('uptime/main/seconds'), null);
  assert.equal(warningChip('junk'), null);
});

test('tile marks: one device tile, a compare tile over the selected devices, none otherwise', () => {
  const list = [
    w({ id: 1, deviceId: 'a', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'active' }),
    w({ id: 2, deviceId: 'a', ruleId: 'gpu-temp', series: 'gpu/1/temp', state: 'unknown' }),
    w({ id: 3, deviceId: 'b', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'active' }),
    w({ id: 4, deviceId: 'a', ruleId: 'disk-full', series: 'disk/C/usedPct', state: 'cleared', endedAt: 3 }),
  ];
  const sel = new Set(['a', 'b']);
  assert.deepEqual(tileMark('a:gpu', list, sel), { total: 2, active: 1, unknown: 1 });
  assert.deepEqual(tileMark('b:gpu', list, sel), { total: 1, active: 1, unknown: 0 });
  assert.equal(tileMark('a:disk', list, sel), null, 'a cleared warning marks nothing');
  assert.equal(tileMark('a:ram', list, sel), null);
  assert.deepEqual(tileMark('*:gpu', list, sel), { total: 3, active: 2, unknown: 1 });
  assert.deepEqual(tileMark('*:gpu', list, new Set(['b'])), { total: 1, active: 1, unknown: 0 });
  assert.equal(tileMark('a:gpu', list, new Set(['b'])), null, 'a device that is not on screen');
  assert.equal(tileMark('nonsense', list, sel), null);
});

test('mark text: an unknown warning differs from an active one in words and in shape', () => {
  const active = markText({ active: 1, unknown: 0 });
  const unknown = markText({ active: 0, unknown: 1 });
  assert.equal(active.shape, 'active');
  assert.equal(unknown.shape, 'unknown');
  assert.notEqual(active.text, unknown.text);
  assert.equal(active.text, '경고');
  assert.equal(unknown.text, '상태 모름');
  assert.equal(markText({ active: 2, unknown: 0 }).text, '경고 2');
  assert.equal(markText({ active: 2, unknown: 1 }).text, '경고 3 · 상태 모름 1');
  assert.equal(markText({ active: 0, unknown: 2 }).text, '상태 모름 2');
  assert.match(markText({ active: 1, unknown: 1 }).title, /진행 중 1건, 상태 모름 1건/);
});

// ---------------------------------------------------------------- merging live events

test('a live event: a new warning appears, a peak grows, a state changes', () => {
  let list = [];
  list = mergeWarning(list, w({ id: 7, peak: 91 }));
  assert.deepEqual(ids(list), [7]);
  list = mergeWarning(list, w({ id: 7, peak: 95 }));
  assert.equal(list.length, 1);
  assert.equal(list[0].peak, 95);
  list = mergeWarning(list, w({ id: 7, peak: 95, state: 'unknown' }));
  assert.equal(list[0].state, 'unknown');
  list = mergeWarning(list, w({ id: 7, peak: 95, state: 'active' }));
  assert.equal(list[0].state, 'active', 'unknown returns to active when the device is back and the value is still high');
  list = mergeWarning(list, w({ id: 7, peak: 96, state: 'cleared', endedAt: 1_300_000 }));
  assert.equal(list[0].state, 'cleared');
  assert.equal(list[0].endedAt, 1_300_000);
  assert.equal(list[0].peak, 96);
});

test('a repeated event changes nothing (same array back); an event for a cleared warning cannot reopen it', () => {
  const cleared = w({ id: 7, state: 'cleared', endedAt: 5, peak: 96 });
  const list = [cleared];
  assert.equal(mergeWarning(list, { ...cleared }), list, 'duplicate ignored');
  assert.equal(mergeWarning(list, w({ id: 7, state: 'active', peak: 90 })), list, 'a late active event after cleared is ignored');
  const open = [w({ id: 8, peak: 91 })];
  assert.equal(mergeWarning(open, w({ id: 8, peak: 91 })), open);
});

test('a malformed event is ignored; numeric and string ids are both fine', () => {
  const list = [w({ id: 1 })];
  for (const bad of [null, 5, {}, { id: 2 }, w({ id: 2, state: 'weird' }), w({ id: 2, startedAt: 'x' }), w({ id: 2, deviceId: 3 })]) {
    assert.equal(mergeWarning(list, bad), list);
  }
  assert.equal(mergeWarning([], w({ id: 'abc' })).length, 1);
  assert.equal(normalizeWarning(w({ peak: undefined })).peak, null);
});

test('a fetched list: live changes made while it was loading win; older past warnings stay', () => {
  const live = [w({ id: 1, peak: 99 }), w({ id: 5, state: 'cleared', endedAt: 9 })];
  const fetched = [w({ id: 1, peak: 90 }), w({ id: 2, state: 'cleared', endedAt: 8 })];
  const merged = mergeFetched(live, fetched, new Set(['1']));
  assert.equal(merged.find((x) => x.id === 1).peak, 99, 'the live record is newer');
  assert.ok(merged.some((x) => x.id === 2), 'new past warning added');
  assert.ok(merged.some((x) => x.id === 5), 'older past warning of a previous fetch stays');
  const fresh = mergeFetched(live, fetched, new Set());
  assert.equal(fresh.find((x) => x.id === 1).peak, 90, 'nothing touched it: the fetched record is used');
});

test('a fetch drops an open warning it no longer lists (unless a live event touched it)', () => {
  const list = [w({ id: 1 }), w({ id: 2 })];
  const merged = mergeFetched(list, [w({ id: 2 })], new Set());
  assert.deepEqual(ids(merged), [2]);
  assert.deepEqual(ids(mergeFetched(list, [w({ id: 2 })], new Set(['1']))), [1, 2]);
});

test('a fetch never reopens a warning that is already cleared here', () => {
  const list = [w({ id: 1, state: 'cleared', endedAt: 5 })];
  const merged = mergeFetched(list, [w({ id: 1, state: 'active' })], new Set());
  assert.equal(merged[0].state, 'cleared');
  assert.equal(mergeFetched(list, [{ ...list[0] }], new Set()), list, 'nothing changed: same array');
});

test('after /api/state the open part agrees with the hub, past warnings stay, fresh live changes are kept', () => {
  const list = [w({ id: 1 }), w({ id: 2 }), w({ id: 3, state: 'cleared', endedAt: 4 })];
  const next = reconcileOpen(list, [w({ id: 2, peak: 97 }), w({ id: 9 })], new Set());
  assert.deepEqual(ids(next).sort(), [2, 3, 9]);
  assert.equal(next.find((x) => x.id === 2).peak, 97);
  const kept = reconcileOpen(list, [], new Set(['1']));
  assert.deepEqual(ids(kept).sort(), [1, 3], 'id 1 was changed by an event a moment ago: not dropped');
  assert.equal(reconcileOpen(list, [w({ id: 1 }), w({ id: 2 })], new Set()), list, 'same content: same array');
});

test('how far back the list reaches: a week first, then the whole retention', () => {
  assert.deepEqual(periodSteps(30), [7, 30]);
  assert.deepEqual(periodSteps(7), [7]);
  assert.deepEqual(periodSteps(3), [3]);
  assert.deepEqual(periodSteps(365), [7, 365]);
  assert.deepEqual(periodSteps(undefined), [7, 30]);
});
