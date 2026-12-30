import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanName, definitionOf, deviceOfKey, formsForSave, isDirty, isRemovedDeviceKey, layoutForSave, nameProblem,
  reconcileRemote, sameDefinition, screenToViewBody, selectionMatches, startupDecision, viewSummary, viewToScreen, visibleTiles,
} from './model.js';
import { defaultSelection } from '../app/selection.js';
import { overlaps, readingOrder } from '../app/layout.js';

const devs = (...ids) => ids.map((id, i) => ({ id, order: i + 1 }));
const sel = (over = {}) => ({ ...defaultSelection(), ...over });
const view = (over = {}) => ({
  id: 'v1', name: '작업용', deviceIds: 'all', chips: ['cpu', 'gpu'], mode: 'by-device', range: 'live', forms: {}, updatedAt: 100, ...over,
});
const box = (x, y, w, h) => ({ x, y, w, h });

// ---------------------------------------------------------------- names

test('names: surrounding white space is trimmed, an empty name is the only local complaint', () => {
  assert.equal(cleanName('  작업용 \n'), '작업용');
  assert.equal(nameProblem('   '), '이름을 입력해 주세요.');
  assert.equal(nameProblem(''), '이름을 입력해 주세요.');
  assert.equal(nameProblem('a'.repeat(300)), null, 'the length is judged by the hub');
  assert.equal(nameProblem(' x '), null);
});

test('tile key helpers', () => {
  assert.equal(deviceOfKey('m01:cpu'), 'm01');
  assert.equal(deviceOfKey('*:net:rx'), '*');
  const known = new Set(['m01']);
  assert.equal(isRemovedDeviceKey('win1:cpu', known), true);
  assert.equal(isRemovedDeviceKey('m01:cpu', known), false);
  assert.equal(isRemovedDeviceKey('*:cpu', known), false, 'compare tiles belong to no device');
});

// ---------------------------------------------------------------- view -> screen

test('viewToScreen: devices "all", forms and no layout', () => {
  const s = viewToScreen(view({ forms: { 'a:cpu': 'meter' } }));
  assert.deepEqual(s.selection, { deviceIds: 'all', chips: ['cpu', 'gpu'], mode: 'by-device', range: 'live', viewId: 'v1' });
  assert.deepEqual(s.forms, { 'a:cpu': 'meter' });
  assert.equal(s.layout, null, 'a view without a hand-made layout follows the automatic one');
});

test('viewToScreen: a device list, a hand-made layout, canonical chip order, copies not aliases', () => {
  const v = view({ deviceIds: ['b', 'a'], chips: ['ram', 'cpu'], mode: 'compare', range: '1h', layout: { '*:cpu': box(0, 0, 6, 4) } });
  const s = viewToScreen(v);
  assert.deepEqual(s.selection.deviceIds, ['b', 'a']);
  assert.deepEqual(s.selection.chips, ['cpu', 'ram']);
  assert.equal(s.selection.mode, 'compare');
  assert.deepEqual(s.layout, { '*:cpu': box(0, 0, 6, 4) });
  s.layout['*:cpu'].x = 5;
  s.forms.z = 'line';
  assert.equal(v.layout['*:cpu'].x, 0, 'the stored view is never touched by the screen');
  assert.deepEqual(v.forms, {});
});

test('viewToScreen: a range longer than the retention becomes the longest allowed one', () => {
  assert.equal(viewToScreen(view({ range: '30d' }), { retentionDays: 7 }).selection.range, '7d');
  assert.equal(viewToScreen(view({ range: '30d' }), { retentionDays: 30 }).selection.range, '30d');
});

// ---------------------------------------------------------------- screen -> view

test('screenToViewBody: "all" devices, forms of tiles on screen, no layout key without a hand-made layout', () => {
  const body = screenToViewBody({
    name: '  뷰 ', selection: sel({ chips: ['cpu', 'ram'] }), forms: { 'a:cpu': 'number', 'zzz:gpu': 'line', 'a:gpu': 'meter' }, layout: null, devices: devs('a', 'b'),
  });
  assert.equal(body.name, '뷰');
  assert.equal(body.deviceIds, 'all');
  assert.deepEqual(body.chips, ['cpu', 'ram']);
  assert.deepEqual(body.forms, { 'a:cpu': 'number', 'zzz:gpu': 'line' }, 'a:gpu is a tile of an existing device that is not on screen: not stored; zzz is a removed device: kept');
  assert.ok(!('layout' in body), 'layout absent');
});

