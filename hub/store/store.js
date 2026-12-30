// History store: values in buckets, process snapshots, warning log, retention. One SQLite file.
//
// Storage layout (see README.md for the size estimate):
//   b_mid   one row per (device, 10 s slot)   kept midRetentionMs (48 h)
//   b_long  one row per (device, 1 min slot)  kept until retention ends
//   procs   one row per (device, 1 min slot)  top-process snapshot
//   warnings, devices, series (name dictionary), meta
// The newest 10 minutes of raw samples live only in memory (a "ring" per device).

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULTS, WARNING_STATES, isValidDeviceId, isValidSeriesName } from '../contract.js';
import { BucketReader, decodeProcs, encodeBucket, encodeProcs } from './codec.js';
import { chooseStep } from './steps.js';

const DAY_MS = 86_400_000;
const SID_MAX = 0xffff;
const DEFAULT_PAGE_SIZE = 4_096; // measured: 4 KiB pages waste the least with ~1 KB bucket rows
const ROW_PAGE = 2_000; // rows read per round trip when a long window is scanned

/**
 * @typedef {Object} StoreOptions
 * @property {() => number} [now] clock in ms since the epoch (tests inject one). Default `Date.now`
 * @property {number} [liveWindowMs] raw samples kept in memory. Default `DEFAULTS.liveWindowMs` (10 min)
 * @property {number} [rawStepMs] spacing of the raw samples the caller ingests; reported as `step` for
 *   queries answered from memory. Default `DEFAULTS.fastIntervalMs` (2 s)
 * @property {number} [midBucketMs] Default `DEFAULTS.midBucketMs` (10 s)
 * @property {number} [midRetentionMs] how long 10 s buckets are kept. Default `DEFAULTS.midRetentionMs` (48 h)
 * @property {number} [longBucketMs] Default `DEFAULTS.longBucketMs` (1 min)
 * @property {number} [retentionDays] how long everything is kept. Default `DEFAULTS.retentionDays` (30).
 *   Automatic maintenance enforces it: ALWAYS pass the configured value when opening
 * @property {number} [procsBucketMs] one process snapshot is kept per slot of this length. Default 1 min
 * @property {number} [procsLookupWindowMs] how far from the asked time a snapshot may be. Default 2 min
 * @property {number} [historyPointsMin] lower end of the point count aimed at. Default 300
 * @property {number} [historyPointsMax] upper end. Default 1000
 * @property {boolean} [autoMaintain] expire old data by itself while ingesting. Default true
 * @property {number} [maintainIntervalMs] how often (by the clock) that happens. Default 1 h
 * @property {number} [pageSize] SQLite page size for a NEW file (power of two). Default 4096
 */

/**
 * @typedef {Object} Warning a warning record (spec section 8)
 * @property {number} id
 * @property {string} deviceId
 * @property {string} ruleId
 * @property {string} series
 * @property {'active'|'cleared'|'unknown'} state
 * @property {number} startedAt
 * @property {number|null} endedAt
 * @property {number|null} peak
 */

/**
 * @typedef {Object} HistoryResult
 * @property {number} step spacing of the points in ms
 * @property {Record<string, Array<[number, number, number, number]>>} series value name -> points
 *   `[ts, avg, min, max]`, ascending by `ts`. `ts` is the START of the point's time slot (for raw
 *   in-memory points: the sample time). A period without data has no point.
 */

function pos(name, v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new TypeError(`${name} must be a positive number`);
  return v;
}

/** The history store. Create it with {@link openStore}. */
export class HistoryStore {
  #db;
  #file;
  #o;
  #closed = false;
  /** @type {Map<string, number>} device name -> numeric id */
  #devIds = new Map();
  /** @type {Map<string, number>} value name -> numeric id */
  #sids = new Map();
  /** @type {Map<string, DevState>} */
  #devs = new Map();
  #lastMaintain = -Infinity;
  #st = {};

