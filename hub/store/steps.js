// Choosing the spacing of the points a history query returns.

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

/** Round step lengths: bucket edges stay the same from one request to the next. */
const NICE_STEPS_MS = Object.freeze([
  1 * S, 2 * S, 5 * S, 10 * S, 15 * S, 20 * S, 30 * S,
  1 * M, 2 * M, 5 * M, 10 * M, 15 * M, 20 * M, 30 * M,
  1 * H, 2 * H, 3 * H, 4 * H, 6 * H, 12 * H,
  1 * D, 2 * D, 7 * D,
]);

/**
 * Pick the spacing of the returned points.
 *
 * The step is always a whole multiple of `resolutionMs` (the spacing of the data that answers the
 * query), so every stored bucket falls entirely into one returned point. Among the round steps the
 * one giving a point count closest to `desiredPoints` inside `minPoints`..`maxPoints` wins. When the
 * window is too short to reach `minPoints`, the finest step (`resolutionMs`) is returned: there is
 * no more data than that. When no round step fits, a plain multiple of `resolutionMs` is used.
 *
 * @param {{windowMs:number, resolutionMs:number, desiredPoints:number, minPoints:number, maxPoints:number}} a
 * @returns {number} step in milliseconds
 */
export function chooseStep({ windowMs, resolutionMs, desiredPoints, minPoints, maxPoints }) {
  const w = Math.max(windowMs, resolutionMs);
  const cands = [...new Set([resolutionMs, ...NICE_STEPS_MS.filter((s) => s > resolutionMs && s % resolutionMs === 0)])].sort((a, b) => a - b);
  const count = (s) => w / s;
  const inRange = cands.filter((s) => count(s) >= minPoints && count(s) <= maxPoints);
  if (inRange.length) {
    let best = inRange[0];
    for (const s of inRange) {
      if (Math.abs(Math.log(count(s) / desiredPoints)) < Math.abs(Math.log(count(best) / desiredPoints))) best = s;
    }
    return best;
  }
  // No round step lands in range. Too little data for `minPoints`: nothing finer than the data exists.
  if (w / resolutionMs < minPoints) return resolutionMs;
  // Otherwise the nearest whole multiple of the resolution that does not exceed `desiredPoints` points.
  return resolutionMs * Math.ceil(w / (resolutionMs * desiredPoints));
}