test('screenToViewBody: a device list stays a list; the layout carries every tile on screen (new tiles at the end)', () => {
  const body = screenToViewBody({
    name: 'x', selection: sel({ deviceIds: ['a'], chips: ['cpu', 'gpu'] }), forms: {}, devices: devs('a', 'b'),
    layout: { 'a:cpu': box(6, 0, 6, 4) },
  });
  assert.deepEqual(body.deviceIds, ['a']);
  assert.deepEqual(body.layout['a:cpu'], box(6, 0, 6, 4));
  assert.ok(body.layout['a:gpu'], 'a tile that had no box gets the one it has on screen');
  assert.ok(body.layout['a:gpu'].y >= 4, 'appended below the hand-made tile');
});

test('forms and layout of removed devices survive a save: layout entries (mutation-checked: keep)', () => {
  const known = new Set(['a']);
  const tiles = [{ key: 'a:cpu', ...box(0, 0, 6, 4) }];
  const out = layoutForSave({ tiles, layout: { 'a:cpu': box(0, 0, 6, 4), 'gone:cpu': box(6, 0, 6, 4) }, knownDeviceIds: known });
  assert.deepEqual(out['gone:cpu'], box(6, 0, 6, 4), 'the hidden tile of the removed device is still in the stored definition');
  assert.deepEqual(Object.keys(out).sort(), ['a:cpu', 'gone:cpu']);
});

test('forms and layout of removed devices survive a save: forms (mutation-checked: keep)', () => {
  const known = new Set(['a']);
  const out = formsForSave({ forms: { 'a:cpu': 'line', 'gone:cpu': 'number', 'a:ram': 'meter' }, tiles: [{ key: 'a:cpu' }], knownDeviceIds: known });
  assert.deepEqual(out, { 'a:cpu': 'line', 'gone:cpu': 'number' }, 'a:ram is an existing device that is not on screen: dropped; gone: kept');
});

test('a kept entry that would overlap a tile on screen moves below everything (the saved layout never overlaps)', () => {
  const known = new Set(['a']);
  const tiles = [{ key: 'a:cpu', ...box(0, 0, 6, 4) }, { key: 'a:gpu', ...box(6, 0, 6, 4) }];
  const out = layoutForSave({
    tiles, layout: { 'gone:cpu': box(0, 0, 6, 4), 'gone:gpu': box(0, 4, 6, 4), 'gone:ram': box(0, 20, 6, 4) }, knownDeviceIds: known,
  });
  assert.deepEqual(out['gone:ram'], box(0, 20, 6, 4), 'a free spot is kept');
  assert.deepEqual(out['gone:cpu'], box(0, 4, 6, 4), 'an occupied spot moves under the lowest tile on screen');
  assert.deepEqual(out['gone:gpu'], box(0, 8, 6, 4), 'and a kept entry that now collides with a moved one moves too');
  const all = Object.values(out);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) assert.ok(!overlaps(all[i], all[j]));
});

test('invalid entries of removed devices are not carried along', () => {
  const out = layoutForSave({ tiles: [], layout: { 'gone:cpu': { x: 20, y: 0, w: 6, h: 4 } }, knownDeviceIds: new Set() });
  assert.deepEqual(out, {});
});

test('screenToViewBody with every selected device removed still keeps their entries', () => {
  const body = screenToViewBody({
    name: 'x', selection: sel({ deviceIds: ['gone'], chips: ['cpu'] }), forms: { 'gone:cpu': 'number' },
    layout: { 'gone:cpu': box(0, 0, 12, 4) }, devices: devs('a'),
  });
  assert.deepEqual(body.deviceIds, ['gone']);
  assert.deepEqual(body.layout, { 'gone:cpu': box(0, 0, 12, 4) });
  assert.deepEqual(body.forms, { 'gone:cpu': 'number' });
});

