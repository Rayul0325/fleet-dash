# hub/server and hub/main.js

The web side of the hub (spec sections 9, 10.1, 6.1, 8, 11) and the process entry point. Plain Node
`http`, no framework, no dependencies. It wires the other modules together:

```
hub/main.js          startHub(options) / main(argv): builds and starts everything, shuts down in order
hub/server/hub.js    createHubServer(): request handler + events -> stream + listening
hub/server/app.js    the route table (spec 10.1) and the dispatcher
hub/server/guard.js  checkHubOnly (the ONE guard of every changing route) and checkViewWrite
hub/server/stream.js StreamHub: server-sent events
hub/server/static.js safe static files of web/
hub/server/listen.js resolveListenAddresses: where to bind
hub/server/logger.js the log file
hub/server/devmode.js fake devices for --dev
```

## Running it

```
node hub/main.js [--dev] [--port N] [--data-dir DIR] [--self ID]
npm start        # node hub/main.js
npm run dev      # node hub/main.js --dev
```

| Option | Meaning |
|---|---|
| `--dev` | Development mode: **127.0.0.1 only** (even when a Tailscale address exists), six fake devices with the default ids, data folder `<repo>/data-dev`, `ssh` is never started. |
| `--port N` | Default 4780. `0` = any free port (printed at start). |
| `--data-dir DIR` | Folder of `settings.json`, `history.db` and `hub.log`. Default `<repo>/data`, with `--dev` `<repo>/data-dev` (both git-ignored). |
| `--self ID` | The device that is the hub itself (default `m02`). Only used when `settings.json` is created. |

Start-up lines are printed in Korean (the addresses to open). `SIGINT`/`SIGTERM` shut down in order and exit 0:
stop accepting, end the streams, stop the manager (no child process is left), flush and close the store, close the
settings, write `stop` to the log. A corrupt settings file, a taken port or a bad option stops the start with a
Korean message on standard error and a non-zero exit (1, or 2 for a bad option); the settings file is never touched.
An unexpected error is logged, the files are closed, exit code 1.

### `startHub(options)` (in-process, for tests and a live check)

```js
import { startHub } from './hub/main.js';
const hub = await startHub({ dev: true, port: 0, dataDir: tmpDir, out: () => {} });
console.log(hub.urls);            // ['http://127.0.0.1:51234/']
await hub.stop();                 // safe to call twice
```

Options: `dev`, `port`, `dataDir`, `selfDeviceId`, `spawn` (replaces `child_process.spawn` of the manager: give a
`createFakeSpawn()` result and no `ssh` ever runs), `hostNames` (default: the SSH configuration via `makeHostNames()`; in
`--dev`: the six default ids), `helper`, `interfaces` (replaces `os.networkInterfaces()` for the Tailscale lookup),
`webRoot`, `out` (start-up lines), `manager` (extra `createConnectionManager` options), `server` (extra
`createHubServer` options: `heartbeatMs`, `maxBufferedBytes`, `maxBodyBytes`, `devicesCoalesceMs`, `csp`), `storeFlushMs`
(default 10 s), `logMaxBytes`, `now`. It returns `{port, addresses, urls, dataDir, logFile, config, store, manager, engine,
server, log, stop}`. It throws `HubStartError` (`code`: `config_unusable`, `store_unusable`, `port_in_use`,
`permission`, `listen_failed`, `bad_arguments`; `message` is Korean) and leaves nothing open when it does.

Other exports: `parseArgs(argv)`, `resolveDataDir(options)`, `main(argv)`, `DEFAULT_STORE_FLUSH_MS`. `hub/server/index.js`
re-exports the building blocks (`createHubServer`, `checkHubOnly`, `resolveListenAddresses`, `StreamHub`, ...).

## Where it listens (spec 9)

