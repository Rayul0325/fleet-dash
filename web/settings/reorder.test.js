import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planMove, sequenceAfter } from './reorder.js';

const list = (...orders) => orders.map((order, i) => ({ id: `d${i}`, order }));

test('distinct orders: the two neighbours swap their values', () => {
  const d = list(0, 1, 2, 3);
  const p = planMove(d, 'd1', -1);
  assert.deepEqual(p, [{ id: 'd1', order: 0 }, { id: 'd0', order: 1 }]);
  assert.deepEqual(sequenceAfter(d, p), ['d1', 'd0', 'd2', 'd3']);
  const q = planMove(d, 'd1', +1);
  assert.deepEqual(sequenceAfter(d, q), ['d0', 'd2', 'd1', 'd3']);
});

test('gaps in the numbering survive a swap', () => {
  const d = list(0, 5, 9);
  assert.deepEqual(planMove(d, 'd2', -1), [{ id: 'd2', order: 5 }, { id: 'd1', order: 9 }]);
});

test('the list is read in order-sorted form even when the input is not sorted', () => {
  const d = [{ id: 'b', order: 2 }, { id: 'a', order: 1 }, { id: 'c', order: 3 }];
  assert.deepEqual(sequenceAfter(d, planMove(d, 'b', -1)), ['b', 'a', 'c']);
});

test('moving past the ends or an unknown id does nothing', () => {
  const d = list(0, 1, 2);
  assert.deepEqual(planMove(d, 'd0', -1), []);
  assert.deepEqual(planMove(d, 'd2', +1), []);
  assert.deepEqual(planMove(d, 'nope', +1), []);
  assert.deepEqual(planMove(d, 'd1', 0), []);
  assert.deepEqual(planMove([], 'x', 1), []);
});

test('ties: the list is renumbered and only the changed devices are sent', () => {
  const d = list(0, 0, 0);
  const p = planMove(d, 'd2', -1);
  assert.deepEqual(sequenceAfter(d, p), ['d0', 'd2', 'd1']);
  // after the patches no two devices share an order
  const after = d.map((x) => ({ ...x, order: p.find((y) => y.id === x.id)?.order ?? x.order }));
  assert.equal(new Set(after.map((x) => x.order)).size, 3);
  assert.ok(p.length <= 3);
});

test('every single move from every position gives the intended sequence', () => {
  for (const orders of [[0, 1, 2, 3], [0, 2, 4, 6], [3, 7, 8, 20], [0, 0, 1, 2]]) {
    const d = list(...orders);
    for (const id of d.map((x) => x.id)) {
      for (const delta of [-1, 1]) {
        const base = sequenceAfter(d, []);
        const i = base.indexOf(id);
        const j = i + delta;
        const p = planMove(d, id, delta);
        if (j < 0 || j >= base.length) {
          assert.deepEqual(p, []);
          continue;
        }
        const want = [...base];
        [want[i], want[j]] = [want[j], want[i]];
        assert.deepEqual(sequenceAfter(d, p), want, `${JSON.stringify(orders)} ${id} ${delta}`);
      }
    }
  }
});