test('the process list form is never written into a view; only the four forms are', () => {
  const out = formsForSave({ forms: { 'a:procs': 'list', 'a:cpu': 'cores' }, tiles: [{ key: 'a:procs' }, { key: 'a:cpu' }], knownDeviceIds: new Set(['a']) });
  assert.deepEqual(out, { 'a:cpu': 'cores' });
});

test('round trip: a view opened and saved unchanged gives the same definition', () => {
  const devices = devs('a', 'b');
  const v = view({
    deviceIds: ['a', 'b'], chips: ['cpu', 'ram'], forms: { 'a:cpu': 'number' },
    layout: { 'a:cpu': box(0, 0, 4, 3), 'a:ram': box(4, 0, 4, 3), 'b:cpu': box(8, 0, 4, 3), 'b:ram': box(0, 3, 4, 3) },
  });
  const s = viewToScreen(v);
  const body = screenToViewBody({ name: v.name, selection: s.selection, forms: s.forms, layout: s.layout, devices });
  assert.deepEqual(body, definitionOf(v));
  assert.equal(isDirty(v, s, devices), false);
});

// ---------------------------------------------------------------- unsaved changes

const devices3 = devs('a', 'b', 'c');
const open = (v) => viewToScreen(v);

test('dirty: a freshly opened view is clean', () => {
  assert.equal(isDirty(view(), open(view()), devices3), false);
  assert.equal(isDirty(null, open(view()), devices3), false, 'no open view: nothing to be dirty against');
});

test('dirty: a changed chip, mode, range or device choice is a change', () => {
  const v = view();
  const base = open(v);
  assert.equal(isDirty(v, { ...base, selection: { ...base.selection, chips: ['cpu'] } }, devices3), true);
  assert.equal(isDirty(v, { ...base, selection: { ...base.selection, mode: 'compare' } }, devices3), true);
  assert.equal(isDirty(v, { ...base, selection: { ...base.selection, range: '1h' } }, devices3), true);
  assert.equal(isDirty(v, { ...base, selection: { ...base.selection, deviceIds: ['a'] } }, devices3), true);
});

test('dirty: "all" and a list of every device are different choices; list order is not', () => {
  const v = view({ deviceIds: ['a', 'b'] });
  const base = open(v);
  assert.equal(isDirty(v, { ...base, selection: { ...base.selection, deviceIds: ['b', 'a'] } }, devices3), false);
  assert.equal(isDirty(view(), { ...open(view()), selection: { ...open(view()).selection, deviceIds: ['a', 'b', 'c'] } }, devices3), true);
});

test('dirty: a tile form change is a change, repeating the default is not, a form of a tile not on screen is not', () => {
  const v = view({ forms: {} });
  const base = open(v);
  assert.equal(isDirty(v, { ...base, forms: { 'a:cpu': 'number' } }, devices3), true);
  assert.equal(isDirty(v, { ...base, forms: { 'a:cpu': 'line' } }, devices3), false, 'line is the default of cpu: nothing visible changed');
  assert.equal(isDirty(v, { ...base, forms: { 'a:ram': 'number' } }, devices3), false, 'ram is not a chip of this view: not visible');
  assert.equal(isDirty(v, { ...base, forms: { 'zzz:cpu': 'number' } }, devices3), false, 'a removed device is not visible');
});

test('dirty: a hand-made layout vs none is a change; moving or resizing one tile is a change; entries of hidden tiles are not', () => {
  const layout = { 'a:cpu': box(0, 0, 6, 4), 'a:gpu': box(6, 0, 6, 4), 'b:cpu': box(0, 4, 6, 4), 'b:gpu': box(6, 4, 6, 4), 'c:cpu': box(0, 8, 6, 4), 'c:gpu': box(6, 8, 6, 4) };
  const v = view({ layout });
  const base = open(v);
  assert.equal(isDirty(v, base, devices3), false);
  assert.equal(isDirty(v, { ...base, layout: null }, devices3), true);
  assert.equal(isDirty(view(), { ...open(view()), layout }, devices3), true);
  assert.equal(isDirty(v, { ...base, layout: { ...layout, 'a:cpu': box(1, 0, 6, 4) } }, devices3), true, 'moved');
  assert.equal(isDirty(v, { ...base, layout: { ...layout, 'a:cpu': box(0, 0, 5, 4) } }, devices3), true, 'resized');
  assert.equal(isDirty(v, { ...base, layout: { ...layout, 'gone:cpu': box(0, 20, 6, 4) } }, devices3), false, 'an entry of a tile that is not on screen');
});

