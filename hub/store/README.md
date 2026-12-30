# hub/store — history store

One SQLite file (built-in `node:sqlite`, no dependencies) that holds, for all devices:

- **values** in buckets of average, minimum and maximum: the newest 10 minutes raw in memory,
  10-second buckets for 48 hours, 1-minute buckets until retention ends,
- **process snapshots** (one per device per minute, names only),
- the **warning log**.

`node:sqlite` prints an `ExperimentalWarning` on Node 22. That is expected.

## Exports (`import { openStore, HistoryStore, chooseStep } from './hub/store/index.js'`)

| Export | Meaning |
|---|---|
| `openStore(file, opts?)` | Open or create the file (its folder too). Returns a `HistoryStore`. Throws when the file was written with other bucket sizes. |
| `store.ingest(deviceId, ts, values, failed?)` | One sample: `values` = `{name: number}` (hub-computed names such as `ram/main/usedPct` included), `failed` = names whose read failed. Returns `{stored, rejected}`. A failed or non-numeric value is never stored, never as `0`. |
| `store.flush()` | Write the open buckets now (they stay open and are merged on later samples). |
| `store.close()` | Flush, checkpoint, close. Safe to call twice. |
| `store.history({deviceId, series, from, to, points?})` | `{step, series: {name: [[ts, avg, min, max], ...]}}`. Names without data give `[]`. |
| `store.saveProcs(deviceId, ts, {cpu, ram, gpu})` | Keep a top-process snapshot; first one per minute slot wins. Returns `true` when stored. |
| `store.getProcs(deviceId, at, {windowMs?})` | Nearest snapshot `{ts, cpu, ram, gpu}` within the window (default 2 min), else `null`. |
| `store.addWarning({deviceId, ruleId, series, state?, startedAt, endedAt?, peak?})` | Insert; returns the record with its `id`. |
| `store.updateWarning(id, {state?, endedAt?, peak?})` | Change fields; returns the record or `null`. |
| `store.warningsSince(since)` | Warnings started at/after `since`, still open, or ended at/after `since` (newest start first). |
| `store.openWarnings(deviceId?)` | Warnings in state `active` or `unknown`. |
| `store.previewRetention(days)` | `{olderThanDays, deviceCount, oldestTs}` for what a shortening would erase. Erases nothing. |
| `store.applyRetention(days)` | Set the retention and erase older data now. Returns `{buckets, procs, warnings}` (rows erased). Active/unknown warnings stay. |
| `store.maintain()` | Expire 10-second buckets past 48 h and everything past retention. Also runs by itself while ingesting (hourly by the clock) unless `autoMaintain: false`. |
| `store.hasHistory(deviceId)` | Any values, snapshots or warnings left for this device? |
| `store.stats()` / `store.integrityCheck()` | Sizes and row counts / SQLite's own check (`'ok'`). |
| `chooseStep({windowMs, resolutionMs, desiredPoints, minPoints, maxPoints})` | The pure function that picks the point spacing. |

Options (all default to `DEFAULTS` in `hub/contract.js`, all overridable): `now`, `liveWindowMs`,
`rawStepMs`, `midBucketMs`, `midRetentionMs`, `longBucketMs`, `retentionDays`, `procsBucketMs`,
`procsLookupWindowMs`, `historyPointsMin`, `historyPointsMax`, `autoMaintain`, `maintainIntervalMs`,
`pageSize` (new files only).

```js
import { openStore } from './hub/store/index.js';

const store = openStore('/path/to/history.db');
store.ingest('m02', Date.now(), { 'cpu/total/usage': 12.5, 'ram/main/usedPct': 41.2 }, ['temp/cpu/celsius']);
setInterval(() => store.flush(), 10_000);

const hour = store.history({ deviceId: 'm02', series: ['cpu/total/usage'], from: Date.now() - 3_600_000, to: Date.now() });
// hour = { step: 10000, series: { 'cpu/total/usage': [[ts, avg, min, max], ...] } }
// a gap (device not answering) is simply missing points: draw a break when two neighbours are > 1.5 * step apart

store.close();
```

## Behaviour worth knowing

- **Source of a query.** If `from` is within `liveWindowMs` of the clock, memory answers (spacing =
  `rawStepMs`, the cadence the caller ingests at; 2 s by default). Otherwise 10-second buckets when
  `from` is within `midRetentionMs`, else 1-minute buckets. The answer is regrouped into a round
  step giving about 300–1000 points (`points` is clamped into that range): min of mins, max of
  maxes, average weighted by sample count. A 2-second spike therefore survives as the max of the
  minute, the hour or the day that contains it.
- **A bucket is written when the first sample of the next slot arrives, or on `flush()`.** A hard
  kill loses at most what was ingested since the last flush / rollover (at most one open 1-minute
  bucket per device). The file is in WAL mode with `synchronous=NORMAL`: a killed process cannot
  leave it unreadable. Call `flush()` on a timer if you want a tighter bound.
- **Restarts continue buckets.** When a slot already has a row (flush, restart), new samples are
  merged into it, never overwrite it. A late sample for an older slot is merged the same way.
- **`ts` of a point** is the start of its slot (raw memory points: the sample time). The first point
  can lie up to one step before `from`. Only slots that start inside `from..to` are returned.
- **After a restart the memory window is empty**; until `from` is again within what memory knows,
  queries are answered from the 10-second buckets (so `step` is 10000 for a while). Callers must
  use the returned `step`, not assume 2000.
- **Pass `retentionDays` from the settings when opening.** Automatic maintenance enforces it (default 30 when
  omitted), so a longer setting that is not passed would be cut back to 30 days on the first ingest.
- **Retention** removes a bucket when it lies entirely before the cutoff (`now - days`), snapshots
  and ended warnings when older than the cutoff. Fractions of a day are accepted (tests).
- **No command lines.** `saveProcs` keeps only `name, pid, cpu, ram, gpu` of each row.
- Bucket sizes are written into the file. Opening it with other `midBucketMs` / `longBucketMs` /
  `procsBucketMs` throws instead of misreading old rows.

## Storage layout and size

One row per device per time slot holds ALL value names of that slot (`b_mid`, `b_long`), as a
columnar blob (name id, count, sum, min, max as float64), deflated when that is smaller. Value names
live once in a dictionary table. Snapshots are deflated JSON arrays. 4 KiB pages (measured best for
~1 KB rows).

Measured by `store.size.test.js` (synthetic random-walk load, 6 devices with 100/72/82/71/56/56
value names, one with 32 cores; 20 minutes at 2 s):

| | bytes |
|---|---|
| 10 s bucket row (payload) | about 1,005 |
| 1 min bucket row (payload) | about 1,036 |
| process snapshot (payload) | about 130 |
| file bytes / payload bytes (pages, index) | about 1.26 |

Rows kept for 6 devices and 30 days: 6 × 17,280 ten-second + 6 × 43,200 one-minute + 6 × 43,200
snapshots. Back of the envelope: (103,680 × 1,005 + 259,200 × 1,036 + 259,200 × 130) × 1.26 ≈
**510 MB**, about a quarter of the 2 GB target. A separate one-off run with every device at about 280
value names (each 3× bigger) estimated about 1.55 GB, still under the target. Synthetic data is
smoother or rougher than real data in places; check `store.stats()` on the real file after a day.

Read speed (30 days of 6 devices, 100 values each, measured once): a 30-day window for 3 values
took about 0.3 s, for all 100 values about 0.6 s; 1 h took a few ms.
