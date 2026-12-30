import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createViewController, ViewError } from './controller.js';
import { actions, createStore, initialState } from '../app/store.js';
import { defaultSelection } from '../app/selection.js';

const device = (id, order) => ({ id, displayName: id, color: '#2f6fed', order, kind: 'mac', status: 'online', statusReason: null, series: ['cpu/total/usage'], lastSeenAt: 1, spec: null });
const box = (x, y, w, h) => ({ x, y, w, h });

/** A tiny in-memory hub: what the views routes do (ids, time stamps, unique names, not_found). */
function fakeHub(initial = []) {
  const hub = {
    clock: 1000,
    items: initial.map((v) => ({ ...v })),
    calls: [],
    failNext: null,
    async request(method, path, body) {
      hub.calls.push({ method, path, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
      if (hub.failNext) {
        const e = hub.failNext;
        hub.failNext = null;
        throw Object.assign(new Error(e.message ?? 'x'), e);
      }
      const id = path.split('/')[3];
      if (method === 'POST') {
        if (hub.items.some((v) => v.name === body.name)) throw Object.assign(new Error('같은 이름의 보기가 있습니다'), { code: 'duplicate_name', status: 409 });
        const v = { id: `v${hub.items.length + 1}-${hub.clock}`, ...body, updatedAt: ++hub.clock };
        hub.items.push(v);
        return JSON.parse(JSON.stringify(v));
      }
      const i = hub.items.findIndex((v) => v.id === id);
      if (i < 0) throw Object.assign(new Error('없는 보기'), { code: 'not_found', status: 404 });
      if (method === 'PUT') {
        if (hub.items.some((v, j) => j !== i && v.name === body.name)) throw Object.assign(new Error('같은 이름'), { code: 'duplicate_name', status: 409 });
        const next = { id, ...body, updatedAt: ++hub.clock };
        if (!body.layout) delete next.layout;
        hub.items[i] = next;
        return JSON.parse(JSON.stringify(next));
      }
      const [gone] = hub.items.splice(i, 1);
      return gone;
    },
    async views() {
      return JSON.parse(JSON.stringify(hub.items));
    },
  };
  return hub;
}

function setup({ views = [], selection, devices = [device('a', 1), device('b', 2)] } = {}) {
  const hub = fakeHub(views);
  const store = createStore(initialState(selection ? { selection } : {}));
  store.dispatch(actions.stateLoaded({ devices, views: JSON.parse(JSON.stringify(views)), settings: { warningRules: [], retentionDays: 30 }, isHubLocal: false, now: 1, latest: {}, warnings: [] }));
  const notes = [];
  const c = createViewController({ store, api: hub, notify: (t) => notes.push(t) });
  c.start();
  /** the stream's `views` event as main.js handles it: re-read, replace */
  const remoteEvent = async () => store.dispatch(actions.viewsReplaced(await hub.views()));
  return { hub, store, c, notes, remoteEvent };
}

const base = { id: 'v1', name: '작업용', deviceIds: 'all', chips: ['cpu', 'gpu'], mode: 'by-device', range: 'live', forms: { 'a:cpu': 'number' }, layout: { 'a:cpu': box(0, 0, 6, 4), 'a:gpu': box(6, 0, 6, 4), 'b:cpu': box(0, 4, 6, 4), 'b:gpu': box(6, 4, 6, 4) }, updatedAt: 500 };

test('open: the view becomes the screen (devices, chips, mode, range, forms, layout) and is the open view', () => {
  const { c, store } = setup({ views: [{ ...base, deviceIds: ['a'], chips: ['cpu'], mode: 'compare', range: '1h' }] });
  c.open('v1');
  const s = store.getState();
  assert.deepEqual(s.selection, { deviceIds: ['a'], chips: ['cpu'], mode: 'compare', range: '1h', viewId: 'v1' });
  assert.deepEqual(s.tiles.forms, { 'a:cpu': 'number' });
  assert.deepEqual(s.tiles.layout['a:cpu'], box(0, 0, 6, 4));
  assert.deepEqual({ ...c.status(), open: undefined }, { open: undefined, dirty: false, remoteChanged: false, detached: false, writing: false, locked: null });
  assert.equal(c.status().open.id, 'v1');
});

test('open: a view without a layout leaves the screen on the automatic layout', () => {
  const { c, store } = setup({ views: [{ ...base, layout: undefined }] });
  store.dispatch(actions.setLayout({ 'a:cpu': box(0, 0, 12, 4) }));
  c.open('v1');
  assert.equal(store.getState().tiles.layout, null);
});

test('open of an unknown id says so in words', () => {
  const { c } = setup();
  assert.throws(() => c.open('zzz'), (e) => e instanceof ViewError && e.code === 'not_found' && /지워졌/.test(e.message));
});

test('after opening: changing a chip, the mode or the range changes only the screen, the stored view stays (until 저장)', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  const frozen = JSON.stringify(hub.items);
  store.dispatch(actions.toggleChip('ram'));
  store.dispatch(actions.setMode('compare'));
  store.dispatch(actions.setRange('1h'));
  assert.equal(c.status().dirty, true);
  assert.equal(JSON.stringify(hub.items), frozen, 'the hub was not asked to change anything');
  assert.deepEqual(hub.calls, []);
  assert.deepEqual(store.getState().views[0], base, 'neither is the list on this screen');
  assert.equal(store.getState().selection.viewId, 'v1', 'the view stays the open one');
});

test('저장: PUT the whole current screen to the open view; then the screen is clean', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.toggleChip('gpu'));
  store.dispatch(actions.setTileForm('a:cpu', 'meter'));
  assert.equal(c.status().dirty, true);
  const saved = await c.save();
  assert.equal(hub.calls.length, 1);
  assert.equal(hub.calls[0].method, 'PUT');
  assert.equal(hub.calls[0].path, '/api/views/v1');
  assert.deepEqual(hub.calls[0].body.chips, ['cpu']);
  assert.equal(hub.calls[0].body.name, '작업용', 'name kept');
  assert.equal(hub.calls[0].body.forms['a:cpu'], 'meter');
  assert.deepEqual(Object.keys(hub.calls[0].body.layout).sort(), ['a:cpu', 'b:cpu'], 'the tiles of the dropped chip are gone from the layout');
  assert.equal(saved.updatedAt > base.updatedAt, true);
  assert.equal(c.status().dirty, false);
  assert.equal(store.getState().views[0].updatedAt, saved.updatedAt, 'the list on this screen shows the new version at once');
});