  /**
   * @param {string} file path of the database file (created with its folder when missing)
   * @param {StoreOptions} [opts]
   */
  constructor(file, opts = {}) {
    this.#file = file;
    this.#o = {
      now: opts.now ?? Date.now,
      liveWindowMs: pos('liveWindowMs', opts.liveWindowMs ?? DEFAULTS.liveWindowMs),
      rawStepMs: pos('rawStepMs', opts.rawStepMs ?? DEFAULTS.fastIntervalMs),
      midBucketMs: pos('midBucketMs', opts.midBucketMs ?? DEFAULTS.midBucketMs),
      midRetentionMs: pos('midRetentionMs', opts.midRetentionMs ?? DEFAULTS.midRetentionMs),
      longBucketMs: pos('longBucketMs', opts.longBucketMs ?? DEFAULTS.longBucketMs),
      retentionDays: pos('retentionDays', opts.retentionDays ?? DEFAULTS.retentionDays),
      procsBucketMs: pos('procsBucketMs', opts.procsBucketMs ?? DEFAULTS.procsHistoryIntervalMs),
      procsLookupWindowMs: pos('procsLookupWindowMs', opts.procsLookupWindowMs ?? DEFAULTS.procsLookupWindowMs),
      historyPointsMin: pos('historyPointsMin', opts.historyPointsMin ?? DEFAULTS.historyPointsMin),
      historyPointsMax: pos('historyPointsMax', opts.historyPointsMax ?? DEFAULTS.historyPointsMax),
      autoMaintain: opts.autoMaintain ?? true,
      maintainIntervalMs: pos('maintainIntervalMs', opts.maintainIntervalMs ?? 3_600_000),
      pageSize: opts.pageSize ?? DEFAULT_PAGE_SIZE,
    };
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.#db = new DatabaseSync(file);
    try {
      this.#initSchema();
    } catch (err) {
      this.#db.close();
      throw err;
    }
  }

  // ---------------------------------------------------------------- schema

  #initSchema() {
    const db = this.#db;
    // page size and auto_vacuum only take effect on a brand-new file, and before WAL is switched on
    db.exec(`PRAGMA page_size = ${Number(this.#o.pageSize) | 0}`);
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('PRAGMA busy_timeout = 5000');
    // WAL + synchronous NORMAL: a killed process never leaves a torn file (a power cut may lose the
    // last committed transactions, never corrupt the file)
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS series (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS b_mid (dev INTEGER NOT NULL, ts INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (dev, ts));
      CREATE TABLE IF NOT EXISTS b_long (dev INTEGER NOT NULL, ts INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (dev, ts));
      CREATE TABLE IF NOT EXISTS procs (dev INTEGER NOT NULL, bucket INTEGER NOT NULL, ts INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (dev, bucket));
      CREATE TABLE IF NOT EXISTS warnings (
        id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, rule_id TEXT NOT NULL, series TEXT NOT NULL,
        state TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, peak REAL);
      CREATE INDEX IF NOT EXISTS warnings_started ON warnings (started_at);
    `);
    const ver = db.prepare('PRAGMA user_version').get().user_version;
    if (ver > 1) throw new Error(`history file has a newer layout (version ${ver})`);
    if (ver === 0) db.exec('PRAGMA user_version = 1');

    // bucket sizes are part of the file: a file written with other sizes would be read wrongly
    const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
    const putMeta = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)');
    for (const k of ['midBucketMs', 'longBucketMs', 'procsBucketMs']) {
      putMeta.run(k, String(this.#o[k]));
      const have = Number(getMeta.get(k).value);
      if (have !== this.#o[k]) {
        throw new Error(`history file was written with ${k}=${have}, but ${k}=${this.#o[k]} was asked for (bucket sizes cannot change on an existing file)`);
      }
    }

    const p = (sql) => db.prepare(sql);
    this.#st = {
      devByName: p('SELECT id FROM devices WHERE name = ?'),
      devInsert: p('INSERT OR IGNORE INTO devices (name) VALUES (?)'),
      sidByName: p('SELECT id FROM series WHERE name = ?'),
      sidInsert: p('INSERT INTO series (name) VALUES (?)'),
      get: { mid: p('SELECT data FROM b_mid WHERE dev = ? AND ts = ?'), long: p('SELECT data FROM b_long WHERE dev = ? AND ts = ?') },
      put: {
        mid: p('INSERT INTO b_mid (dev, ts, data) VALUES (?, ?, ?) ON CONFLICT (dev, ts) DO UPDATE SET data = excluded.data'),
        long: p('INSERT INTO b_long (dev, ts, data) VALUES (?, ?, ?) ON CONFLICT (dev, ts) DO UPDATE SET data = excluded.data'),
      },
      scan: {
        mid: p('SELECT ts, data FROM b_mid WHERE dev = ? AND ts >= ? AND ts <= ? ORDER BY ts LIMIT ?'),
        long: p('SELECT ts, data FROM b_long WHERE dev = ? AND ts >= ? AND ts <= ? ORDER BY ts LIMIT ?'),
      },
      midBefore: p('SELECT 1 AS x FROM b_mid WHERE dev = ? AND ts >= ? AND ts < ? LIMIT 1'),
      procPut: p('INSERT OR IGNORE INTO procs (dev, bucket, ts, data) VALUES (?, ?, ?, ?)'),
      procNear: p('SELECT ts, data FROM procs WHERE dev = ? AND bucket >= ? AND bucket <= ? ORDER BY bucket'),
      warnInsert: p('INSERT INTO warnings (device_id, rule_id, series, state, started_at, ended_at, peak) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      warnGet: p('SELECT * FROM warnings WHERE id = ?'),
      warnSince: p('SELECT * FROM warnings WHERE started_at >= ?1 OR ended_at IS NULL OR ended_at >= ?1 ORDER BY started_at DESC, id DESC'),
      warnOpen: p("SELECT * FROM warnings WHERE state IN ('active', 'unknown') ORDER BY started_at DESC, id DESC"),
      warnOpenDev: p("SELECT * FROM warnings WHERE state IN ('active', 'unknown') AND device_id = ? ORDER BY started_at DESC, id DESC"),
    };
  }

  #assertOpen() {
    if (this.#closed) throw new Error('store is closed');
  }

  // ---------------------------------------------------------------- id dictionaries

  /** @returns {number|null} */
  #deviceId(name, create) {
    let id = this.#devIds.get(name);
    if (id !== undefined) return id;
    let row = this.#st.devByName.get(name);
    if (!row && create) {
      this.#st.devInsert.run(name);
      row = this.#st.devByName.get(name);
    }
    if (!row) return null;
    this.#devIds.set(name, row.id);
    return row.id;
  }

  /** @returns {number|null} */
  #sidOf(name, create) {
    let id = this.#sids.get(name);
    if (id !== undefined) return id;
    let row = this.#st.sidByName.get(name);
    if (!row && create) {
      const next = this.#db.prepare('SELECT COALESCE(MAX(id), -1) + 1 AS n FROM series').get().n;
      if (next > SID_MAX) throw new Error('too many distinct value names');
      this.#st.sidInsert.run(name);
      row = this.#st.sidByName.get(name);
    }
    if (!row) return null;
    this.#sids.set(name, row.id);
    return row.id;
  }

  // ---------------------------------------------------------------- ingest

  /**
   * Ingest one sample of one device.
   *
   * Only numbers are stored. A name listed in `failed` is NOT a sample (even if it also appears in
   * `values`); a value that is not a finite number is rejected. Neither is ever stored as zero and
   * neither creates a point. Values go to the in-memory live window and into the open 10 s and
   * 1-minute buckets; a bucket is written to the file when the first sample of the next slot
   * arrives (or on {@link HistoryStore#flush}).
   *
   * @param {string} deviceId device id (contract `isValidDeviceId`)
   * @param {number} ts sample time in ms since the epoch
   * @param {Record<string, number>} values value name -> number, hub-computed names included
   * @param {readonly string[]} [failed] names whose read failed this round
   * @returns {{stored: number, rejected: string[]}} how many values were stored and which names
   *   were refused (invalid name or not a finite number); names in `failed` are not "rejected"
   * @throws {TypeError} when `deviceId`, `ts` or `values` is unusable
   * @throws {Error} when the store is closed
   */
  ingest(deviceId, ts, values, failed = []) {
    this.#assertOpen();
    if (!isValidDeviceId(deviceId)) throw new TypeError('invalid device id');
    if (typeof ts !== 'number' || !Number.isFinite(ts)) throw new TypeError('ts must be a finite number');
    if (typeof values !== 'object' || values === null || Array.isArray(values)) throw new TypeError('values must be an object');
    const failedSet = new Set(failed);
    const rejected = [];
    /** @type {Map<number, number>} */
    const take = new Map();
    for (const [name, v] of Object.entries(values)) {
      if (failedSet.has(name)) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || !isValidSeriesName(name)) {
        rejected.push(name);
        continue;
      }
      take.set(/** @type {number} */ (this.#sidOf(name, true)), v);
    }
    if (take.size === 0) return { stored: 0, rejected };

    const dev = this.#devState(deviceId);
    this.#pushRing(dev, ts, take);
    this.#accumulate(dev, 'mid', ts, take);
    this.#accumulate(dev, 'long', ts, take);
    if (this.#o.autoMaintain) {
      const n = this.#o.now();
      if (n - this.#lastMaintain >= this.#o.maintainIntervalMs) {
        this.#lastMaintain = n;
        this.maintain();
      }
    }
    return { stored: take.size, rejected };
  }

  /** @returns {DevState} */
  #devState(deviceId) {
    let s = this.#devs.get(deviceId);
    if (!s) {
      s = { name: deviceId, id: /** @type {number} */ (this.#deviceId(deviceId, true)), ring: [], ringSince: Infinity, newest: -Infinity, mid: null, long: null };
      this.#devs.set(deviceId, s);
    }
    return s;
  }

  #pushRing(dev, ts, take) {
    const ring = dev.ring;
    let i = ring.length;
    while (i > 0 && ring[i - 1].ts > ts) i--;
    ring.splice(i, 0, { ts, v: take });
    if (ts > dev.newest) dev.newest = ts;
    if (ts < dev.ringSince) dev.ringSince = ts;
    const horizon = dev.newest - this.#o.liveWindowMs;
    let drop = 0;
    while (drop < ring.length && ring[drop].ts < horizon) drop++;
    if (drop) ring.splice(0, drop);
  }

  #accumulate(dev, tier, ts, take) {
    const size = tier === 'mid' ? this.#o.midBucketMs : this.#o.longBucketMs;
    const start = Math.floor(ts / size) * size;
    let acc = dev[tier];
    if (!acc || acc.start !== start) {
      if (acc) this.#writeAcc(dev, tier, acc);
      acc = this.#openAcc(dev, tier, start);
      dev[tier] = acc;
    }
    const m = acc.stats;
    for (const [sid, v] of take) {
      const e = m.get(sid);
      if (e) {
        e.count++;
        e.sum += v;
        if (v < e.min) e.min = v;
        if (v > e.max) e.max = v;
      } else {
        m.set(sid, { count: 1, sum: v, min: v, max: v });
      }
    }
    acc.dirty = true;
  }

  /** Open a bucket; when the file already has a row for this slot (earlier flush, restart) continue it. */
  #openAcc(dev, tier, start) {
    const row = this.#st.get[tier].get(dev.id, start);
    return { start, stats: row ? new BucketReader(row.data).all() : new Map(), dirty: false };
  }

  #writeAcc(dev, tier, acc) {
    if (!acc.dirty) return;
    this.#st.put[tier].run(dev.id, acc.start, encodeBucket(acc.stats));
    acc.dirty = false;
  }

  /**
   * Write every open bucket to the file now. The bucket stays open: later samples of the same slot
   * are merged into it and the row is rewritten. Call it on a timer and before a planned stop; a
   * hard stop loses at most what was ingested since the last flush or bucket rollover.
   * @returns {void}
   */
  flush() {
    this.#assertOpen();
    this.#tx(() => {
      for (const dev of this.#devs.values()) {
        if (dev.mid) this.#writeAcc(dev, 'mid', dev.mid);
        if (dev.long) this.#writeAcc(dev, 'long', dev.long);
      }
    });
  }

  /** Flush, fold the write-ahead log into the main file and close the file. Safe to call twice. @returns {void} */
  close() {
    if (this.#closed) return;
    this.flush();
    try {
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      this.#closed = true;
      this.#db.close();
    }
  }

  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.#db.exec('COMMIT');
      return r;
    } catch (err) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        /* nothing to roll back */
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- history query

  /**
   * Values of one device over a time window.
   *
   * The data source is chosen by the window: the in-memory samples (original spacing, `step` =
   * `rawStepMs`) when the window starts within the last `liveWindowMs` of the clock; otherwise the 10 s buckets when the
   * window starts within `midRetentionMs`; otherwise the 1-minute buckets. Sources are regrouped
   * into a round `step` giving about 300..1000 points (`points` is the number aimed at, clamped
   * into that range). Regrouping keeps the min of mins and max of maxes and weights the average by
   * sample count. A slot without data has no point; a failed read is not a sample.
   *
   * @param {{deviceId: string, series: readonly string[], from: number, to: number, points?: number}} q
   *   `from`/`to` in ms, inclusive; only slots starting inside them are returned
   * @returns {HistoryResult} every requested name is a key; one without data has `[]`
   * @throws {TypeError} when `series` is not an array or `from`/`to` are not numbers
   * @throws {RangeError} when `from` is after `to`
   */
  history({ deviceId, series, from, to, points }) {
    this.#assertOpen();
    if (!Array.isArray(series)) throw new TypeError('series must be an array of value names');
    if (![from, to].every((x) => typeof x === 'number' && Number.isFinite(x))) throw new TypeError('from and to must be numbers');
    if (from > to) throw new RangeError('from is after to');
    const o = this.#o;
    const dev = this.#devs.get(deviceId);
    const devId = dev ? dev.id : this.#deviceId(deviceId, false);

    // 1. which data answers this window
    /** @type {'ring'|'mid'|'long'} */
    let source = 'long';
    if (dev && dev.ring.length && from >= o.now() - o.liveWindowMs) {
      // memory holds every sample since this process started ingesting the device; before that only
      // buckets exist, so use memory only when no stored 10 s bucket precedes it inside the window
      const sinceBucket = Math.floor(dev.ringSince / o.midBucketMs) * o.midBucketMs;
      if (from >= dev.ringSince || !this.#st.midBefore.get(dev.id, from, sinceBucket)) source = 'ring';
    }
    if (source !== 'ring') source = from >= o.now() - o.midRetentionMs ? 'mid' : 'long';
    const resolution = source === 'ring' ? o.rawStepMs : source === 'mid' ? o.midBucketMs : o.longBucketMs;

    // 2. spacing of the answer
    const lo = Math.min(o.historyPointsMin, o.historyPointsMax);
    const hi = Math.max(o.historyPointsMin, o.historyPointsMax);
    const desired = Math.min(hi, Math.max(lo, Number.isFinite(points) ? /** @type {number} */ (points) : Math.round((lo + hi) / 2)));
    const step = chooseStep({ windowMs: to - from, resolutionMs: resolution, desiredPoints: desired, minPoints: lo, maxPoints: hi });

    // 3. gather
    const wanted = series.map((name) => (typeof name === 'string' ? this.#sidOf(name, false) : null));
    /** @type {Array<Map<number, Stat>>} */
    const groups = wanted.map(() => new Map());
    const add = (key, getStat) => {
      for (let i = 0; i < wanted.length; i++) {
        if (wanted[i] === null) continue;
        const s = getStat(wanted[i]);
        if (!s) continue;
        const g = groups[i];
        const e = g.get(key);
        if (!e) g.set(key, { count: s.count, sum: s.sum, min: s.min, max: s.max });
        else {
          e.count += s.count;
          e.sum += s.sum;
          if (s.min < e.min) e.min = s.min;
          if (s.max > e.max) e.max = s.max;
        }
      }
    };

    if (devId !== null && wanted.some((w) => w !== null)) {
      if (source === 'ring' && dev) {
        for (const r of dev.ring) {
          if (r.ts < from || r.ts > to) continue;
          const key = step === resolution ? r.ts : Math.floor(r.ts / step) * step;
          add(key, (sid) => {
            const v = r.v.get(sid);
            return v === undefined ? null : { count: 1, sum: v, min: v, max: v };
          });
        }
      } else {
        const tier = /** @type {'mid'|'long'} */ (source);
        const open = dev?.[tier] ?? null;
        let cursor = from;
        for (;;) {
          const rows = this.#st.scan[tier].all(devId, cursor, to, ROW_PAGE);
          for (const row of rows) {
            if (open && row.ts === open.start) continue; // the open bucket in memory is the newer, complete version
            const rd = new BucketReader(row.data);
            add(Math.floor(row.ts / step) * step, (sid) => rd.get(sid));
          }
          if (rows.length < ROW_PAGE) break;
          cursor = rows[rows.length - 1].ts + 1;
        }
        if (open && open.start >= from && open.start <= to) add(Math.floor(open.start / step) * step, (sid) => open.stats.get(sid) ?? null);
      }
    }

    /** @type {HistoryResult['series']} */
    const out = {};
    series.forEach((name, i) => {
      const pts = [];
      for (const [ts, s] of groups[i]) {
        const avg = Math.min(s.max, Math.max(s.min, s.sum / s.count));
        pts.push([ts, avg, s.min, s.max]);
      }
      pts.sort((a, b) => a[0] - b[0]);
      out[name] = /** @type {Array<[number, number, number, number]>} */ (pts);
    });
    return { step, series: out };
  }

  // ---------------------------------------------------------------- process snapshots

  /**
   * Store a top-process snapshot. At most one is kept per device per `procsBucketMs` slot (1 min):
   * the first one of a slot wins and later ones are ignored, so the caller may offer every snapshot
   * it receives. Only name, pid, cpu, ram and gpu of each row are kept (never a command line).
   *
   * @param {string} deviceId
   * @param {number} ts snapshot time in ms
   * @param {import('./codec.js').ProcSnapshot} snapshot `{cpu:[], ram:[], gpu:[]|null}` with rows `{name,pid,cpu,ram,gpu}`
   * @returns {boolean} true when stored, false when the slot already had a snapshot
   * @throws {TypeError} when an argument or the snapshot shape is invalid
   */
  saveProcs(deviceId, ts, snapshot) {
    this.#assertOpen();
    if (!isValidDeviceId(deviceId)) throw new TypeError('invalid device id');
    if (typeof ts !== 'number' || !Number.isFinite(ts)) throw new TypeError('ts must be a finite number');
    const blob = encodeProcs(snapshot);
    const b = this.#o.procsBucketMs;
    const r = this.#st.procPut.run(this.#deviceId(deviceId, true), Math.floor(ts / b) * b, ts, blob);
    return r.changes > 0;
  }

  /**
   * The stored snapshot nearest to a time.
   * @param {string} deviceId
   * @param {number} at ms
   * @param {{windowMs?: number}} [opt] `windowMs`: how far away a snapshot may be (default 2 min)
   * @returns {({ts: number} & import('./codec.js').ProcSnapshot)|null} null when none lies within the window
   */
  getProcs(deviceId, at, opt = {}) {
    this.#assertOpen();
    const w = opt.windowMs ?? this.#o.procsLookupWindowMs;
    const devId = this.#deviceId(deviceId, false);
    if (devId === null) return null;
    const b = this.#o.procsBucketMs;
    const rows = this.#st.procNear.all(devId, Math.floor((at - w) / b) * b, Math.floor((at + w) / b) * b);
    let best = null;
    for (const r of rows) {
      const d = Math.abs(r.ts - at);
      if (d > w) continue;
      if (!best || d < best.d) best = { d, r };
    }
    return best ? { ts: best.r.ts, ...decodeProcs(best.r.data) } : null;
  }

  // ---------------------------------------------------------------- warnings

  #warn(row) {
    return row
      ? { id: row.id, deviceId: row.device_id, ruleId: row.rule_id, series: row.series, state: row.state, startedAt: row.started_at, endedAt: row.ended_at, peak: row.peak }
      : null;
  }

  /**
   * Insert a warning record.
   * @param {{deviceId: string, ruleId: string, series: string, state?: 'active'|'cleared'|'unknown', startedAt: number, endedAt?: number|null, peak?: number|null}} w
   *   `state` defaults to `active`
   * @returns {Warning} the stored record including its new `id`
   * @throws {TypeError} when a field is missing, or `state` is not one of the three
   */
  addWarning(w) {
    this.#assertOpen();
    const state = w.state ?? 'active';
    if (!WARNING_STATES.includes(state)) throw new TypeError(`unknown warning state ${state}`);
    for (const k of ['deviceId', 'ruleId', 'series']) if (typeof w[k] !== 'string' || w[k] === '') throw new TypeError(`${k} is required`);
    if (!Number.isFinite(w.startedAt)) throw new TypeError('startedAt must be a number');
    const endedAt = w.endedAt ?? null;
    const peak = w.peak ?? null;
    if (endedAt !== null && !Number.isFinite(endedAt)) throw new TypeError('endedAt must be a number or null');
    if (peak !== null && !Number.isFinite(peak)) throw new TypeError('peak must be a number or null');
    const r = this.#st.warnInsert.run(w.deviceId, w.ruleId, w.series, state, w.startedAt, endedAt, peak);
    return /** @type {Warning} */ (this.#warn(this.#st.warnGet.get(Number(r.lastInsertRowid))));
  }

  /**
   * Change a warning's state, end time and/or peak. Fields not mentioned stay as they are.
   * @param {number} id
   * @param {{state?: 'active'|'cleared'|'unknown', endedAt?: number|null, peak?: number|null}} patch
   * @returns {Warning|null} the updated record, or null when there is no warning with that id
   * @throws {TypeError} when a value is invalid
   */
  updateWarning(id, patch) {
    this.#assertOpen();
    const sets = [];
    const args = [];
    if (patch.state !== undefined) {
      if (!WARNING_STATES.includes(patch.state)) throw new TypeError(`unknown warning state ${patch.state}`);
      sets.push('state = ?');
      args.push(patch.state);
    }
    for (const [key, col] of [['endedAt', 'ended_at'], ['peak', 'peak']]) {
      if (patch[key] === undefined) continue;
      if (patch[key] !== null && !Number.isFinite(patch[key])) throw new TypeError(`${key} must be a number or null`);
      sets.push(`${col} = ?`);
      args.push(patch[key]);
    }
    if (sets.length) this.#db.prepare(`UPDATE warnings SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    return this.#warn(this.#st.warnGet.get(id));
  }

  /**
   * Warnings that were on screen at or after `since`: started at/after it, still not ended, or ended
   * at/after it. Newest start first; ordering "active first" is left to the caller.
   * @param {number} since ms
   * @returns {Warning[]}
   */
  warningsSince(since) {
    this.#assertOpen();
    return this.#st.warnSince.all(since).map((r) => this.#warn(r));
  }

  /**
   * Warnings whose state is `active` or `unknown`.
   * @param {string} [deviceId] only this device's
   * @returns {Warning[]}
   */
  openWarnings(deviceId) {
    this.#assertOpen();
    const rows = deviceId === undefined ? this.#st.warnOpen.all() : this.#st.warnOpenDev.all(deviceId);
    return rows.map((r) => this.#warn(r));
  }

  // ---------------------------------------------------------------- retention

  /**
   * What shortening the retention to `days` would erase, without erasing anything.
   * Counts the devices that have values, process snapshots or ended warnings older than the cutoff.
   * @param {number} days retention in days (fractions allowed)
   * @returns {{olderThanDays: number, deviceCount: number, oldestTs: number|null}} `oldestTs` is
   *   the oldest time among the records that would be erased, null when nothing would be
   */
  previewRetention(days) {
    this.#assertOpen();
    const cutoff = this.#cutoff(days);
    const o = this.#o;
    const names = new Set();
    let oldest = Infinity;
    const take = (row) => {
      if (row && row.oldest !== null) oldest = Math.min(oldest, row.oldest);
    };
    for (const [tbl, size] of [['b_long', o.longBucketMs], ['b_mid', o.midBucketMs]]) {
      for (const r of this.#db.prepare(`SELECT d.name AS name FROM ${tbl} t JOIN devices d ON d.id = t.dev WHERE t.ts <= ? GROUP BY d.name`).all(cutoff - size)) names.add(r.name);
      take(this.#db.prepare(`SELECT MIN(ts) AS oldest FROM ${tbl} WHERE ts <= ?`).get(cutoff - size));
    }
    for (const r of this.#db.prepare('SELECT d.name AS name FROM procs t JOIN devices d ON d.id = t.dev WHERE t.ts < ? GROUP BY d.name').all(cutoff)) names.add(r.name);
    take(this.#db.prepare('SELECT MIN(ts) AS oldest FROM procs WHERE ts < ?').get(cutoff));
    const wc = "(state = 'cleared' OR ended_at IS NOT NULL) AND COALESCE(ended_at, started_at) < ?";
    for (const r of this.#db.prepare(`SELECT device_id AS name FROM warnings WHERE ${wc} GROUP BY device_id`).all(cutoff)) names.add(r.name);
    take(this.#db.prepare(`SELECT MIN(started_at) AS oldest FROM warnings WHERE ${wc}`).get(cutoff));
    return { olderThanDays: days, deviceCount: names.size, oldestTs: Number.isFinite(oldest) ? oldest : null };
  }

  /**
   * Make `days` the retention and erase everything older now: value buckets (a bucket goes when it
   * lies entirely before the cutoff), process snapshots and ended warnings. Active and unknown
   * warnings are kept. The caller asks for confirmation first (see {@link HistoryStore#previewRetention}).
   * @param {number} days retention in days (fractions allowed)
   * @returns {{buckets: number, procs: number, warnings: number}} rows erased
   */
  applyRetention(days) {
    this.#assertOpen();
    pos('days', days);
    this.#o.retentionDays = days;
    const r = this.#expire(this.#o.now());
    this.#db.exec('PRAGMA incremental_vacuum');
    this.#db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    return r;
  }

  /**
   * Expire what is past its time: 10 s buckets older than `midRetentionMs`, and everything older
   * than the retention. Runs by itself while ingesting (see `autoMaintain`); safe to call any time.
   * @returns {{buckets: number, procs: number, warnings: number}} rows erased
   */
  maintain() {
    this.#assertOpen();
    return this.#expire(this.#o.now());
  }

  #cutoff(days) {
    return this.#o.now() - pos('days', days) * DAY_MS;
  }

  #expire(now) {
    const o = this.#o;
    const cutoff = now - o.retentionDays * DAY_MS;
    const midCut = Math.max(now - o.midRetentionMs, now - o.retentionDays * DAY_MS);
    return this.#tx(() => {
      const mid = this.#db.prepare('DELETE FROM b_mid WHERE ts <= ?').run(midCut - o.midBucketMs).changes;
      const long = this.#db.prepare('DELETE FROM b_long WHERE ts <= ?').run(cutoff - o.longBucketMs).changes;
      const procs = this.#db.prepare('DELETE FROM procs WHERE ts < ?').run(cutoff).changes;
      const warnings = this.#db
        .prepare("DELETE FROM warnings WHERE (state = 'cleared' OR ended_at IS NOT NULL) AND COALESCE(ended_at, started_at) < ?")
        .run(cutoff).changes;
      for (const dev of this.#devs.values()) {
        while (dev.ring.length && dev.ring[0].ts < cutoff) dev.ring.shift();
        if (dev.mid && dev.mid.start + o.midBucketMs <= midCut) dev.mid = null;
        if (dev.long && dev.long.start + o.longBucketMs <= cutoff) dev.long = null;
      }
      return { buckets: Number(mid) + Number(long), procs: Number(procs), warnings: Number(warnings) };
    });
  }

  /**
   * Does this device still have anything stored: values (also not yet flushed ones), process
   * snapshots or warnings? Used to decide when a removed device may be forgotten altogether.
   * @param {string} deviceId
   * @returns {boolean}
   */
  hasHistory(deviceId) {
    this.#assertOpen();
    const dev = this.#devs.get(deviceId);
    if (dev && (dev.ring.length || dev.mid || dev.long)) return true;
    const id = this.#deviceId(deviceId, false);
    if (id !== null) {
      for (const tbl of ['b_long', 'b_mid', 'procs']) if (this.#db.prepare(`SELECT 1 AS x FROM ${tbl} WHERE dev = ? LIMIT 1`).get(id)) return true;
    }
    return this.#db.prepare('SELECT 1 AS x FROM warnings WHERE device_id = ? LIMIT 1').get(deviceId) !== undefined;
  }

  // ---------------------------------------------------------------- diagnostics

  /**
   * Sizes, for the status screen and for measuring.
   * @returns {{fileBytes: number, pageSize: number, journalMode: string, liveSamples: number, rows: {mid: number, long: number, procs: number, warnings: number}, payloadBytes: {mid: number, long: number, procs: number}}}
   */
  stats() {
    this.#assertOpen();
    const one = (sql) => this.#db.prepare(sql).get();
    let fileBytes = 0;
    if (this.#file !== ':memory:') {
      for (const suffix of ['', '-wal']) {
        try {
          fileBytes += fs.statSync(this.#file + suffix).size;
        } catch {
          /* no such file (yet) */
        }
      }
    }
    const t = (tbl) => one(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS b FROM ${tbl}`);
    const [mid, long, procs] = [t('b_mid'), t('b_long'), t('procs')];
    let live = 0;
    for (const d of this.#devs.values()) live += d.ring.length;
    return {
      fileBytes,
      pageSize: one('PRAGMA page_size').page_size,
      journalMode: one('PRAGMA journal_mode').journal_mode,
      liveSamples: live,
      rows: { mid: mid.n, long: long.n, procs: procs.n, warnings: one('SELECT COUNT(*) AS n FROM warnings').n },
      payloadBytes: { mid: mid.b, long: long.b, procs: procs.b },
    };
  }

  /** SQLite's own consistency check. @returns {string} `'ok'` when the file is sound */
  integrityCheck() {
    this.#assertOpen();
    return this.#db.prepare('PRAGMA integrity_check').get().integrity_check;
  }
}

/**
 * @typedef {import('./codec.js').Stat} Stat
 * @typedef {{start: number, stats: Map<number, Stat>, dirty: boolean}} Acc
 * @typedef {{name: string, id: number, ring: Array<{ts: number, v: Map<number, number>}>, ringSince: number, newest: number, mid: Acc|null, long: Acc|null}} DevState
 */

/**
 * Open (or create) the history file.
 * @param {string} file path of the database file; its folder is created when missing
 * @param {StoreOptions} [opts]
 * @returns {HistoryStore}
 * @throws {Error} when the file cannot be opened or was written with other bucket sizes
 */
export function openStore(file, opts) {
  return new HistoryStore(file, opts);
}
