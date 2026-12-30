// Binary layouts used inside the history file.
//
// One value bucket (one device, one time slot) is ONE row holding every value name of that slot,
// not one row per value: with a few hundred value names and 30 days that is the difference between
// tens of millions of rows and about a hundred thousand.
//
// Bucket blob, columnar so a reader can pick single series without decoding the others:
//   byte 0        format: 1 = body as is, 2 = body deflated
//   body          u16 n | u16 sid[n] (ascending) | u32 count[n] | f64 sum[n] | f64 min[n] | f64 max[n]
// `sum` (not the average) is kept so that buckets can be merged exactly: the average of a group of
// buckets is the sum of sums divided by the sum of counts.

import { deflateSync, inflateSync } from 'node:zlib';

const FMT_RAW = 1;
const FMT_DEFLATE = 2;

/**
 * @typedef {{count:number,sum:number,min:number,max:number}} Stat statistics of one value name in one bucket
 */

/**
 * Encode a bucket.
 * @param {Map<number, Stat>} stats value-name id -> statistics (ids are 0..65535)
 * @returns {Buffer}
 */
export function encodeBucket(stats) {
  const entries = [...stats].sort((a, b) => a[0] - b[0]);
  const n = entries.length;
  if (n > 0xffff) throw new RangeError('bucket_too_large');
  const body = Buffer.allocUnsafe(2 + n * (2 + 4 + 8 * 3));
  const cntOff = 2 + 2 * n;
  const sumOff = cntOff + 4 * n;
  const minOff = sumOff + 8 * n;
  const maxOff = minOff + 8 * n;
  body.writeUInt16LE(n, 0);
  for (let i = 0; i < n; i++) {
    const [sid, s] = entries[i];
    body.writeUInt16LE(sid, 2 + 2 * i);
    body.writeUInt32LE(s.count, cntOff + 4 * i);
    body.writeDoubleLE(s.sum, sumOff + 8 * i);
    body.writeDoubleLE(s.min, minOff + 8 * i);
    body.writeDoubleLE(s.max, maxOff + 8 * i);
  }
  const packed = deflateSync(body);
  if (packed.length < body.length) return Buffer.concat([Buffer.from([FMT_DEFLATE]), packed]);
  return Buffer.concat([Buffer.from([FMT_RAW]), body]);
}

/** Random access to one stored bucket. */
export class BucketReader {
  /** @param {Uint8Array} blob a value returned by {@link encodeBucket} */
  constructor(blob) {
    const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    const fmt = buf[0];
    if (fmt === FMT_DEFLATE) this.body = inflateSync(buf.subarray(1));
    else if (fmt === FMT_RAW) this.body = buf.subarray(1);
    else throw new Error(`unknown bucket format ${fmt}`);
    this.size = this.body.readUInt16LE(0);
    this.cntOff = 2 + 2 * this.size;
    this.sumOff = this.cntOff + 4 * this.size;
    this.minOff = this.sumOff + 8 * this.size;
    this.maxOff = this.minOff + 8 * this.size;
  }

  /**
   * @param {number} sid value-name id
   * @returns {Stat|null} null when the bucket holds no sample of that name
   */
  get(sid) {
    let lo = 0;
    let hi = this.size - 1;
    const b = this.body;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = b.readUInt16LE(2 + 2 * mid);
      if (v === sid) return this.#at(mid);
      if (v < sid) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }

  /** @returns {Map<number, Stat>} every value in the bucket */
  all() {
    const m = new Map();
    for (let i = 0; i < this.size; i++) m.set(this.body.readUInt16LE(2 + 2 * i), this.#at(i));
    return m;
  }

  #at(i) {
    const b = this.body;
    return {
      count: b.readUInt32LE(this.cntOff + 4 * i),
      sum: b.readDoubleLE(this.sumOff + 8 * i),
      min: b.readDoubleLE(this.minOff + 8 * i),
      max: b.readDoubleLE(this.maxOff + 8 * i),
    };
  }
}

// ------------------------------------------------------------------ process snapshots

const isRows = (x) => Array.isArray(x) && x.every((r) => r && typeof r === 'object' && typeof r.name === 'string' && Number.isInteger(r.pid));

/**
 * @typedef {{name:string,pid:number,cpu:number|null,ram:number|null,gpu:number|null}} ProcRow
 * @typedef {{cpu:ProcRow[],ram:ProcRow[],gpu:ProcRow[]|null}} ProcSnapshot
 */

/** Keep exactly the five fields of a process row: never a command line. */
const slim = (r) => [r.name, r.pid, r.cpu ?? null, r.ram ?? null, r.gpu ?? null];
const fat = (a) => ({ name: a[0], pid: a[1], cpu: a[2], ram: a[3], gpu: a[4] });

/**
 * Encode a process snapshot (names only, deflated JSON).
 * @param {ProcSnapshot} snap
 * @returns {Buffer}
 * @throws {TypeError} when the snapshot is malformed
 */
export function encodeProcs(snap) {
  if (!snap || !isRows(snap.cpu) || !isRows(snap.ram) || !(snap.gpu === null || snap.gpu === undefined || isRows(snap.gpu))) {
    throw new TypeError('bad process snapshot');
  }
  const json = JSON.stringify([snap.cpu.map(slim), snap.ram.map(slim), snap.gpu ? snap.gpu.map(slim) : null]);
  return deflateSync(Buffer.from(json, 'utf8'));
}

/**
 * @param {Uint8Array} blob a value returned by {@link encodeProcs}
 * @returns {ProcSnapshot}
 */
export function decodeProcs(blob) {
  const [cpu, ram, gpu] = JSON.parse(inflateSync(blob).toString('utf8'));
  return { cpu: cpu.map(fat), ram: ram.map(fat), gpu: gpu ? gpu.map(fat) : null };
}