test('저장 without an open view is refused in words (no request)', async () => {
  const { c, hub } = setup({ views: [base] });
  await assert.rejects(() => c.save(), (e) => e.code === 'no_open_view');
  assert.deepEqual(hub.calls, []);
});

test('다른 이름으로 저장: POST, the new view is the open one, the other view is untouched', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.setMode('compare'));
  const made = await c.saveAs('  새 보기 ');
  assert.equal(hub.calls[0].method, 'POST');
  assert.equal(hub.calls[0].body.name, '새 보기');
  assert.equal(hub.calls[0].body.mode, 'compare');
  assert.equal(store.getState().selection.viewId, made.id);
  assert.equal(store.getState().views.length, 2);
  assert.equal(hub.items.find((v) => v.id === 'v1').mode, 'by-device', 'the first view stays as it was');
  assert.equal(c.status().dirty, false);
});

test('duplicate name: the error carries duplicate_name and nothing changed (the dialog stays open with the typed name)', async () => {
  const { c, store, hub } = setup({ views: [base] });
  await assert.rejects(() => c.saveAs('작업용'), (e) => e instanceof ViewError && e.code === 'duplicate_name');
  assert.equal(store.getState().views.length, 1);
  assert.equal(store.getState().selection.viewId, null);
  assert.equal(hub.items.length, 1);
  assert.equal(c.status().writing, false, 'the busy flag is released after a failure');
});

test('a rename sends the STORED definition with the new name, not the unsaved screen', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.setMode('compare'));
  await c.rename('v1', '새 이름');
  assert.equal(hub.calls[0].body.name, '새 이름');
  assert.equal(hub.calls[0].body.mode, 'by-device', 'the screen change was not saved by a rename');
  assert.equal(c.status().open.name, '새 이름');
  assert.equal(c.status().dirty, true, 'the screen change is still unsaved');
  assert.equal(store.getState().selection.mode, 'compare', 'and still on screen');
});

test('rename to an existing name: duplicate_name', async () => {
  const { c } = setup({ views: [base, { ...base, id: 'v2', name: '다른 것' }] });
  await assert.rejects(() => c.rename('v2', '작업용'), (e) => e.code === 'duplicate_name');
});

test('delete the open view: it is gone from the list, the screen stays as it is, no view is open', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.toggleChip('ram'));
  await c.remove('v1');
  assert.equal(hub.items.length, 0);
  assert.equal(store.getState().views.length, 0);
  assert.equal(store.getState().selection.viewId, null);
  assert.ok(store.getState().selection.chips.includes('ram'), 'the screen is untouched');
  assert.deepEqual(c.status().open, null);
});

