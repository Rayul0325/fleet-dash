# hub/connect

The connection and collection manager. For every listed device it keeps exactly **one** SSH session (or
one local child process for the hub's own device), runs the collector in it, checks every line a device
sends, stores the samples, keeps the device status of spec 3.2, and looks after the macOS helper
(spec 4.3). Zero dependencies. Spec sections: 3.2-3.4, 4.1, 4.3-4.5, 5.2, 5.3, 11. Shared constants and
parsers come from `hub/contract.js`.

## Exports (`import {...} from './hub/connect/index.js'`)

| Export | Meaning |
|---|---|
| `createConnectionManager(options)` | Returns a `ConnectionManager` (below). |
| `makeHostNames({file?, home?})` | A **synchronous** `() => string[]` of the connection names in the hub user's SSH configuration (wildcard-free `Host` entries, `Include` followed, re-read on every call). Hand it to `openConfig({hostNames})` and to `createConnectionManager({hostNames})`; it is also the source of the "names you can add" list. |
| `readSshHostNames({file?, home?})` | The same, called once. `file` defaults to `<home>/.ssh/config`. Missing/unreadable file gives `[]`. Tests give a temporary file; the real one is never read by tests. |
| `nextRetryDelay(status, failures, min?, max?)` | The retry back-off of spec 3.2 (pure). |
| `isFastName(name)` | Is this value part of the 2-second group (see "value states"). Defined in `hub/contract.js`, re-exported here. |
| `buildSshArgs`, `classifySshFailure`, `parseProbeOutput`, `PROBE_COMMAND`, `SSH_BINARY` | The building blocks of the transport (pure; see `ssh.js`). |
| `HELPER_REASONS` | The short Korean strings used as `helper.reason`. |
| `MANAGER_EVENTS` | `['status','sample','procs','devices']`. |

### `createConnectionManager(options)`

Required: `config` (an `openConfig` object), `store` (an `openStore` object; only `ingest`, `saveProcs`,
`hasHistory` are used), `hostNames` (synchronous). Everything else is injectable:

| Option | Default | |
|---|---|---|
| `spawn` | `child_process.spawn` | Tests and development mode inject a fake; no real `ssh` ever runs then. |
| `helper` | `helper/index.js` (`{build, version}`) | |
| `log(entry)` | none | Structured lines (`{at, event, deviceId, ...}`): `status`, `helper`, `ssh_refused`, `device_started/stopped/purged`, `helper_removed/leftover`. For the server's log. |
| `onError(err)` | `console.error` | Config write failures, store failures, listener exceptions. They never end a session. |
| `clock`, `timers` | `Date.now`, global timers | |
| `silenceMs` | 10 000 | No valid line this long after the first `hello` => the session is killed and reconnected. |
| `helloTimeoutMs` | 30 000 | Separate wait between starting the collector and the first `hello` (a Windows machine that was idle needs up to about 8 s). |
| `retryMinMs`, `retryMaxMs` | 5 000, 60 000 | `unreachable` doubles from min to max; `auth_failed` and `unsupported` retry every `retryMaxMs`. |
| `killGraceMs`, `commandTimeoutMs`, `installTimeoutMs`, `purgeIntervalMs` | 2 000, 30 000, 120 000, 600 000 | |
| `connectTimeoutSec`, `aliveIntervalSec`, `aliveCountMax` | 10, 5, 3 | ssh tuning: a silently dead link is noticed after about 5 x 3 = 15 s. |
| `homeDir`, `platform` | the user's home, `process.platform` | Home and platform of the hub's own device. |

### The manager

| Method | Meaning |
|---|---|
| `await start()` | Starts a runner for every listed device and follows `config.on('devices')` (add, remove, revive) without a restart. Also purges (below) and arms the slow purge timer. |
| `await stop()` | Ends every session and every command in flight (SIGTERM, then SIGKILL after `killGraceMs`) and resolves when no child process is left. Safe to call twice or before `start()`. |
| `on(event, fn)` | Returns an unsubscribe function. A listener that throws is reported to `onError` and ignored. |
| `getStatus(id)` / `snapshot()` | Runtime state: `{deviceId, status, statusReason, helper, lastSeenAt, kind, detail, badLines, unlisted, samples, sessions}`. `null` for a device that is not listed. `detail` is a short English diagnostic for logs (`not_in_ssh_config`, `silence`, ...), not for the screen. |
| `await reinstallHelper(id)` | Ends that device's session, builds again, copies, resumes. Never rejects: `{ok, reason?, helper}` with `reason` one of `not_found`, `not_needed` (not a Mac), `unreachable`, `auth_failed`, `unsupported`, `failed`, `stopped`. |
| `await removeHelperEverywhere()` | For the later uninstall command: deletes `~/.fleet-dash/` on every Mac (listed, removed, and the hub itself). Returns `{cleaned: string[], failed: [{deviceId, reason}]}`; failures also get `helper.leftover = true`. Call it on a manager that is not started (or after `stop()`); on a running one it pauses each device's session in turn and collection (and the helper install) resumes afterwards. |
| `purgeExpired()` | Calls `config.purgeDevice(id)` for removed devices without any history left (`store.hasHistory`). Runs at `start()` and on the slow timer. A device that still has `helper.leftover` is kept, the uninstall command needs its record. Returns the purged ids. |

### Events

| Event | Payload |
|---|---|
| `status` | `{deviceId, status, statusReason, helper, lastSeenAt}`; when status, reason or helper changes (not on every sample). |
| `sample` | `{deviceId, ts, v, f}`; `ts` is the hub clock at receipt, `v` includes the hub-computed values (`ram/main/usedPct`, ...), `f` = every name that was **read-failed this round**: the device's own `f`, fast names missing from the line, and derived names whose ingredient failed. |
| `procs` | `{deviceId, ts, cpu, ram, gpu}` (also handed to `store.saveProcs`; the store keeps one per minute). Rows hold only `name, pid, cpu, ram, gpu`. |
| `devices` | `{}` when a `hello` (or a `spec` line) changed `kind`, `spec` or `series`. The config emits its own `devices` event for the same change; a server can use either. |

```js
import { openConfig } from './hub/config/index.js';
import { openStore } from './hub/store/index.js';
import { createConnectionManager, makeHostNames } from './hub/connect/index.js';

const hostNames = makeHostNames();                       // reads ~/.ssh/config
const config = openConfig({ path: 'data/settings.json', hostNames, selfDeviceId: 'm02' });
const store = openStore('data/history.db');
const manager = createConnectionManager({ config, store, hostNames, log: console.log });
manager.on('sample', ({ deviceId, ts, v, f }) => { /* push to the browsers */ });
await manager.start();
// ... later
await manager.stop();
```

## How a device is handled (one loop per device, sequential)

1. **Guards.** Before *any* ssh process starts (`ConnectionManager.sshRefusal`): the id must follow the
   naming rule and be a name `hostNames()` returns now. Otherwise nothing is spawned, the device is
   `unreachable` (`detail: not_in_ssh_config`) and the name is checked again on the next attempt. If
   `hostNames()` throws or does not return an array, the answer is "refused". This guard is used by every
   remote operation (probe, version check, install, collector, removal).
2. **Transport.** `/usr/bin/ssh` with an argument array: `-T -a -x`, `BatchMode=yes`,
   `PasswordAuthentication=no`, `KbdInteractiveAuthentication=no`, **`StrictHostKeyChecking=yes`** (command
   line wins over the user's configuration), `ConnectTimeout`, `ConnectionAttempts=1`, keep-alive, no
   connection sharing, no forwarding, then `--`, then the device id as **its own element**, then the remote
   command as separate elements. The environment gets `LC_ALL=C` so the error text is predictable. The hub's
   own device runs `localCommand` of the Mac collector as a child process: no ssh, no host-name check.
3. **Kind.** One short command, `cmd /c ver; uname -s` (it works under a POSIX shell, `cmd.exe` and PowerShell
   5.1, the possible SSH default shells): `Darwin` is a Mac, a line with `Windows` is Windows, anything else
   is `unsupported` (retried every 60 s). The kind from the later `hello` wins: a device that changes kind is
   followed; old history is untouched.
4. **Helper (Macs).** `cat "$HOME/.fleet-dash/VERSION"` is compared with the hub's helper version. Missing or
   different: build once per hub run (`helper/index.js build()`, the answer is cached), stream the binary over
   the session's standard input into `~/.fleet-dash/.fleet-helper.tmp`, `chmod 700`, run `--version` on the
   device (must print the hub's version), rename into place, write `VERSION` last. Any failure records
   `helper: {state: 'failed', reason: <short Korean text>}` and collection goes on without the helper.
   Windows and unsupported devices get `not_needed`. The hub's own device does the same with plain file
   operations in `homeDir`. Probing, installing and collecting are steps of the same loop: never two
   processes for one device.
5. **Collect.** The script is written to the session's standard input (Mac: `readScript()`; Windows:
   `stdinPayload()`), and standard input is **kept open** for the life of the session (the Windows script
   exits by itself when it ends). Output is split into lines (CR removed); every line goes through
   `parseDeviceLine`; bad lines are counted (`badLines`) and dropped, the session stays up. A sample or
   procs line before the `hello` counts as a bad line.
6. **Failure classification** (`classifySshFailure`, C locale text of ssh): permission denied -> `auth_failed` +
   `key_rejected`; host key verification failed with an unknown key -> `host_key_unknown`; with a changed key
   (`REMOTE HOST IDENTIFICATION HAS CHANGED`) -> `host_key_changed`; everything else (timeouts, refusals, no
   route, name resolution, dropped link, silence, a collector that ends) -> `unreachable`. Retries never stop
   until the device is removed. While a device is in a failure state a retry does **not** flip it to
   `connecting`; the status only changes when an attempt has a result (no flicker for a machine that stays down).
   `connecting` is only the first attempt and a deliberate reconnect.

### Value states (spec 5.3)

Decided by data, never invented:

* a name **not in the stored `series`** = "cannot measure": values the device sends for such a name are dropped
  (counted in `unlisted`), its `f` entries are ignored;
* a name **in `series`** that is in the `f` list, **or is a fast-group name missing from an `s` line** = "read
  failed": it is in the event's `f` and in `store.ingest`'s failed list, and never stored (no zero);
* fast group = families `cpu gpu vram net fan temp power`, `ram/*` except `ram/main/total`, and `disk/all/*`.
  Everything else (disk usage, battery, uptime, SSD, the RAM total) comes once a minute and is **not** inferred
  to have failed in the rounds in between. (The first `s` line of a Mac session has no `cpu/core<n>/usage` yet,
  so those names are reported as read-failed for that one round; that is what the data says.)
* derived values (`ram/main/usedPct`, `disk/<v>/usedPct`, `vram/<n>/usedPct`) use the last known value of every
  device-sent name (totals arrive once a minute) via `computeDerived`. They fail together with an ingredient
  that failed in this round; a slow derived value that is not due is simply absent.

## Tests

`npm test` runs `hub/connect/*.test.js`: the transport pieces (`ssh.test.js`, `sshconfig.test.js`), the fake
device itself (`fake-device.test.js`) and the manager against it (`manager.*.test.js`: states, lines, helper,
guard, devices, stop). No real ssh, no fixed port, only temporary directories. The commands that run on a
device for the helper (version check, install, removal) are **really executed** in `/bin/sh` with `HOME` set to
a temporary directory, so the install script is tested, not a copy of it. The fake device lives in
`test/fixtures/fake-device/` (see its README); `testkit.js` builds a manager around a real config in a temporary
directory.
