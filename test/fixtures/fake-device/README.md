# fake-device

A fake fleet-dash device for tests and for a later development mode (`--dev`). It plays the device side of
spec 4.5 and nothing else: it never reads the real machine and never touches the network.

| File | What |
|---|---|
| `core.js` | `FakeDeviceCore(options, io)`: the device. No process or stream code, everything goes through `io.write/writeErr/exit`. Also `defaultSeries(kind)`, `defaultSpec(kind)`. |
| `fake-device.js` | The core as a real program: `node fake-device.js '<json options>'` (or `FLEET_FAKE_DEVICE`). `watchStdin: true` makes it end when standard input ends, like the real Windows collector. |
| `index.js` | `spawnFakeDevice(options)` (a real child process) and `createFakeSpawn(config)` (a `spawn` function for the connection manager), `SSH_ERRORS` (the C-locale texts of ssh's failures), `parseSshArgs`. |

## Options (`FakeOptions`, see the JSDoc in `core.js`)

`kind` (mac / windows / unsupported) · `series` · `spec` · `intervalMs` (2000) · `procsIntervalMs` (10000, 0 = never) ·
`slowEvery` (30: the slow group only every Nth `s` line, as in the real collectors) · `helloDelayMs` · `noHello` (+ `raw`) ·
`values` (`{name: number | {base, amp, periodMs}}`) · `failed` (always in `f`) · `failedRounds` · `missing` (in neither `v` nor `f`) ·
`silentAfterSamples` (stops writing, stays alive) · `die` (ends with ssh's status 255 after N samples) · `garbage` (raw lines before round N) ·
`exit` (ssh-like error text and status 255, no hello) · `hot` (values above every default warning threshold) · `korean` · `seed` · `procsTop`.

Without `values` the numbers are deterministic and slowly varying (a sine plus a small wobble per name and seed) and stay
plausible for their unit (percentages 0-100, bytes below the announced totals), so several fake devices can run for ever.

## `createFakeSpawn({devices, local, mode})`

Inject the result as `spawn` into `createConnectionManager`. It reads the `ssh` argument arrays like OpenSSH does and answers
as the device named there (`devices[id]`, mutable while running):

| Call | Answer |
|---|---|
| `ssh ... <id> 'cmd /c ver; uname -s'` | `Darwin` / `Microsoft Windows [Version ...]` / `Linux` by `kind` |
| `ssh ... <id> /bin/sh -s` | the macOS collector: plays `collector` (options, or `(attempt) => options`) |
| `ssh ... <id> powershell ...` | the Windows collector: same, and it ends when standard input ends |
| `ssh ... <id> '/bin/sh -c ...'` | the helper commands really run in `/bin/sh` with `HOME = device.home` |
| any ssh call while `connectError` is set | ssh's message (`timeout`, `refused`, `resolve`, `network`, `closed`, `key_rejected`, `host_key_unknown`, `host_key_changed`) and status 255 |
| a host that is not in `devices` | "Could not resolve hostname" |
| a non-ssh call | the hub's own device: plays `local.collector` |

`mode: 'inproc'` (default) runs the collectors inside the calling process behind stream pairs; `'process'` runs them as real
child processes (real pids). The returned function has `.calls` (every call with its `role`, `host`, `at`, `child`),
`.maxConcurrent` / `.active` (processes alive at once per device) and `.live`.

## For a development mode (`--dev`)

Build one `createFakeSpawn({devices: {<id>: {kind, home, collector: {seed, ...}}}})` for the fake device list, a
`helper: {version, build}` whose `build` returns a tiny executable that prints its version on `--version` (the install script
really runs it), a temporary `home` directory per fake Mac, and pass all three to `createConnectionManager` together with
`hostNames: () => <the fake ids>`. Leave `intervalMs` at its default (2000) and vary `seed` per device for plausible, slowly
moving values that never stop. `kind: 'windows'` devices need no `home` and no helper.
