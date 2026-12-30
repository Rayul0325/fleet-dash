# hub/warn — warnings

The warning engine (spec section 8, plus the warning rules of section 11). A later server wires it
between the connection manager and the store: it is fed samples, status changes and device removals,
decides when a warning starts and ends, writes the log through `hub/store`, and announces every
change as an event. It holds no timers and sends nothing outside the process.

## Exports (`import { createWarningEngine } from './hub/warn/index.js'`)

| Export | Meaning |
|---|---|
| `createWarningEngine({store, config, now?, peakStep?, removedDeviceIds?, onError?})` | Build the engine. `store` = the history store, `config` = the config object (`getSettings()` and `on('settings')` are used). At construction it takes over the store's open warnings (see "Restart"). |
| `engine.sample(deviceId, ts, values, failed?)` | One sample. `values` = `{name: number}` with hub-computed names (`ram/main/usedPct`, ...), `failed` = names whose read failed. |
| `engine.status(deviceId, status)` | `connecting` · `online` · `unreachable` · `auth_failed` · `unsupported`. Unknown status → `TypeError`. |
| `engine.removeDevice(deviceId, ts?)` | The device was removed: its open warnings are closed as `cleared` at `ts`. |
| `engine.restoreDevice(deviceId)` | The device was added again after removal: evaluate it again, from scratch. |
| `engine.openWarnings(deviceId?)` | Open warnings (`active` and `unknown`), removed devices excluded. |
| `engine.openCount()` | `{total, active, unknown}` for the counter on screen. |
| `engine.on('warning', fn)` | Subscribe; returns an unsubscribe function. `fn(record)` gets `{id, deviceId, ruleId, series, state, startedAt, endedAt, peak}` (its own copy). A throwing listener goes to `onError`. |
| `engine.dispose()` | Unsubscribe from the config and drop the listeners. |
| `DEFAULT_PEAK_STEP` | 1 (see "Events"). |

`ts` is milliseconds since the epoch, the hub's receive time. The engine never reads a clock for
evaluation; `now` (default `Date.now`) is used only for the start-up clean-up and for
`removeDevice` without a time.

```js
import { openStore } from './hub/store/index.js';
import { openConfig } from './hub/config/index.js';
import { createWarningEngine } from './hub/warn/index.js';

const engine = createWarningEngine({ store, config });          // store = openStore(...), config = openConfig(...)
engine.on('warning', (w) => broadcastSse('warning', w));        // spec 10.1 `warning` event
// per device, from the connection manager:
engine.status('m01', 'online');
engine.sample('m01', Date.now(), { 'gpu/0/temp': 88, 'ram/main/usedPct': 41 }, ['temp/cpu/celsius']);
engine.status('m01', 'unreachable');                            // active warnings become unknown
// from the device list:
engine.removeDevice('m01');                                     // closes its warnings
engine.restoreDevice('m01');                                    // on re-adding the same id
```

## Rules

A rule `{id, target, op, threshold, sustainSec}` (taken from `config.getSettings().warningRules`,
re-read when the config announces `settings`) applies separately to every value name its `target`
covers (`ruleMatches` of the contract; the wildcard stands only for the middle part). `>=` holds when
`value >= threshold`, `!=` when `value !== threshold`.

* The condition must hold, observed on every measurement of that name since the run began, for
  `sustainSec` seconds before the warning becomes `active`. With `sustainSec` 0 it becomes active on
  the first sample where it holds. `startedAt` = the time of the first sample of the unbroken run;
  the record is written only when the warning becomes `active`.
* The first sample where the condition is false makes it `cleared`, `endedAt` = that sample's time.
  (For a `>=` rule with `sustainSec` 0: the first one more than `CLEAR_MARGIN` below the threshold.)
* At most one open warning per (device, rule, value name).
* `peak` = the most extreme value seen in the run (from `startedAt` on, so the values seen while the
  condition was still pending count): highest for `>=`, farthest from the threshold for `!=`.

### Values that are not numbers this round

A name that is in the `failed` list, is absent from the sample, or whose value is not a finite number
does **not move anything**: it does not start a warning, does not count towards `sustainSec`, does not
clear a warning and does not reset a pending run. "Not measured" is never read as "false".

