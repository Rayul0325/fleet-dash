import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxesEqual, collectLayout, compactBoxes, describeBox, diffItems, keyboardEdit, sameLayout } from './grid-model.js';
import { computeLayout, overlaps, readingOrder } from '../app/layout.js';

const box = (x, y, w, h) => ({ x, y, w, h });

test('compactBoxes: the empty header rows of the automatic layout disappear, columns and sizes stay', () => {
  const auto = computeLayout({ mode: 'by-device', devices: [{ id: 'a' }, { id: 'b' }], chips: ['cpu', 'gpu', 'ram'] });
  assert.ok(Math.min(...auto.tiles.map((t) => t.y)) >= 1, 'the automatic layout leaves the header row empty');
  const out = compactBoxes(auto.tiles);
  assert.equal(Math.min(...Object.values(out).map((b) => b.y)), 0, 'starts at the top');
  for (const t of auto.tiles) {
    assert.equal(out[t.key].x, t.x);
    assert.equal(out[t.key].w, t.w);
    assert.equal(out[t.key].h, t.h);
    assert.ok(out[t.key].y <= t.y);
  }
  const all = Object.values(out);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) assert.ok(!overlaps(all[i], all[j]));
  // the reading order does not change
  const before = readingOrder(auto.tiles).map((t) => t.key);
  const after = readingOrder(Object.entries(out).map(([key, b]) => ({ key, ...b }))).map((t) => t.key);
  assert.deepEqual(after, before);
});

test('compactBoxes: tiles do not climb through each other', () => {
  const out = compactBoxes([{ key: 'a', ...box(0, 3, 6, 4) }, { key: 'b', ...box(0, 9, 6, 2) }, { key: 'c', ...box(6, 5, 6, 3) }]);
  assert.deepEqual(out.a, box(0, 0, 6, 4));
  assert.deepEqual(out.b, box(0, 4, 6, 2));
  assert.deepEqual(out.c, box(6, 0, 6, 3));
});

test('compactBoxes: the order of the input does not matter, the reading order decides who climbs first', () => {
  const out = compactBoxes([{ key: 'low', ...box(0, 9, 6, 2) }, { key: 'high', ...box(0, 3, 6, 4) }]);
  assert.deepEqual(out.high, box(0, 0, 6, 4), 'the tile that was higher stays on top');
  assert.deepEqual(out.low, box(0, 4, 6, 2));
});

test('keyboard: Alt + arrow moves one cell; the edges stop it', () => {
  assert.deepEqual(keyboardEdit(box(2, 2, 4, 3), { key: 'ArrowRight', altKey: true }), { box: box(3, 2, 4, 3), kind: 'move' });
  assert.deepEqual(keyboardEdit(box(2, 2, 4, 3), { key: 'ArrowUp', altKey: true }).box, box(2, 1, 4, 3));
  assert.equal(keyboardEdit(box(0, 2, 4, 3), { key: 'ArrowLeft', altKey: true }), null, 'left edge');
  assert.equal(keyboardEdit(box(8, 2, 4, 3), { key: 'ArrowRight', altKey: true }), null, 'right edge (12 columns)');
  assert.equal(keyboardEdit(box(2, 0, 4, 3), { key: 'ArrowUp', altKey: true }), null, 'top edge');
  assert.deepEqual(keyboardEdit(box(2, 5, 4, 3), { key: 'ArrowDown', altKey: true }).box, box(2, 6, 4, 3), 'down has no limit');
});

test('keyboard: Alt + Shift + arrow resizes; minimum size and the grid width are respected', () => {
  assert.deepEqual(keyboardEdit(box(2, 2, 4, 3), { key: 'ArrowRight', altKey: true, shiftKey: true }), { box: box(2, 2, 5, 3), kind: 'resize' });
  assert.deepEqual(keyboardEdit(box(2, 2, 4, 3), { key: 'ArrowDown', altKey: true, shiftKey: true }).box, box(2, 2, 4, 4));
  assert.equal(keyboardEdit(box(2, 2, 2, 3), { key: 'ArrowLeft', altKey: true, shiftKey: true }), null, 'not narrower than 2');
  assert.equal(keyboardEdit(box(2, 2, 4, 2), { key: 'ArrowUp', altKey: true, shiftKey: true }), null, 'not lower than 2');
  assert.equal(keyboardEdit(box(6, 2, 6, 3), { key: 'ArrowRight', altKey: true, shiftKey: true }), null, 'not beyond column 12');
});

test('keyboard: other keys and a missing modifier do nothing (plain arrows keep their normal job)', () => {
  assert.equal(keyboardEdit(box(2, 2, 4, 3), { key: 'ArrowRight' }), null);
  assert.equal(keyboardEdit(box(2, 2, 4, 3), { key: 'ArrowRight', shiftKey: true }), null);
  assert.equal(keyboardEdit(box(2, 2, 4, 3), { key: 'a', altKey: true }), null);
});

test('the position is announced in plain Korean, 1-based', () => {
  assert.equal(describeBox('m01 · CPU', box(3, 1, 4, 3), 'move'), 'm01 · CPU 칸을 옮겼습니다. 왼쪽에서 4번째 칸, 위에서 2번째 줄, 너비 4칸, 높이 3줄.');
  assert.match(describeBox('CPU', box(0, 0, 6, 2), 'resize'), /크기를 바꿨습니다/);
  assert.equal(describeBox('CPU', box(0, 0, 6, 2)), 'CPU 칸. 왼쪽에서 1번째 칸, 위에서 1번째 줄, 너비 6칸, 높이 2줄.');
});

test('diffItems: tiles added by the selection are added, dropped ones removed, moved ones moved', () => {
  const current = new Map([['a', box(0, 0, 6, 4)], ['b', box(6, 0, 6, 4)], ['c', box(0, 4, 6, 4)]]);
  const target = [{ key: 'a', ...box(0, 0, 6, 4) }, { key: 'b', ...box(0, 4, 6, 4) }, { key: 'd', ...box(0, 8, 6, 4) }];
  const d = diffItems(current, target);
  assert.deepEqual(d.add.map((t) => t.key), ['d']);
  assert.deepEqual(d.remove, ['c']);
  assert.deepEqual(d.move.map((t) => t.key), ['b']);
  assert.deepEqual(diffItems(new Map([['a', box(0, 0, 6, 4)]]), [{ key: 'a', ...box(0, 0, 6, 4) }]), { add: [], remove: [], move: [] });
});

test('collectLayout, sameLayout, boxesEqual', () => {
  const l = collectLayout([{ key: 'a', x: 0, y: 1, w: 2, h: 3, extra: 1 }]);
  assert.deepEqual(l, { a: box(0, 1, 2, 3) });
  assert.equal(sameLayout(l, { a: box(0, 1, 2, 3) }), true);
  assert.equal(sameLayout(l, { a: box(0, 1, 2, 4) }), false);
  assert.equal(sameLayout(l, { a: box(0, 1, 2, 3), b: box(0, 0, 1, 1) }), false);
  assert.equal(sameLayout(null, null), true);
  assert.equal(sameLayout(null, l), false);
  assert.equal(boxesEqual(box(1, 2, 3, 4), box(1, 2, 3, 4)), true);
});