`127.0.0.1` always, plus the machine's **Tailscale IPv4 address** when there is one: an interface address in
`100.64.0.0/10` **on a tunnel interface only**: the interface name must be `utun*` (macOS) or `tailscale*`. A
carrier-grade-NAT address in that range on Wi-Fi or Ethernet (`en0`, `eth0`, ...) is never bound. Exactly one address is
used. Never `0.0.0.0`, never another interface. No Tailscale address: loopback only, and the log says so
(`listen_loopback_only`). The lookup happens at start and **again every 30 s while the hub runs** (`watchAddresses`,
option `addressWatchMs`; never in `--dev`): a hub that came up before Tailscale (a login service after a reboot) binds
the Tailscale address on the same port as soon as it exists (`listen_added`; a failed attempt is logged once as
`listen_wait` and retried). When a different Tailscale address replaces the old one, the old socket is closed after the
new one is bound (`listen_removed`); an address that only disappeared keeps its socket, and loopback is never closed.
`/api/state.urls` always names the addresses being served now. A Tailscale address that is gone by bind time is skipped
with a `listen_skipped` log line. A taken port is `HubStartError('port_in_use')`.

## Access classes and the hub-only guard (spec 9)

Every route has an access class in the table (`app.js`, `buildRoutes`):

| Class | Who | Routes |
|---|---|---|
| `public` | anyone who can reach the hub | all `GET`s except `/api/host-names`, static files |
| `views` | anyone on the private network, but a write needs a JSON body and (when an `Origin` header is present) an origin whose host:port equals the `Host` header | `POST /api/views`, `PUT /api/views/:id`, `DELETE /api/views/:id` |
| `hub` | only the hub machine itself, through `checkHubOnly` | `POST /api/devices`, `PATCH /api/devices/:id`, `DELETE /api/devices/:id`, `POST /api/devices/:id/helper`, `GET /api/host-names`, `PUT /api/settings` |

`checkHubOnly(req)` is the one function behind every `hub` route. All four must hold, otherwise `403 hub_only`:

1. **remote** the peer address is loopback: `127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`;
2. **host** the `Host` header's host part is `localhost`, `127.0.0.1` or `[::1]` (any port);
3. **origin** if an `Origin` header is present, its host is one of those three;
4. **type** a `POST`/`PUT`/`PATCH` that carries a body (`Content-Length` above zero, or any `Transfer-Encoding`) has
   content type `application/json`. A request without a body (the helper reinstall `POST`, `DELETE`, `GET`) is judged
   by 1 to 3 only (spec 9). `X-Forwarded-For` and friends are never read.

`assertRouteTable` runs when the table is built and refuses a changing route (`POST`/`PUT`/`PATCH`/`DELETE`) outside
`/api/views` that is not `access: 'hub'`, so a route added later without the guard stops the hub from starting.
`guard.test.js` also pins the exact route list. `isHubLocal` in `/api/state` is the same function applied to the
`/api/state` request itself (a hint for the screen: the real enforcement is the guard).
Refusals are logged (`hub_only_rejected`: reason, remote address, method, path; never a body or a query string).

## HTTP interface

All `/api/*` answers are JSON with `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`.
Device-reported text (process names, volume and adapter names, spec strings) is passed through unchanged as JSON
string values; the server never builds markup. Times are milliseconds since the epoch.

Errors: `{"error":{"code":"...","message":"<Korean>","detail":null}}`, `detail` only for `confirm_required`. HTTP status
is the one of the contract's `ERROR_CODES`, except these transport-level answers (the `code` is still one of the
documented ones): `405` + `Allow` header for a wrong method (`bad_request`), `413` for a body over the limit (`bad_request`,
default 64 KiB), `415` for a saved-view write whose body is not JSON (`bad_request`), `403` for a saved-view write from
another web site (`bad_request`), `500` for an unexpected failure (`bad_request`, details only in the log).
Unknown `/api/...` paths are `404 not_found`. Request bodies must be a non-empty JSON **object**, else `400 bad_request`.
No CORS header is ever sent and `OPTIONS` is refused.

