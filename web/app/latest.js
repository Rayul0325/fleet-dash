// Client-side copy of the hub's "latest values" rules (hub/server/README.md, GET /api/state).
// Pure functions: no DOM, no clock.

/**
 * @typedef {{ts:number, v:Record<string,number>, f:string[], at:Record<string,number>}} LatestEntry
 * @typedef {{deviceId?:string, ts:number, v:Record<string,number>, f:string[]}} SampleEvent
 */

/**
 * Merge one `sample` round into the last known entry of a device. Same rules as the hub:
 * numbers are merged into `v`; a name enters `f` when the round lists it as failed and leaves it
 * only when a later round delivers a number for that same name; `at[name]` is the time of the
 * last successful read.
 * @param {LatestEntry|undefined} prev
 * @param {SampleEvent} sample
 * @returns {LatestEntry}
 */
export function mergeSample(prev, sample) {
  const v = { ...(prev?.v ?? {}) };
  const at = { ...(prev?.at ?? {}) };
  const failed = new Set(prev?.f ?? []);
  for (const [name, num] of Object.entries(sample.v ?? {})) {
    if (typeof num !== 'number' || !Number.isFinite(num)) continue;
    v[name] = num;
    at[name] = sample.ts;
    failed.delete(name);
  }
  for (const name of sample.f ?? []) failed.add(name);
  return { ts: sample.ts, v, f: [...failed], at };
}

/**
 * Does a status change start a new session (values before it must not be shown as current)?
 * @param {string|undefined} previous @param {string} next
 */
export function startsNewSession(previous, next) {
  return next === 'online' && previous !== undefined && previous !== 'online';
}
