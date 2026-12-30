import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, expectCode, goodView } from './testkit.js';

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

test('views: a new configuration has none', (t) => {
  const { cfg } = open(t);
  assert.deepEqual(cfg.listViews(), []);
});

test('views: create generates the id, sets updatedAt, keeps every field from spec 7.5', (t) => {
  const { cfg, path, clock } = open(t);
  const events = [];
  cfg.on('views', () => events.push(1));
  const layout = { 'm01:cpu': { x: 0, y: 0, w: 6, h: 4 }, 'm01:gpu': { x: 6, y: 0, w: 6, h: 4 } };
  const v = cfg.createView(goodView({ layout, deviceIds: ['m01', 'ghost-device'] }));
  assert.equal(typeof v.id, 'string');
  assert.ok(v.id.length > 0);
  assert.equal(v.updatedAt, clock());
  assert.deepEqual(
    { ...v, id: undefined, updatedAt: undefined },
    { ...goodView({ layout, deviceIds: ['m01', 'ghost-device'] }), id: undefined, updatedAt: undefined },
  );
  assert.deepEqual(cfg.listViews(), [v]);
  assert.deepEqual(cfg.getView(v.id), v);
  assert.equal(events.length, 1);
  assert.deepEqual(readJson(path).views, [v]);
  const w = cfg.createView(goodView({ name: '두 번째' }));
  assert.notEqual(w.id, v.id);
});

test('views: layout is optional and stays absent when not given', (t) => {
  const { cfg } = open(t);
  const v = cfg.createView(goodView());
  assert.equal('layout' in v, false);
  const w = cfg.createView(goodView({ name: 'b', layout: null }));
  assert.equal('layout' in w, false);
});

test('views: id and updatedAt in the input are ignored, other unknown keys are refused', (t) => {
  const { cfg, clock } = open(t);
  const v = cfg.createView(goodView({ id: 'mine', updatedAt: 5 }));
  assert.notEqual(v.id, 'mine');
  assert.equal(v.updatedAt, clock());
  expectCode(() => cfg.createView(goodView({ name: 'z', extra: 1 })), 'bad_request');
});

test('views: name is 1..40 characters', (t) => {
  const { cfg } = open(t);
  assert.ok(cfg.createView(goodView({ name: 'a' })));
  assert.ok(cfg.createView(goodView({ name: '가'.repeat(40) })));
  for (const bad of ['', '   ', 'x'.repeat(41), '가'.repeat(41), 7, null, undefined]) {
    expectCode(() => cfg.createView(goodView({ name: bad })), 'bad_request');
  }
});

test('views: a name that is already used is duplicate_name (create and update)', (t) => {
  const { cfg } = open(t);
  const a = cfg.createView(goodView({ name: '작업용' }));
  const b = cfg.createView(goodView({ name: '집용' }));
  expectCode(() => cfg.createView(goodView({ name: '작업용' })), 'duplicate_name');
  expectCode(() => cfg.updateView(b.id, goodView({ name: '작업용' })), 'duplicate_name');
  assert.equal(cfg.getView(b.id).name, '집용');
  // keeping your own name on update is fine
  assert.equal(cfg.updateView(a.id, goodView({ name: '작업용', range: '1h' })).range, '1h');
});

test('views: names that differ only in Unicode normalisation (Korean NFC/NFD) count as the same', (t) => {
  const { cfg } = open(t);
  cfg.createView(goodView({ name: '한글 보기'.normalize('NFC') }));
  expectCode(() => cfg.createView(goodView({ name: '한글 보기'.normalize('NFD') })), 'duplicate_name');
});

test('views: update replaces the whole view; last write wins; id stays, updatedAt moves', (t) => {
  const { cfg, clock } = open(t);
  const v = cfg.createView(goodView({ layout: { 'm01:cpu': { x: 0, y: 0, w: 12, h: 2 } } }));
  clock.advance(1000);
  const first = cfg.updateView(v.id, goodView({ name: '첫 저장', range: '24h' }));
  clock.advance(1000);
  const second = cfg.updateView(v.id, goodView({ name: '둘째 저장', range: '7d', chips: ['ram'] }));
  assert.equal(second.id, v.id);
  assert.equal(second.updatedAt, clock());
  assert.ok(second.updatedAt > first.updatedAt);
  const now = cfg.getView(v.id);
  assert.equal(now.name, '둘째 저장');
  assert.equal(now.range, '7d');
  assert.deepEqual(now.chips, ['ram']);
  assert.equal('layout' in now, false, 'the second save had no layout, so none is kept');
  assert.equal(cfg.listViews().length, 1);
});

test('views: update and delete of an unknown id are not_found', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.updateView('nope', goodView()), 'not_found');
  expectCode(() => cfg.deleteView('nope'), 'not_found');
  assert.equal(cfg.getView('nope'), null);
});

test('views: delete removes the view and notifies', (t) => {
  const { cfg, path } = open(t);
  const v = cfg.createView(goodView());
  let n = 0;
  cfg.on('views', () => n++);
  assert.equal(cfg.deleteView(v.id).id, v.id);
  assert.deepEqual(cfg.listViews(), []);
  assert.deepEqual(readJson(path).views, []);
  assert.equal(n, 1);
  assert.equal(cfg.getView(v.id), null);
});

