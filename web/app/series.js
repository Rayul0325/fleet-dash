// History series helpers (spec 5.3, 10.1): gap detection, alignment onto one x axis for a chart,
// aggregation of several names into one line, rolling windows. Pure: no DOM, no clock.
//
// A point is `[ts, avg, min, max]` (ms, numbers). A missing stretch has NO points. Two neighbours
// further apart than 1.5 x `step` are separated by a gap and the line must not cross it; a gap is
// never filled with zero.

import { measureIntervalMs } from './contract.js';

/** @typedef {[number, number, number, number]} Point */

export const GAP_FACTOR = 1.5;

/**
 * The step a series is cut by: the chart step, widened to the interval the values are measured at.
 * A battery value arrives once a minute, so on a chart with a 2 s step every neighbour pair would be a
 * "gap" and the line would be a row of invisible lone points. A combined line (sum / max of several
 * names) is as slow as its slowest part. A real outage longer than 1.5 x this still breaks the line.
 * @param {readonly string[]} names value names behind the line @param {number} chartStep ms
 * @returns {number} ms
 */
export function gapStepOf(names, chartStep) {
  return Math.max(chartStep, ...names.map((n) => measureIntervalMs(n)));
}

/** @param {number} a @param {number} b @param {number} step */
export function isGap(a, b, step) {
  return b - a > step * GAP_FACTOR;
}

/**
 * Split points into runs without gaps (for a sparkline: one path per run).
 * @param {readonly Point[]} points @param {number} step
 * @returns {Point[][]}
 */