| Route | Access | Request | Success response | Errors |
|---|---|---|---|---|
| `GET /api/state` | public | | `{devices, views, settings, warnings, latest, isHubLocal, urls, now}` (below) | |
| `GET /api/stream` | public | | `text/event-stream` (below) | |
| `GET /api/history` | public | `device` (listed device id), `series` (comma-separated value names), `from` and `to` (ms; `to` defaults to now), or `range` (`live`/`1h`/`24h`/`7d`/`30d`) instead of `from`, optional `points` (1..) | `{step, series:{name:[[ts,avg,min,max],...]}}` exactly as the store returns it (a name without data is `[]`; a gap is missing points: break the line when two neighbours are more than 1.5 x `step` apart) | `bad_request` (no/unknown device, missing/unknown value name, malformed or reversed times, unknown range, bad points; value names containing a comma cannot be asked for), `not_found` (removed device) |
| `GET /api/procs` | public | `device`, optional `at` (ms, default now) | `{ts,cpu,ram,gpu}` of the nearest 1-minute snapshot within 2 minutes, else the JSON value `null` | same as history |
| `GET /api/warnings` | public | optional `since` (ms; default: now minus the retention) | array of `{id,deviceId,ruleId,series,state,startedAt,endedAt,peak}`; `active`/`unknown` first, then `cleared`, newest first | `bad_request` (malformed `since`) |
| `GET /api/views` | public | | array of views | |
| `POST /api/views` | views | a view (`name, deviceIds, chips, mode, range, forms, layout?`) | `201` + the stored view (`id`, `updatedAt` added) | `bad_request`, `duplicate_name` |
| `PUT /api/views/:id` | views | a whole view | `200` + the view | `bad_request`, `duplicate_name`, `not_found` |
| `DELETE /api/views/:id` | views | | `200` + the deleted view | `not_found` |
| `POST /api/devices` | hub | `{id}` | `201` + the device (spec 3.1 fields + `status`) | `invalid_name`, `unknown_host_name`, `duplicate`, `bad_request`, `hub_only` |
| `PATCH /api/devices/:id` | hub | `{displayName?, color?, order?}` | `200` + the device | `bad_request`, `not_found`, `hub_only` |
| `DELETE /api/devices/:id` | hub | | `200` + the removed device record (`removedAt` set) | `cannot_remove_self`, `not_found`, `hub_only` |
| `POST /api/devices/:id/helper` | hub | (no body) | `200` `{ok, reason?, helper, message}`; `reason` is `not_needed`, `unreachable`, `auth_failed`, `unsupported`, `failed` or `stopped` when `ok` is false; `message` is Korean. May take up to a few minutes (build + copy). | `not_found` (unknown or removed device), `hub_only` |
| `GET /api/host-names` | hub | | `[{name, removed}]`: SSH connection names that are valid device ids and not currently listed; `removed: true` for ids that exist as removed devices | `hub_only` |
| `PUT /api/settings` | hub | `{warningRules?, retentionDays?, confirmErase?}` | `200` + `{warningRules, retentionDays}` | `bad_request` (also the 500 of a failed clean-up, see below), `confirm_required` (409, `detail` = `{olderThanDays, deviceCount, oldestTs}`), `hub_only` |

**Settings and the retention (spec 6.1, 10.1).** `retentionDays` must be a whole number 1..365. **Every** shortening
(a value lower than the current one) answers `409 confirm_required` (nothing changes) unless `confirmErase: true` is
sent; `detail` is `store.previewRetention(days)` and may report `deviceCount: 0` when nothing would be erased. With the
confirmation the setting is saved and `store.applyRetention(days)` erases. Raising or keeping the value needs no
confirmation. The store's retention is set in every successful path that carries `retentionDays`.