test('dirty: positions are only compared for a hand-made layout (an automatic layout has none to compare)', () => {
  const v = view();
  assert.equal(isDirty(v, open(v), devs('a', 'b')), false);
});

test('dirty: a tile that the layout lacks counts at its appended position on both sides', () => {
  const v = view({ chips: ['cpu', 'gpu'], layout: { 'a:cpu': box(0, 0, 6, 4) } });
  const base = open(v);
  assert.equal(isDirty(v, base, devs('a')), false);
});

test('selectionMatches: canonical chip order and set semantics', () => {
  const v = view({ chips: ['ram', 'cpu'], deviceIds: ['b', 'a'] });
  assert.equal(selectionMatches(v, sel({ chips: ['cpu', 'ram'], deviceIds: ['a', 'b'] })), true);
  assert.equal(selectionMatches(v, sel({ chips: ['cpu'], deviceIds: ['a', 'b'] })), false);
  assert.equal(selectionMatches(view(), sel({ chips: ['cpu', 'gpu'], deviceIds: 'all' })), true);
});

// ---------------------------------------------------------------- changed selection in a hand-made layout

test('a changed selection: new tiles go to the end of the hand-made layout, tiles of a dropped selection disappear', () => {
  const devices = devs('a', 'b');
  const layout = { 'a:cpu': box(0, 0, 6, 4), 'a:gpu': box(6, 0, 6, 4), 'b:cpu': box(0, 4, 6, 4), 'b:gpu': box(6, 4, 6, 4) };
  const before = visibleTiles({ selection: sel({ chips: ['cpu', 'gpu'] }), forms: {}, layout, devices });
  assert.deepEqual(before.map((t) => t.key).sort(), Object.keys(layout).sort());

  const withRam = visibleTiles({ selection: sel({ chips: ['cpu', 'gpu', 'ram'] }), forms: {}, layout, devices });
  const added = withRam.filter((t) => !(t.key in layout));
  assert.deepEqual(added.map((t) => t.key).sort(), ['a:ram', 'b:ram']);
  const bottom = Math.max(...Object.values(layout).map((p) => p.y + p.h));
  for (const t of added) assert.ok(t.y >= bottom, `${t.key} starts at or below row ${bottom}`);
  for (const t of withRam.filter((x) => x.key in layout)) assert.deepEqual({ x: t.x, y: t.y, w: t.w, h: t.h }, layout[t.key], 'saved positions are kept');
  for (let i = 0; i < withRam.length; i++) for (let j = i + 1; j < withRam.length; j++) assert.ok(!overlaps(withRam[i], withRam[j]));

  const onlyCpu = visibleTiles({ selection: sel({ chips: ['cpu'] }), forms: {}, layout, devices });
  assert.deepEqual(onlyCpu.map((t) => t.key).sort(), ['a:cpu', 'b:cpu']);
});

test('saving after a selection change stores the tiles of the new selection only (gone chips are not kept), the saved view stays as it was until then', () => {
  const devices = devs('a');
  const stored = view({ deviceIds: ['a'], chips: ['cpu', 'gpu'], layout: { 'a:cpu': box(0, 0, 6, 4), 'a:gpu': box(6, 0, 6, 4) } });
  const frozen = JSON.stringify(stored);
  const s = viewToScreen(stored);
  const changed = { ...s, selection: { ...s.selection, chips: ['cpu'] } };
  const body = screenToViewBody({ name: stored.name, ...changed, devices });
  assert.deepEqual(Object.keys(body.layout), ['a:cpu']);
  assert.equal(JSON.stringify(stored), frozen, 'building a body never mutates the stored view');
});

