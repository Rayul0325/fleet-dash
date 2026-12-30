import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { encodeBucket, BucketReader, encodeProcs, decodeProcs } from './codec.js';

const stat = (count, sum, min, max) => ({ count, sum, min, max });

test('bucket codec: round trip keeps count, sum, min and max exactly', () => {
  const m = new Map([
    [7, stat(5, 0.1 + 0.2 + 0.3, 0.1, 0.3)],
    [2, stat(1, 123456789012, 123456789012, 123456789012)],
    [40000, stat(30, -4.5, -9.25, 3.125)],
  ]);
  const r = new BucketReader(encodeBucket(m));
  assert.equal(r.size, 3);
  for (const [sid, s] of m) assert.deepEqual(r.get(sid), s);
  assert.deepEqual([...r.all()].sort((a, b) => a[0] - b[0]).map((e) => e[0]), [2, 7, 40000]);
});

test('bucket codec: a series id that is not in the bucket gives null (never a zero stat)', () => {
  const r = new BucketReader(encodeBucket(new Map([[3, stat(1, 5, 5, 5)]])));
  assert.equal(r.get(4), null);
  assert.equal(r.get(0), null);
  assert.equal(r.get(65535), null);
  assert.equal(new BucketReader(encodeBucket(new Map())).get(1), null);
});

test('bucket codec: many values compress and still read back', () => {
  const m = new Map();
  for (let i = 0; i < 500; i++) m.set(i, stat(30, i * 30, i, i + 1));
  const blob = encodeBucket(m);
  assert.ok(blob.length < 500 * 28, `expected compression, got ${blob.length} bytes`);
  const r = new BucketReader(blob);
  assert.deepEqual(r.get(321), stat(30, 321 * 30, 321, 322));
});

test('bucket codec: rejects an unknown format byte', () => {
  assert.throws(() => new BucketReader(Buffer.from([9, 0, 0])), /format/);
});

test('procs codec: round trip, gpu null stays null', () => {
  const snap = {
    cpu: [{ name: 'node', pid: 10, cpu: 88.1, ram: 100, gpu: null }],
    ram: [{ name: 'chrome', pid: 11, cpu: null, ram: 5e9, gpu: 2 }],
    gpu: null,
  };
  assert.deepEqual(decodeProcs(encodeProcs(snap)), snap);
  const withGpu = { ...snap, gpu: [{ name: 'game', pid: 12, cpu: 1, ram: 2, gpu: 3 }] };
  assert.deepEqual(decodeProcs(encodeProcs(withGpu)), withGpu);
});

test('procs codec: only name, pid, cpu, ram, gpu are kept (no command lines)', () => {
  const snap = {
    cpu: [{ name: 'ssh', pid: 1, cpu: 1, ram: 1, gpu: null, cmd: 'ssh -i /secret/key host', args: ['-i', 'k'], command: 'x' }],
    ram: [],
    gpu: null,
  };
  const back = decodeProcs(encodeProcs(snap));
  assert.deepEqual(Object.keys(back.cpu[0]).sort(), ['cpu', 'gpu', 'name', 'pid', 'ram']);
  const stored = inflateSync(encodeProcs(snap)).toString('utf8');
  for (const leaked of ['secret', 'ssh -i', '"cmd"', 'args']) assert.ok(!stored.includes(leaked), `stored text contains ${leaked}`);
});
