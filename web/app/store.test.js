import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, initialState, reduce, actions } from './store.js';
import { defaultSelection } from './selection.js';

const device = (id, over = {}) => ({ id, displayName: id, color: '#2f6fed', order: 1, kind: 'mac', status: 'online', statusReason: null, series: ['cpu/total/usage'], lastSeenAt: 1, spec: null, ...over });
const payload = (over = {}) => ({
  devices: [device('a'), device('b', { status: 'unreachable' })],
  views: [{ id: 'v1', name: 'x' }],
  settings: { warningRules: [{ id: 'gpu-temp' }], retentionDays: 30 },
  warnings: [],
  latest: { a: { ts: 5, v: { 'cpu/total/usage': 3 }, f: [], at: { 'cpu/total/usage': 5 } } },
  isHubLocal: true,
  now: 1000,
  ...over,
});

test('stateLoaded fills the store and keeps the selection', () => {
  const s = reduce(initialState(), actions.stateLoaded(payload()));
  assert.equal(s.loaded, true);
  assert.equal(s.devices.length, 2);
  assert.equal(s.isHubLocal, true);
  assert.deepEqual(s.selection, defaultSelection());
  assert.equal(s.latest.a.v['cpu/total/usage'], 3);
});

test('stateLoaded clamps a range that retention no longer allows', () => {
  let s = initialState({ selection: { ...defaultSelection(), range: '30d' } });
  s = reduce(s, actions.stateLoaded(payload({ settings: { warningRules: [], retentionDays: 7 } })));
  assert.equal(s.selection.range, '7d');
});

test('setRange refuses a range longer than the retention', () => {
  let s = reduce(initialState(), actions.stateLoaded(payload({ settings: { warningRules: [], retentionDays: 7 } })));
  const same = reduce(s, actions.setRange('30d'));
  assert.equal(same, s);
  s = reduce(s, actions.setRange('7d'));
  assert.equal(s.selection.range, '7d');
});

test('sample/received merges into latest without touching other devices', () => {
  let s = reduce(initialState(), actions.stateLoaded(payload()));
  const before = s.latest.a;
  s = reduce(s, actions.sampleReceived({ deviceId: 'b', ts: 9, v: { 'cpu/total/usage': 1 }, f: [] }));
  assert.equal(s.latest.a, before);
  assert.equal(s.latest.b.ts, 9);
  s = reduce(s, actions.sampleReceived({ deviceId: 'a', ts: 10, v: {}, f: ['cpu/total/usage'] }));
  assert.deepEqual(s.latest.a.f, ['cpu/total/usage']);
  assert.equal(s.latest.a.v['cpu/total/usage'], 3, 'the failed value keeps its last number');
});

test('status/changed updates the device; coming back online drops values from before the outage', () => {
  let s = reduce(initialState(), actions.stateLoaded(payload()));
  s = reduce(s, actions.statusChanged({ deviceId: 'a', status: 'unreachable', statusReason: null, helper: undefined, lastSeenAt: 77 }));
  assert.equal(s.devices[0].status, 'unreachable');
  assert.equal(s.devices[0].lastSeenAt, 77);
  assert.ok(s.latest.a, 'values are kept while the device is away');
  s = reduce(s, actions.statusChanged({ deviceId: 'a', status: 'online', statusReason: null, helper: undefined, lastSeenAt: 90 }));
  assert.equal(s.latest.a, undefined, 'a new session starts clean');
  assert.equal(reduce(s, actions.statusChanged({ deviceId: 'zzz', status: 'online', statusReason: null, lastSeenAt: 1 })), s);
});

test('warnings: upsert by id; cleared ones leave the open list', () => {
  let s = initialState();
  const w = { id: 'w1', deviceId: 'a', ruleId: 'r', series: 's', state: 'active', startedAt: 1, endedAt: null, peak: 90 };
  s = reduce(s, actions.warningReceived(w));
  s = reduce(s, actions.warningReceived({ ...w, peak: 95 }));
  assert.equal(s.warnings.length, 1);
  assert.equal(s.warnings[0].peak, 95);
  s = reduce(s, actions.warningReceived({ ...w, state: 'cleared', endedAt: 5 }));
  assert.equal(s.warnings.length, 0);
});

test('selection actions: toggle device / chip, mode, view id', () => {
  let s = initialState();
  s = reduce(s, actions.toggleDevice('a'));
  assert.deepEqual(s.selection.deviceIds, ['a']);
  s = reduce(s, actions.selectAllDevices());
  assert.equal(s.selection.deviceIds, 'all');
  s = reduce(s, actions.toggleChip('net'));
  assert.deepEqual(s.selection.chips, ['cpu', 'gpu', 'ram', 'net']);
  s = reduce(s, actions.setMode('compare'));
  assert.equal(s.selection.mode, 'compare');
  s = reduce(s, actions.setViewId('v1'));
  assert.equal(s.selection.viewId, 'v1');
});