export function segmentize(points, step) {
  /** @type {Point[][]} */
  const out = [];
  let cur = /** @type {Point[]} */ ([]);
  for (let i = 0; i < points.length; i++) {
    if (i > 0 && isGap(points[i - 1][0], points[i][0], step) && cur.length) {
      out.push(cur);
      cur = [];
    }
    cur.push(points[i]);
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Number of gaps inside a series. @param {readonly Point[]} points @param {number} step */
export function countGaps(points, step) {
  return Math.max(0, segmentize(points, step).length - 1);
}

/**
 * Align several series onto one x axis for uPlot.
 *
 * uPlot draws `null` as a gap and skips `undefined` (the line connects across it). So for each
 * series: its own points hold numbers; inside a real gap (two own neighbours further apart than
 * 1.5 x step) one extra x position holds `null`; every other position (x belongs to another
 * series) holds `undefined` and is spanned. Before the first and after the last own point
 * nothing is drawn. No value is ever invented: a position that is not an own point is never a number.
 *
 * @param {ReadonlyArray<readonly Point[]>} seriesPoints one point list per series, ascending by ts
 * @param {number|readonly number[]} steps ms; one step for all series, or one per series (see `gapStepOf`)
 * @returns {{xs:number[], avg:Array<Array<number|null|undefined>>, min:Array<Array<number|null|undefined>>, max:Array<Array<number|null|undefined>>}}
 *   `xs` in SECONDS (uPlot's time scale)
 */
export function alignSeries(seriesPoints, steps) {
  const stepOf = (si) => (typeof steps === 'number' ? steps : steps[si]);
  const xSet = new Set();
  /** @type {Array<Set<number>>} */
  const gapMarks = [];
  seriesPoints.forEach((pts, si) => {
    const step = stepOf(si);
    const marks = new Set();
    for (let i = 0; i < pts.length; i++) {
      xSet.add(pts[i][0]);
      if (i > 0 && isGap(pts[i - 1][0], pts[i][0], step)) {
        const m = pts[i - 1][0] + step;
        marks.add(m);
        xSet.add(m);
      }
    }
    gapMarks.push(marks);
  });
  const xsMs = [...xSet].sort((a, b) => a - b);
  const index = new Map(xsMs.map((t, i) => [t, i]));
  const n = xsMs.length;
  const avg = [];
  const min = [];
  const max = [];
  seriesPoints.forEach((pts, si) => {
    const a = new Array(n).fill(undefined);
    const lo = new Array(n).fill(undefined);
    const hi = new Array(n).fill(undefined);
    for (const m of gapMarks[si]) {
      const i = /** @type {number} */ (index.get(m));
      a[i] = null;
      lo[i] = null;
      hi[i] = null;
    }
    for (const p of pts) {
      const i = /** @type {number} */ (index.get(p[0]));
      a[i] = p[1];
      lo[i] = p[2];
      hi[i] = p[3];
    }
    avg.push(a);
    min.push(lo);
    max.push(hi);
  });
  return { xs: xsMs.map((t) => t / 1000), avg, min, max };
}

/**
 * Combine several names into one line: `sum` or `max` of the parts, but only at timestamps where EVERY
 * required part has a point. A timestamp where a required part is missing (a failed read) gets no point,
 * so the line has a gap there instead of an invented dip (a sum of the present parts) or a wrong
 * maximum (the cooler of two sensors).
 *
 * Which parts are required at a timestamp `t`:
 *  - a part that has data in this window is required from its FIRST point on (a part that appeared later,
 *    such as a dock interface, does not blank the earlier history of the others; once it has started,
 *    every later timestamp without a point of it is a gap, also after its last point);
 *  - a part that is `failing` now (it is in the device's series but its latest read failed or is
 *    missing) and has no point anywhere in the window is required everywhere, so the whole line is empty
 *    instead of the partial sum of the others;
 *  - a part with no data that is not failing is unknown and is not a part of the line.
 * Known limit: history carries no failure marks, so a part that failed for the first part of the window
 * and then recovered looks like a part that appeared later.
 * Parts of different cadence combine only where they have a point at the same timestamp, which is the
 * slowest part's cadence (a slow value arrives in the same sample line as the fast ones); the caller
 * cuts the result by `gapStepOf` of all the names. (min / max channels are combined the same way,
 * which is an approximation for `sum`.)
 * @param {'sum'|'max'} kind
 * @param {ReadonlyArray<readonly Point[]>} sets
 * @param {ReadonlyArray<boolean>} [failing] per part: failing now (see above); default none
 * @returns {Point[]}
 */
export function aggregatePoints(kind, sets, failing = []) {
  /** first point of each part; -Infinity = required everywhere; null = not a part */
  const starts = sets.map((pts, i) => (pts.length > 0 ? pts[0][0] : failing[i] ? -Infinity : null));
  /** @type {Map<number, Point[]>} */
  const byTs = new Map();
  sets.forEach((pts) => {
    for (const p of pts) {
      const list = byTs.get(p[0]);
      if (list) list.push(p);
      else byTs.set(p[0], [p]);
    }
  });
  const out = [];
  for (const ts of [...byTs.keys()].sort((a, b) => a - b)) {
    const list = /** @type {Point[]} */ (byTs.get(ts));
    const required = starts.filter((st) => st !== null && st <= ts).length;
    if (list.length < required) continue; // a required part has no point here: no value, a gap
    const f = kind === 'sum' ? (arr) => arr.reduce((s, x) => s + x, 0) : (arr) => Math.max(...arr);
    out.push([ts, f(list.map((p) => p[1])), f(list.map((p) => p[2])), f(list.map((p) => p[3]))]);
  }
  return /** @type {Point[]} */ (out);
}

/**
 * Indices of the numbers of an aligned series (`alignSeries` output) that stand alone: no own
 * neighbour joins them (the nearest own entry on each side is a gap marker `null`, or there is none).
 * `undefined` entries are positions of another series and neither join nor separate. A lone point has
 * no line to show, so the chart draws it as a dot.
 * @param {ReadonlyArray<number|null|undefined>} values
 * @returns {number[]}
 */
export function isolatedIndices(values) {
  /** @type {number[]} */
  const own = [];
  for (let i = 0; i < values.length; i++) if (values[i] !== undefined) own.push(i);
  const out = [];
  for (let k = 0; k < own.length; k++) {
    if (typeof values[own[k]] !== 'number') continue;
    const prevJoins = k > 0 && typeof values[own[k - 1]] === 'number';
    const nextJoins = k < own.length - 1 && typeof values[own[k + 1]] === 'number';
    if (!prevJoins && !nextJoins) out.push(own[k]);
  }
  return out;
}

/** Largest value of the band (max channel) or average, ignoring nothing but non-numbers. */
export function seriesMax(points, useBand = false) {
  let m = -Infinity;
  for (const p of points) {
    const v = useBand ? p[3] : p[1];
    if (typeof v === 'number' && v > m) m = v;
  }
  return m === -Infinity ? null : m;
}

/**
 * Insert points into an ascending list (replacing the same ts), keep only `[from, ...]`.
 * @param {Point[]} list modified in place and returned
 * @param {readonly Point[]} incoming
 * @param {number} from oldest ts to keep
 * @returns {Point[]}
 */
export function mergePoints(list, incoming, from) {
  if (incoming.length) {
    const byTs = new Map(list.map((p) => [p[0], p]));
    for (const p of incoming) byTs.set(p[0], p);
    list.length = 0;
    list.push(...[...byTs.values()].sort((a, b) => a[0] - b[0]));
  }
  let cut = 0;
  while (cut < list.length && list[cut][0] < from) cut++;
  if (cut) list.splice(0, cut);
  return list;
}

/**
 * Append one live sample point (avg = min = max = v) to a rolling window.
 * @param {Point[]} list @param {number} ts @param {number} v @param {number} windowMs
 */
export function appendLive(list, ts, v, windowMs) {
  const last = list[list.length - 1];
  if (last && ts <= last[0]) {
    if (ts === last[0]) list[list.length - 1] = [ts, v, v, v];
    else mergePoints(list, [[ts, v, v, v]], ts - windowMs);
    return list;
  }
  list.push([ts, v, v, v]);
  let cut = 0;
  while (cut < list.length && list[cut][0] < ts - windowMs) cut++;
  if (cut) list.splice(0, cut);
  return list;
}

/**
 * Nearest point at or before `ts` (for readouts that must show a real value, not an interpolation).
 * @param {readonly Point[]} points @param {number} ts @param {number} maxDistance ms
 * @returns {Point|null}
 */
export function nearestPoint(points, ts, maxDistance) {
  let best = null;
  let bestD = Infinity;
  // Binary search for the insertion point, then check both sides.
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < ts) lo = mid + 1;
    else hi = mid;
  }
  for (const i of [lo - 1, lo]) {
    if (i < 0 || i >= points.length) continue;
    const d = Math.abs(points[i][0] - ts);
    if (d < bestD) {
      bestD = d;
      best = points[i];
    }
  }
  return bestD <= maxDistance ? best : null;
}