test('delete another view leaves the open one open', async () => {
  const { c, store } = setup({ views: [base, { ...base, id: 'v2', name: '둘째' }] });
  c.open('v1');
  await c.remove('v2');
  assert.equal(store.getState().selection.viewId, 'v1');
  assert.equal(store.getState().views.length, 1);
});

test('a failed request leaves the list and the screen as they were and says why', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  hub.failNext = { code: 'network', message: '본체와 연결할 수 없습니다' };
  await assert.rejects(() => c.save(), (e) => e.code === 'network' && /연결/.test(e.message));
  assert.equal(store.getState().selection.viewId, 'v1');
  assert.equal(store.getState().views.length, 1);
});

// ---------------------------------------------------------------- other screens

test('deleted on another screen: said quietly, the screen is kept as an unsaved state, no view is open', async () => {
  const { c, store, hub, notes, remoteEvent } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.toggleChip('ram'));
  hub.items = [];
  await remoteEvent();
  await new Promise((r) => setTimeout(r, 0)); // the controller asks the hub once more before believing it
  assert.equal(store.getState().selection.viewId, null);
  assert.ok(store.getState().selection.chips.includes('ram'), 'local screen kept');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /작업용/);
  assert.match(notes[0], /지워졌/);
  assert.equal(c.status().detached, true);
  assert.equal(c.status().open, null);
});

test('a stale list that lacks the open view does not close it (the hub is asked again)', async () => {
  const { c, store, notes } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.viewsReplaced([])); // an answer that was read before the view existed
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.getState().selection.viewId, 'v1');
  assert.equal(store.getState().views.length, 1, 'the fresh list replaced the stale one');
  assert.deepEqual(notes, []);
});

test('changed on another screen, no local changes: the new version is adopted and the screen shows it', async () => {
  const { c, store, hub, notes, remoteEvent } = setup({ views: [base] });
  c.open('v1');
  hub.items[0] = { ...base, chips: ['cpu'], mode: 'compare', layout: undefined, updatedAt: 900 };
  delete hub.items[0].layout;
  await remoteEvent();
  assert.deepEqual(store.getState().selection.chips, ['cpu']);
  assert.equal(store.getState().selection.mode, 'compare');
  assert.equal(store.getState().tiles.layout, null);
  assert.equal(c.status().dirty, false);
  assert.equal(c.status().remoteChanged, false);
  assert.equal(notes.length, 1);
});

test('changed on another screen with local changes: ours are kept, the saved version is marked as changed, last save wins', async () => {
  const { c, store, hub, notes, remoteEvent } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.setRange('1h'));
  hub.items[0] = { ...base, chips: ['cpu'], updatedAt: 900 };
  await remoteEvent();
  assert.equal(store.getState().selection.range, '1h', 'local change kept');
  assert.deepEqual(store.getState().selection.chips, ['cpu', 'gpu'], 'and nothing of the remote change was applied');
  assert.equal(c.status().remoteChanged, true);
  assert.equal(c.status().dirty, true);
  assert.equal(notes.length, 1);
  await remoteEvent(); // the same list again: no second notice
  assert.equal(notes.length, 1);
  await c.save();
  assert.deepEqual(hub.items[0].chips, ['cpu', 'gpu'], 'what this screen saved is what remains');
  assert.equal(hub.items[0].range, '1h');
  assert.equal(c.status().remoteChanged, false);
  assert.equal(c.status().dirty, false);
});

test('an older list (updatedAt behind what this screen saved) is ignored', async () => {
  const { c, store, hub } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.setMode('compare'));
  await c.save();
  store.dispatch(actions.viewsReplaced([{ ...base, updatedAt: 500 }]));
  assert.equal(c.status().dirty, false);
  assert.equal(c.status().remoteChanged, false);
  assert.equal(store.getState().selection.mode, 'compare');
  void hub;
});

test('our own write does not look like a change made elsewhere', async () => {
  const { c, store, hub, notes } = setup({ views: [base] });
  c.open('v1');
  store.dispatch(actions.setMode('compare'));
  // the live event of our own save arrives while the request is still open
  const pending = c.save();
  store.dispatch(actions.viewsReplaced([{ ...base, mode: 'compare', forms: {}, updatedAt: 1001 }]));
  await pending;
  assert.deepEqual(notes, []);
  assert.equal(c.status().remoteChanged, false);
  void hub;
});