// ---------------------------------------------------------------- phone: reading order

test('phone: a hand-made layout reads top to bottom, left to right', () => {
  const tiles = visibleTiles({
    selection: sel({ deviceIds: ['a'], chips: ['cpu', 'gpu', 'ram'] }), forms: {}, devices: devs('a'),
    layout: { 'a:cpu': box(6, 0, 6, 4), 'a:gpu': box(0, 0, 6, 4), 'a:ram': box(0, 4, 12, 3) },
  });
  assert.deepEqual(readingOrder(tiles).map((t) => t.key), ['a:gpu', 'a:cpu', 'a:ram']);
});

// ---------------------------------------------------------------- remote changes

test('reconcile: deleted elsewhere', () => {
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: undefined, dirty: false }), { action: 'deleted' });
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: null, dirty: true }), { action: 'deleted' });
});

test('reconcile: nothing newer, or a stale list, changes nothing', () => {
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: view(), dirty: true }), { action: 'none' });
  assert.deepEqual(reconcileRemote({ baseline: view({ updatedAt: 200 }), stored: view({ updatedAt: 100, chips: ['cpu'] }), dirty: false }), { action: 'none' }, 'older than what we saved ourselves');
});

test('reconcile: only the time stamp moved', () => {
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: view({ updatedAt: 500 }), dirty: true }), { action: 'refresh' });
});

test('reconcile: changed elsewhere and no local changes -> adopt', () => {
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: view({ updatedAt: 500, chips: ['cpu'] }), dirty: false }), { action: 'adopt' });
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: view({ updatedAt: 500, name: '새 이름' }), dirty: false }), { action: 'adopt' }, 'a rename counts');
});

test('reconcile: changed elsewhere and local changes -> keep ours, mark the conflict', () => {
  assert.deepEqual(reconcileRemote({ baseline: view(), stored: view({ updatedAt: 500, chips: ['cpu'] }), dirty: true }), { action: 'conflict' });
});

test('reconcile: no baseline (nothing known yet) -> nothing to compare', () => {
  assert.deepEqual(reconcileRemote({ baseline: null, stored: view(), dirty: false }), { action: 'none' });
});

test('sameDefinition ignores id and time stamp, notices every other field and the key order', () => {
  const a = view({ layout: { 'a:cpu': box(0, 0, 6, 4), 'a:gpu': box(6, 0, 6, 4) } });
  const reordered = { ...a, id: 'other', updatedAt: 9, layout: { 'a:gpu': box(6, 0, 6, 4), 'a:cpu': { h: 4, w: 6, y: 0, x: 0 } } };
  assert.equal(sameDefinition(a, reordered), true);
  assert.equal(sameDefinition(a, { ...a, name: 'x' }), false);
  assert.equal(sameDefinition(a, { ...a, forms: { 'a:cpu': 'meter' } }), false);
  assert.equal(sameDefinition(a, { ...a, layout: undefined }), false);
});

// ---------------------------------------------------------------- start of the page

test('startup: no remembered view -> nothing', () => {
  assert.deepEqual(startupDecision({ viewId: null, views: [view()], selection: sel() }), { action: 'none' });
});

test('startup: the remembered view is gone -> forget it', () => {
  assert.deepEqual(startupDecision({ viewId: 'nope', views: [view()], selection: sel() }), { action: 'clear' });
});

test('startup: remembered choices equal the view -> take the whole view; other choices -> only the layout', () => {
  const v = view();
  assert.equal(startupDecision({ viewId: 'v1', views: [v], selection: sel({ chips: ['cpu', 'gpu'] }) }).action, 'adopt-all');
  assert.equal(startupDecision({ viewId: 'v1', views: [v], selection: sel({ chips: ['cpu'] }) }).action, 'adopt-layout');
});

test('viewSummary is plain Korean', () => {
  assert.equal(viewSummary(view({ mode: 'compare', range: '24h' })), '비교 · 24시간');
});
