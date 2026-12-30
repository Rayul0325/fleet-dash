// The hub's "latest sample" of each device (the `latest` part of `GET /api/state`).
//
// An entry is `{ ts, v, f, at }`:
//   ts  time of the newest round (ms)
//   v   the last known number of every value name (slow values such as disk usage are absent from
//       most rounds, so a round is MERGED into the entry)
//   f   the names whose last read failed. A failure is sticky per name: a name enters `f` when a round
//       lists it as failed and leaves it only when a later round delivers a number for that same name.
//       A round that does not mention a name changes nothing for that name.
//   at  name -> time (ms) of the last successful read of that name
// A name in `f` still has its old number in `v` (the screen draws it dimmed as "읽기 실패"); `at` says
// how old that number is. A number is therefore never shown as current without its failure flag.
//
// A new session starts clean: when a device comes back to `online` after not being online, its entry is
// dropped, so numbers measured before an outage are never shown as current after it. While the device
// is not online the last values are kept (the screen dims the card: "last response N minutes ago").

/**
 * @typedef {object} LatestEntry
 * @property {number} ts
 * @property {Record<string, number>} v
 * @property {string[]} f
 * @property {Record<string, number>} at
 */

/**
 * Merge one round into the device's entry.
 * @param {Map<string, LatestEntry>} latest
 * @param {string} deviceId
 * @param {number} ts
 * @param {Record<string, number>} v  numbers delivered by this round (computed values included)
 * @param {string[]} f  names that failed in this round (the connection manager already lists missing fast names)
 * @returns {LatestEntry}
 */
export function applySample(latest, deviceId, ts, v, f) {
  const e = latest.get(deviceId) ?? { ts, v: {}, f: [], at: {} };
  const failed = new Set(e.f);
  for (const name of f) if (!Object.hasOwn(v, name)) failed.add(name);
  for (const [name, value] of Object.entries(v)) {
    e.v[name] = value;
    e.at[name] = ts;
    failed.delete(name);
  }
  e.f = [...failed];
  e.ts = ts;
  latest.set(deviceId, e);
  return e;
}

/**
 * Track a device's status. Returns true when the entry was dropped (a new session begins).
 * @param {Map<string, LatestEntry>} latest
 * @param {Map<string, string>} lastStatus  previous status per device (updated here)
 * @param {string} deviceId
 * @param {string} status
 * @returns {boolean}
 */
export function applyStatus(latest, lastStatus, deviceId, status) {
  const previous = lastStatus.get(deviceId);
  lastStatus.set(deviceId, status);
  if (status === 'online' && previous !== 'online') return latest.delete(deviceId);
  return false;
}

/**
 * Forget the names a device no longer lists (and everything about them).
 * @param {LatestEntry} entry
 * @param {Set<string>} allowed
 */
export function pruneEntry(entry, allowed) {
  for (const k of Object.keys(entry.v)) if (!allowed.has(k)) delete entry.v[k];
  for (const k of Object.keys(entry.at)) if (!allowed.has(k)) delete entry.at[k];
  entry.f = entry.f.filter((n) => allowed.has(n));
}