test('a rename made elsewhere while the screen is clean updates the name without disturbing the screen', async () => {
  const { c, store, hub, remoteEvent } = setup({ views: [base] });
  c.open('v1');
  const layoutBefore = store.getState().tiles.layout;
  hub.items[0] = { ...base, name: '새 이름', updatedAt: 800 };
  await remoteEvent();
  assert.equal(c.status().open.name, '새 이름');
  assert.equal(c.status().dirty, false);
  assert.equal(store.getState().tiles.layout, layoutBefore, 'the layout object was not replaced');
});

// ---------------------------------------------------------------- page start

test('page start with a remembered view and the same choices: forms and the hand-made layout come from the view', () => {
  const { c, store } = setup({ views: [base], selection: { ...defaultSelection(), chips: ['cpu', 'gpu'], viewId: 'v1' } });
  assert.deepEqual(store.getState().tiles.layout['a:cpu'], box(0, 0, 6, 4));
  assert.deepEqual(store.getState().tiles.forms, { 'a:cpu': 'number' });
  assert.equal(c.status().dirty, false);
});

test('page start with a remembered view and other choices: the choices stay (unsaved), the layout comes from the view', () => {
  const { c, store } = setup({ views: [base], selection: { ...defaultSelection(), chips: ['cpu'], viewId: 'v1' } });
  assert.deepEqual(store.getState().selection.chips, ['cpu']);
  assert.deepEqual(store.getState().tiles.layout['b:gpu'], box(6, 4, 6, 4));
  assert.equal(c.status().dirty, true);
});

test('page start with a remembered view that no longer exists: forgotten, said in words', () => {
  const { c, store, notes } = setup({ views: [], selection: { ...defaultSelection(), viewId: 'ghost' } });
  assert.equal(store.getState().selection.viewId, null);
  assert.equal(notes.length, 1);
  assert.deepEqual(c.status().open, null);
});

test('the controller waits for the first state before it looks at the remembered view', () => {
  const hub = fakeHub([base]);
  const store = createStore(initialState({ selection: { ...defaultSelection(), chips: ['cpu', 'gpu'], viewId: 'v1' } }));
  const c = createViewController({ store, api: hub });
  c.start();
  assert.equal(store.getState().selection.viewId, 'v1', 'not cleared while the views are not loaded');
  store.dispatch(actions.stateLoaded({ devices: [device('a', 1)], views: [base], settings: { warningRules: [], retentionDays: 30 }, now: 1 }));
  assert.deepEqual(store.getState().tiles.layout['a:cpu'], box(0, 0, 6, 4));
});

test('status listeners hear about changes of the screen, but not about samples', () => {
  const { c, store } = setup({ views: [base] });
  c.open('v1');
  const seen = [];
  const off = c.subscribe((s) => seen.push(s.dirty));
  store.dispatch(actions.sampleReceived({ deviceId: 'a', ts: 1, v: {}, f: [] }));
  assert.deepEqual(seen, []);
  store.dispatch(actions.toggleChip('ram'));
  assert.deepEqual(seen, [true]);
  off();
  store.dispatch(actions.toggleChip('ram'));
  assert.deepEqual(seen, [true]);
});

test('lock: while the edit mode holds the screen, opening a view is refused with the reason; unlocking frees it', () => {
  const { c } = setup({ views: [base] });
  const unlock = c.lock('편집 중에는 바꿀 수 없습니다.');
  assert.equal(c.status().locked, '편집 중에는 바꿀 수 없습니다.');
  assert.throws(() => c.open('v1'), (e) => e.code === 'locked');
  unlock();
  assert.equal(c.status().locked, null);
  assert.doesNotThrow(() => c.open('v1'));
});

test('save with a layout override stores that layout instead of the screen\'s (the edit mode saving "nothing moved")', async () => {
  const { c, store, hub } = setup({ views: [{ ...base, layout: undefined }] });
  c.open('v1');
  store.dispatch(actions.setLayout({ 'a:cpu': box(0, 0, 12, 4) }));
  await c.save({ layout: null });
  assert.ok(!('layout' in hub.calls[0].body), 'no hand-made layout is stored');
  const made = await c.saveAs('둘째', { layout: { 'a:cpu': box(0, 0, 6, 4) } });
  assert.deepEqual(hub.calls[1].body.layout['a:cpu'], box(0, 0, 6, 4));
  assert.equal(made.name, '둘째');
});
