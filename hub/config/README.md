# hub/config

The settings file of the hub: device list, saved views ("내 보기"), warning rules, retention days and
`selfDeviceId`, in one JSON file that is replaced atomically. Zero dependencies, synchronous API.
Spec sections: 3.1, 3.3, 3.4, 7.5, 8, 6.1, 11. Shared constants come from `hub/contract.js`.

## Exports (`hub/config/index.js`)

| Export | Meaning |
|---|---|
| `openConfig(options)` | Opens (or creates) the file and returns the configuration object below. |
| `ConfigError` | A rule was broken by the caller. `err.code` is a key of `ERROR_CODES`, `err.status` its HTTP status, `err.message` plain Korean for the owner, `err.detail` is `null`. |
| `ConfigFileError` | The file could not be used. `err.kind`: `corrupt` · `invalid` · `unreadable` (refuse to start; the file is left untouched) · `write_failed` (a change was not saved; memory and disk are unchanged) · `closed`. |
| `CONFIG_EVENTS` | `['devices','views','settings']`. |
| `DEFAULT_FLUSH_INTERVAL_MS` | 60000. |

### `openConfig({ path, hostNames, now?, selfDeviceId?, flushIntervalMs?, newId?, onError?, timers?, fs? })`

* `path` settings file. Missing file (and its folders) is created with defaults. A file that exists but
  cannot be read or parsed, or fails validation, throws `ConfigFileError` and is **never** overwritten.
  Leftover temporary files of this file from a crashed write are removed on open.
* `hostNames()` returns the SSH host names the hub knows (no wildcard definitions). Sync, must return an
  array; a promise or non-array throws `TypeError`, an exception propagates (adding fails closed).
  This module never reads SSH configuration itself.
* `selfDeviceId` (default `m02`) is used only when the file is created; an existing file's value wins.
* `now`, `flushIntervalMs`, `timers`, `fs`, `newId` are injection points for tests.
* `onError(err)` receives background write failures and exceptions thrown by listeners.

### The returned object

Devices (spec 3.1; objects have `id displayName color order kind local statusReason helper series lastSeenAt spec removedAt`, no `status`):

* `listDevices({includeRemoved?})` · `getDevice(id, {includeRemoved?})` (`null` when absent) — copies, ordered by `order`.
* `addDevice(id)` — `invalid_name` → `unknown_host_name` → `duplicate`, checked in that order. A removed id is
  revived (same `displayName`, `color`, `order`; `removedAt` cleared; `statusReason` reset). New devices get the
  next `order` and the first palette colour not used by a listed device.
* `removeDevice(id)` — sets `removedAt`; `cannot_remove_self` for `selfDeviceId`; `not_found` otherwise.
* `purgeDevice(id)` — deletes a removed device's record (`not_found`; `bad_request` if it is not removed). No event.
* `patchDevice(id, {displayName?, color?, order?})` — 1..40 characters, `#rrggbb`, integer; all or nothing.
* `updateRuntime(id, {kind?, spec?, series?, helper?, lastSeenAt?, statusReason?})` — also valid for removed devices.
  Memory is updated immediately; the file is written at most once per `flushIntervalMs` (next update after the
  interval, a timer, `flush()` or `close()`). `devices` fires only when `kind`/`spec`/`series` changed.

Saved views (spec 7.5; `id`, `updatedAt` generated here):

* `listViews()` · `getView(id)` · `createView(input)` · `updateView(id, input)` (whole replacement, last write wins) · `deleteView(id)`.
* `input` = `{name, deviceIds: 'all'|string[], chips, mode, range, forms, layout?}`. Name 1..40 chars, NFC, unique
  (`duplicate_name`). Tile-name keys of `forms`/`layout` are only checked to be strings; values are checked against the
  contract (`FORMS`; layout cells are integers `{x,y,w,h}` inside the 12-column grid). Unknown or removed device ids are kept.

Settings (spec 8, 6.1, 10.2):

* `getSettings()` → `{warningRules, retentionDays}` · `setSettings({warningRules?, retentionDays?})` (`confirmErase` ignored).
  Only `threshold` and `sustainSec` of the five fixed rules can change; `retentionDays` 1..365. The "shrinking needs
  confirmation" step is the server's job, not this module's.
* `getSetting(name)` / `setSetting(name, value)` with the names from the contract's `settingNames()`; `value` may be
  the string a command line gives (`'30'`, `'82.5'`).

Plumbing: `on(event, listener)` → unsubscribe function (listeners get no arguments) · `flush()` · `close()` (flushes, then refuses changes; call on shutdown) · `selfDeviceId` · `path`.

## Behaviour worth knowing

* Every structural change builds the new state on a copy, writes the file (temp file in the same directory → fsync →
  rename), and only then adopts the copy: a failed write leaves memory and disk unchanged and throws `write_failed`.
* An unchanged `patchDevice`, `setSettings` or `updateRuntime` writes nothing and announces nothing.
* The file format is strict (`version: 1`, exact key sets). Unknown keys make the file "invalid" rather than being dropped.

## Example

```js
import { openConfig } from './hub/config/index.js';

const config = openConfig({
  path: '/path/to/data/settings.json',
  hostNames: () => ['m01', 'm02', 'm03', 'win1', 'win2', 'win3'], // later: read from the SSH configuration
});
config.on('devices', () => console.log('devices changed'));

try {
  config.addDevice('prod-server');
} catch (err) {
  console.log(err.code, err.message); // 'unknown_host_name' + a Korean sentence
}
config.updateRuntime('m01', { kind: 'mac', lastSeenAt: Date.now() }); // throttled write
const view = config.createView({ name: '작업용', deviceIds: 'all', chips: ['cpu'], mode: 'compare', range: '1h', forms: { '*:cpu': 'line' } });
config.setSetting('retentionDays', '45');
config.close();
```