test('unchanged selection returns the same state object (no needless redraw)', () => {
  const s = initialState();
  assert.equal(reduce(s, actions.setMode('by-device')), s);
  assert.equal(reduce(s, actions.selectAllDevices()), s);
  assert.equal(reduce(s, { type: 'nope' }), s);
});

test('tile state: forms, expanded, layout; changing the selection keeps hand-made layout and forms', () => {
  let s = initialState();
  s = reduce(s, actions.setTileForm('a:cpu', 'cores'));
  s = reduce(s, actions.toggleTileExpanded('a:net'));
  s = reduce(s, actions.setLayout({ 'a:cpu': { x: 0, y: 0, w: 4, h: 3 } }));
  s = reduce(s, actions.toggleChip('net'));
  assert.equal(s.tiles.forms['a:cpu'], 'cores');
  assert.equal(s.tiles.expanded['a:net'], true);
  assert.deepEqual(s.tiles.layout['a:cpu'], { x: 0, y: 0, w: 4, h: 3 });
  s = reduce(s, actions.toggleTileExpanded('a:net'));
  assert.equal(s.tiles.expanded['a:net'], undefined);
  s = reduce(s, actions.setLayout(null));
  assert.equal(s.tiles.layout, null);
  s = reduce(s, actions.setTileForms({ 'b:gpu': 'meter' }));
  assert.deepEqual(s.tiles.forms, { 'b:gpu': 'meter' });
});

test('store: subscribe gets state, previous state and the action; unsubscribe works; a throwing listener is isolated', () => {
  const store = createStore();
  const seen = [];
  const off = store.subscribe((state, prev, action) => seen.push([action.type, prev.selection.mode, state.selection.mode]));
  const originalError = console.error;
  console.error = () => {};
  store.subscribe(() => { throw new Error('boom'); });
  store.dispatch(actions.setMode('compare'));
  console.error = originalError;
  assert.deepEqual(seen, [['selection/setMode', 'by-device', 'compare']]);
  off();
  store.dispatch(actions.setMode('by-metric'));
  assert.equal(seen.length, 1);
  assert.equal(store.getState().selection.mode, 'by-metric');
});

test('connection and theme', () => {
  let s = initialState();
  s = reduce(s, actions.connectionChanged('disconnected'));
  assert.equal(s.connection, 'disconnected');
  s = reduce(s, actions.setTheme('dark'));
  assert.equal(s.theme, 'dark');
  assert.equal(reduce(s, actions.setTheme('purple')), s);
});

test('warnings: the hub numbers its warnings; live events with a numeric id follow the store (T16)', () => {
  let s = initialState();
  const w = { id: 17, deviceId: 'a', ruleId: 'gpu-temp', series: 'gpu/0/temp', state: 'active', startedAt: 1, endedAt: null, peak: 88 };
  s = reduce(s, actions.warningReceived(w));
  assert.equal(s.warnings.length, 1, 'a numeric id is accepted');
  s = reduce(s, actions.warningReceived({ ...w, peak: 91 }));
  assert.equal(s.warnings.length, 1, 'the same numeric id replaces, it does not add');
  assert.equal(s.warnings[0].peak, 91);
  s = reduce(s, actions.warningReceived({ ...w, id: 18, series: 'gpu/1/temp' }));
  assert.equal(s.warnings.length, 2);
  s = reduce(s, actions.warningReceived({ ...w, state: 'unknown' }));
  assert.equal(s.warnings.find((x) => x.id === 17)?.state, 'unknown', 'unknown stays in the open list');
  s = reduce(s, actions.warningReceived({ ...w, state: 'cleared', endedAt: 9 }));
  assert.deepEqual(s.warnings.map((x) => x.id), [18], 'cleared leaves the open list');
  assert.equal(reduce(s, actions.warningReceived({ ...w, id: undefined })), s, 'no id: ignored');
  assert.equal(reduce(s, actions.warningReceived({ ...w, id: Number.NaN })), s, 'NaN id: ignored');
  assert.equal(reduce(s, actions.warningReceived({ ...w, id: '' })), s, 'empty id: ignored');
});

test('urls from /api/state are kept in the store (T16)', () => {
  let s = reduce(initialState(), actions.stateLoaded({ ...payload(), urls: ['http://127.0.0.1:4780/', 'http://100.64.0.1:4780/', 7] }));
  assert.deepEqual(s.urls, ['http://127.0.0.1:4780/', 'http://100.64.0.1:4780/']);
  s = reduce(s, actions.stateLoaded(payload()));
  assert.deepEqual(s.urls, ['http://127.0.0.1:4780/', 'http://100.64.0.1:4780/'], 'a body without urls keeps the known ones');
});