**Pending time across failed reads (decided here).** The sustain window is closed by *observations*:
the run starts at an observed-true sample and the warning becomes `active` at an observed-true sample
at least `sustainSec` later with no observed-false sample in between. Reads that did not happen in
between neither count as true nor break the run, but they can never complete it: with all reads
failing nothing activates, and a long run of failed reads cannot activate anything by itself. The
unobserved span is *not* assumed to have been bad or good.
Further, a pending run is thrown away when the device leaves `online` (any other status): the time
the device did not answer cannot be vouched for, so after it is back the condition has to hold for
`sustainSec` again.

### Slow values

Disk usage arrives about once a minute, SSD health about once an hour. A sample that does not contain
such a name is "absent", so an open disk or SSD warning stays open between measurements and is cleared
only by a measured value that no longer meets the condition. (Test: realistic 2 s samples with a
once-a-minute disk value.)

## Device state (spec 8, 11)

* A device not answering is never a warning. When a device leaves `online` (`status` with anything
  but `online`) its `active` warnings become `unknown` (same record, `endedAt` stays `null`), once.
* An `unknown` warning is resolved by the next sample that *measures* its value: still true → `active`
  again (same record, same `startedAt`, peak may grow); false → `cleared` with `endedAt` = that
  sample's time. Failed/absent values leave it `unknown`. The `online` status itself resolves nothing.
* A sample is proof that the device answered, so it also resolves `unknown` warnings if the `online`
  status event has not arrived yet (wiring order does not matter).
* Samples older than the newest one taken in for that device are ignored.

### Restart

At construction every warning the store lists as `active` is written as `unknown` (no events are
emitted for this: nobody can be subscribed yet; the screen reads the log). They then resolve as
above. If the log holds two open records for one key (a damaged log) the newest is kept and the
others are closed as `cleared`. Warnings of devices named in `removedDeviceIds` are closed, not made
`unknown`. A restart never clears a warning by itself.

### Removal

`removeDevice(id, ts)` closes the device's `active` and `unknown` warnings as `cleared` with
`endedAt = ts` (the exact peak is written too), forgets pending conditions, and ignores every later
sample and status of that device until `restoreDevice(id)`. The closed warnings stay in the log
(`store.warningsSince`) but are no longer counted by `openWarnings` / `openCount`.

## Rule edits at runtime

`getSettings()` is re-read on every `settings` event; the next sample uses the new values.
* **Threshold:** a warning that is open under the old threshold is re-evaluated by the next sample of
  its value with the new threshold: still holds → stays open (peak is kept); no longer holds →
  `cleared` at that sample. An edit alone changes nothing until a sample arrives. A pending run is
  judged by the new threshold on the next sample.
* **Sustain time:** applies to runs that are still pending (compared with the run's real start on the
  next sample, so a shortened time can activate at once). It does not affect warnings that are
  already open: `sustainSec` only decides when a warning starts.
* A rule that is no longer in the list leaves its open warnings as they are (cannot happen with the
  five fixed rules).

## Events

An event (full record) is emitted when a warning is created (`active`), changes state (`unknown`,
back to `active`, `cleared`), is closed by removal, or its **peak has grown by at least `peakStep`**
(default 1: one °C, one percentage point, one health step) since the last stored value. Smaller
growth is kept in memory and written, exact, at the next state change, so a steady run emits nothing.
(Cost: a hard kill can lose less than one `peakStep` of a peak of an open warning.) Samples that
change nothing emit nothing. A `>=` rule with `sustainSec` 0 ends its warning only when the value is
more than `CLEAR_MARGIN` (2) below the threshold, so a value hovering around it stays one warning.

## Errors

Programming errors (bad ids, non-finite `ts`, non-object `values`, unknown status/event) throw
`TypeError`. A store failure propagates from `sample`/`status`/`removeDevice`; the in-memory entry of
that warning is not advanced, so the next sample retries. Listener exceptions never propagate.

Tests: `engine.test.js` (rules, peak, failed/absent/slow values, event rate) and `lifecycle.test.js`
(status, restart on a real reopened temporary store file, removal, rule edits). `testkit.js` holds
their helpers.