test('views: they may name removed or unknown devices, and keep them (even after the device is purged)', (t) => {
  const { cfg } = open(t);
  const v = cfg.createView(goodView({ deviceIds: ['win2', 'never-existed'], forms: { 'win2:cpu': 'line' } }));
  cfg.removeDevice('win2');
  cfg.purgeDevice('win2');
  assert.deepEqual(cfg.getView(v.id).deviceIds, ['win2', 'never-existed']);
  assert.deepEqual(cfg.getView(v.id).forms, { 'win2:cpu': 'line' });
});

test('views: mode, range, chips, forms and deviceIds are checked against the contract sets', (t) => {
  const { cfg } = open(t);
  const refuse = (over) => expectCode(() => cfg.createView(goodView({ name: 'n', ...over })), 'bad_request');
  refuse({ mode: 'grid' });
  refuse({ mode: undefined });
  refuse({ range: '2h' });
  refuse({ range: undefined });
  refuse({ chips: ['cpu', 'bogus'] });
  refuse({ chips: 'cpu' });
  refuse({ chips: ['cpu', 'cpu'] });
  refuse({ chips: undefined });
  refuse({ forms: { 'm01:cpu': 'pie' } });
  refuse({ forms: { 'm01:cpu': 5 } });
  refuse({ forms: [] });
  refuse({ forms: null });
  refuse({ forms: undefined });
  refuse({ forms: { '': 'line' } });
  refuse({ deviceIds: 'some' });
  refuse({ deviceIds: [1] });
  refuse({ deviceIds: null });
  refuse({ deviceIds: undefined });
  for (const mode of ['by-device', 'by-metric', 'compare']) assert.ok(cfg.createView(goodView({ name: mode, mode })));
  for (const range of ['live', '1h', '24h', '7d', '30d']) assert.ok(cfg.createView(goodView({ name: range, range })));
  for (const form of ['line', 'meter', 'number', 'cores']) assert.ok(cfg.createView(goodView({ name: form, forms: { 'm01:cpu': form } })));
  assert.ok(cfg.createView(goodView({ name: 'empty chips', chips: [], forms: {} })));
  assert.ok(cfg.createView(goodView({ name: 'cmp', mode: 'compare', forms: { '*:net:rx': 'line', '*:cpu': 'meter' } })));
});

test('views: layout cells are integers on the 12-column grid', (t) => {
  const { cfg } = open(t);
  const withLayout = (cell) => goodView({ name: `l${Math.random()}`, layout: { 'm01:cpu': cell } });
  assert.ok(cfg.createView(withLayout({ x: 0, y: 0, w: 12, h: 1 })));
  assert.ok(cfg.createView(withLayout({ x: 11, y: 40, w: 1, h: 9 })));
  for (const bad of [
    { x: -1, y: 0, w: 1, h: 1 }, { x: 0, y: -1, w: 1, h: 1 }, { x: 0, y: 0, w: 0, h: 1 }, { x: 0, y: 0, w: 1, h: 0 },
    { x: 7, y: 0, w: 6, h: 1 }, { x: 0, y: 0, w: 13, h: 1 }, { x: 0.5, y: 0, w: 1, h: 1 }, { x: 0, y: 0, w: 1 },
    { x: 0, y: 0, w: 1, h: 1, z: 1 }, null, 'x', [],
  ]) {
    expectCode(() => cfg.createView(withLayout(bad)), 'bad_request');
  }
  expectCode(() => cfg.createView(goodView({ name: 'q', layout: [] })), 'bad_request');
  expectCode(() => cfg.createView(goodView({ name: 'q', layout: 'x' })), 'bad_request');
});

test('views: tile keys are only required to be strings (a key such as __proto__ is stored as data)', (t) => {
  const { cfg, path, reopen } = open(t);
  const forms = JSON.parse('{"__proto__":"line","some:odd key":"number"}');
  const v = cfg.createView(goodView({ forms }));
  assert.equal(Object.getPrototypeOf(v.forms), Object.prototype, 'prototype untouched');
  assert.equal(Object.hasOwn(v.forms, '__proto__'), true);
  cfg.close();
  const again = reopen();
  assert.equal(Object.hasOwn(again.getView(v.id).forms, '__proto__'), true);
  assert.equal(({}).line, undefined, 'global Object.prototype not polluted');
  again.close();
  assert.ok(readFileSync(path, 'utf8').includes('__proto__'));
});

test('views: results are copies', (t) => {
  const { cfg } = open(t);
  const v = cfg.createView(goodView());
  v.chips.push('ram');
  cfg.listViews()[0].forms['m01:cpu'] = 'cores';
  assert.deepEqual(cfg.getView(v.id).chips, ['cpu', 'gpu']);
  assert.equal(cfg.getView(v.id).forms['m01:cpu'], 'line');
});

test('views: input objects are not kept by reference', (t) => {
  const { cfg } = open(t);
  const input = goodView();
  const v = cfg.createView(input);
  input.chips.push('ram');
  input.forms['x:y'] = 'line';
  assert.deepEqual(cfg.getView(v.id).chips, ['cpu', 'gpu']);
});

test('views: they survive a restart exactly', (t) => {
  const e = open(t);
  const v = e.cfg.createView(goodView({ layout: { 'm01:cpu': { x: 0, y: 0, w: 4, h: 3 } }, deviceIds: ['m01', 'ghost'] }));
  e.cfg.close();
  const again = e.reopen();
  assert.deepEqual(again.listViews(), [v]);
  again.close();
});

test('views: a failed validation writes nothing', (t) => {
  const { cfg, path } = open(t);
  const before = readFileSync(path, 'utf8');
  expectCode(() => cfg.createView(goodView({ mode: 'nope' })), 'bad_request');
  assert.equal(readFileSync(path, 'utf8'), before);
});