If `store.applyRetention` throws after the setting was saved (the store first adopts the new value, then erases), the
**new setting stays** and so does the store's new value; its regular maintenance finishes the clean-up. The answer is
`500` with code `bad_request` and a Korean message saying the setting was changed and the clean-up will complete
shortly; the log gets `retention_apply_failed`. The only throw before the store adopts the value is a closed store
(the hub is stopping); the next start opens the store with the saved setting. A start-up opens the store with the
saved value.

**Devices.** Adding calls `config.addDevice`; the manager picks the new device up by itself (a revived device also gets
`engine.restoreDevice`). Removing calls `config.removeDevice` then `engine.removeDevice(id, now)`; the manager stops the
session and cleans the helper by itself. Both changes reach browsers as a `devices` event.

### `GET /api/state`

```
{
  devices:   [ {id, displayName, color, order, kind, local, status, statusReason, helper:{state,reason,leftover},
                series|null, lastSeenAt|null, spec|null, removedAt:null} ],      // listed devices only, spec 3.1
  views:     [ ...saved views ],
  settings:  { warningRules:[{id,target,op,threshold,sustainSec}], retentionDays },
  warnings:  [ ...open warnings (active and unknown) ],                           // the engine emits nothing at start
  latest:    { "<deviceId>": { ts, v:{name:number}, f:[names], at:{name:ms} } },   // devices that have answered
  isHubLocal: true|false,                                                          // would a change request from here pass?
  urls:      [ "http://127.0.0.1:4780/", ... ],                                    // every address the hub listens on (loopback first)
  now:       <ms>
}
```

`status`/`statusReason`/`helper`/`lastSeenAt` are the manager's runtime values (a device the manager has not started yet
reads `connecting`). The `latest[id]` entry, built by `hub/server/latest.js`:

| Field | Meaning |
|---|---|
| `ts` | time (ms) of the newest round |
| `v` | the **last known number of every value name**; the slow group (disk, battery, uptime, ssd) is absent from most rounds, so each round is merged into this map |
| `f` | the names whose **last read failed**. A failure is **sticky per name**: a name enters `f` when a round lists it as failed and leaves it only when a later round delivers a number for that same name. A round that does not mention a (slow) name changes nothing for it. A name in `f` keeps its old number in `v`: draw it dimmed as "읽기 실패", never as current |
| `at` | name -> time (ms, the hub's clock) of the **last successful read** of that name. `ts - at[name]` is how old a slow value is; a name that never had a number has no `at` |

A **new session starts clean**: when a device comes back to `online` after not being online, its entry (values, failed set,
`at`) is dropped, so numbers measured before an outage are never shown as current after it. While the device is not online
the last values are kept (the screen dims the card and shows "last response N minutes ago"). Names that are not in the
device's stored `series` (and not a computed `usedPct` of it) are never included: that is "측정 불가" and must not be
painted. A device whose `series` is `null` has never answered: show "아직 연결된 적 없음".

The `sample` stream event below carries the raw round (`v`, `f` of that round only). A screen that keeps its own copy
from `sample` events must apply the same rules (merge `v`, keep failures until the same name delivers a number, reset
on `status: online` after another status), or simply re-read `/api/state`.

### `GET /api/stream` (server-sent events)

Order for a screen: **read `/api/state` first, then connect to the stream.** On connect the stream sends nothing
historical, only `retry: 3000` and a `: connected` comment. Events (exactly these six names; `data` is one JSON line):

| Event | Payload |
|---|---|
| `sample` | `{deviceId, ts, v, f}`; `v` includes the computed values (`ram/main/usedPct` ...) |
| `status` | `{deviceId, status, statusReason, helper, lastSeenAt}` |
| `procs` | `{deviceId, ts, cpu, ram, gpu}` |
| `warning` | the full warning record `{id, deviceId, ruleId, series, state, startedAt, endedAt, peak}` |
| `devices` | `{}`: a device was added, removed or changed, a `hello` changed `kind`/`spec`/`series`, **or the settings changed** (an addition to the spec so open screens re-read the rules and retention). The config and the manager both announce a `hello`; changes within a short window (25 ms) are merged, so browsers get ONE event per change. Re-read `/api/state`. |
| `views` | `{}`: saved views changed. Re-read `/api/views`. |

A comment line `: heartbeat <ms>` is sent every 15 s so idle connections stay open. A client is dropped when it closes, when a
write fails, or when more than 1 MiB of output is queued for it (a slow reader never blocks the others or grows memory).

## Static files and security headers

`web/` of the repository (option `webRoot`) is served at `/`; `/` is `index.html`, a directory answers with its
`index.html`. The URL path is decoded once and split into segments; `..`, hidden (dot) segments, NUL, backslashes and
encoded separators are refused, and the real path must stay inside the real path of the folder (symbolic links cannot
lead out). Content types: html, css, js/mjs, json/map, svg, png, jpg, webp, gif, ico, woff2, woff, txt (utf-8 where text).
`Cache-Control: no-cache` + `ETag` (`If-None-Match` answers `304`), so an updated screen is picked up. Only `GET`/`HEAD`.
A missing `index.html` gives a short plain Korean placeholder (200, `text/plain`). Only origin-form request targets are
accepted. **Every** response carries:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self';
                         connect-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
```

Note for the screen: the policy forbids inline `<script>`, inline `<style>` and `style="..."` attributes (setting
`element.style.x = ...` from a script is allowed). Put CSS and JS in files. If a vendored library needs more, change
`DEFAULT_CSP` in `http-util.js` (or pass the `csp` option) deliberately.

## Log file

`<data dir>/hub.log`: one JSON object per line (`at`, `event`, fields), at most 2 MiB (`logMaxBytes`), then renamed to
`hub.log.1` (one previous file is kept). Events: `start` (addresses, port), `listen_loopback_only`, `listen_skipped`, `listen_added`, `listen_wait`, `listen_removed`,
`status` (device status changes), `helper` and the manager's other events (helper install/remove results, `ssh_refused`,
`device_started/stopped/purged`), `helper_reinstall`, `device_added`, `device_removed`, `device_changed`,
`settings_changed`, `retention_erased`, `retention_apply_failed`, `view_created/updated/deleted`, `hub_only_rejected`, `view_write_rejected`,
`stream_client_dropped`, `launchd_log_unbounded` (`launchd.log` could not be rotated at start; `message` = why), `error`, `stop`. Never request bodies, query strings, process command lines or secrets;
strings are cut at 300 characters.

## Development mode

`--dev` (or `startHub({dev: true})` without a `spawn`) builds the fake environment of `devmode.js`: `createFakeSpawn` from
`test/fixtures/fake-device`, the six default ids as SSH names, a fake helper that is a tiny shell script, and home
folders under `<data dir>/dev-homes/<id>` (the helper commands of the fake Macs really run in `/bin/sh` there). `m01`,
`m02` (the local one), `m03` are Macs; `win1` is a Windows PC whose GPU temperature swings around the warning threshold
(a warning starts and ends now and then); `win2` never answers (`응답 없음`); `win3` has Korean volume and process names.
Nothing outside the data folder is written and `ssh` is never started.

## Tests

`hub/server/*.test.js` (run by `npm test`): `guard.test.js` (each of the four conditions in its own test, the
table-driven "every changing route is guarded" test), `routes.test.js` (every route and error), `stream.test.js`,
`static.test.js`, `listen.test.js`, `hub.test.js` (startup refusals, wiring, log, development mode, graceful stop, the real
process). They start a hub in-process on a temporary folder with the fake devices (port 0, no `ssh`); `testkit.js` has the
helpers. A non-loopback peer cannot be opened in a test, so those cases call the request handler with a made-up peer
address (`fakeCall`).
