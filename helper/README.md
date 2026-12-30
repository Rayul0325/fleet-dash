# helper — macOS sensor helper (`fleet-helper`)

One small native program for Apple Silicon Macs (single C file, system `clang`, system frameworks only).
It reads fans, temperatures, power, SSD health/wear and per-core CPU load **without administrator rights**
and prints one JSON line at a time. The hub builds it once on the Mac it runs on and copies
`helper/out/fleet-helper` to `~/.fleet-dash/` on each Mac (spec 4.3). Nothing is downloaded; there is no
third-party code.

## Files

| File | What |
|---|---|
| `fleet-helper.c` | the whole program |
| `build.sh` | compiles to `helper/out/fleet-helper` (git-ignored) |
| `VERSION` | one line; embedded at build time, printed by `--version` |
| `index.js` | exports for the hub (below) |
| `helper.test.js` | tests (`npm test`) |

## Exports (`import … from './helper/index.js'`)

| Export | Meaning |
|---|---|
| `sourcePath` | absolute path of `fleet-helper.c` |
| `buildScriptPath` | absolute path of `build.sh` |
| `binaryPath` | where `build()` puts the binary: `helper/out/fleet-helper` |
| `versionPath` | absolute path of `VERSION` |
| `version` | first line of `VERSION`, trimmed; what `fleet-helper --version` prints |
| `build(options?)` | `Promise<{ok:true, binaryPath, version} \| {ok:false, reason, message, detail}>`; never throws or rejects. `reason` is one of `no_compiler`, `compile_failed`, `bad_source`, `smoke_failed`, `not_macos_arm64`, `script_error`; `message` is plain Korean for a person; `detail` is the raw compiler output for a log. `options.env` replaces the child environment, `options.timeoutMs` defaults to 120000. An existing binary is only replaced after the new one compiled and answered `--version`. |

```js
import { build, binaryPath, version } from './helper/index.js';

const r = await build();
if (!r.ok) console.log(r.reason, r.message); // helper=failed + reason (spec 4.3)
else console.log(`built ${binaryPath} ${version}`);
```

## Command line

```
fleet-helper --version          prints the VERSION line, exit 0
fleet-helper --once             prints the hello line and one h line, exit 0
fleet-helper --stream <seconds> hello line, then one h line every <seconds> (0.1 ... 3600), runs until stdout closes
```

Wrong arguments: a one-line Korean usage text on stderr, nothing on stdout, exit 2.
Every line is flushed at once. When the reader of stdout goes away the program leaves quietly with exit 0
(SIGPIPE is ignored and the write error is handled; a kqueue watch on stdout also notices a closed reader while
it is waiting between rounds, so a long interval does not delay the exit). It never reads input, never writes a
file, never uses sudo, never registers anything to start automatically. CPU cost is about 8 ms per round
(0.4 % of one core at `--stream 2`, measured on an M5 Max).

### Line format (checked by `parseHelperLine` in `hub/contract.js`)

```
{"t":"h-hello","series":["fan/0/rpm","temp/soc/celsius", ...]}
{"t":"h","v":{"fan/0/rpm":8415,"temp/soc/celsius":50.3223},"f":["power/cpu/watts"]}
```

* `series` = every value name that answered when the program started. It can be empty; the program then keeps
  running and prints `{"t":"h","v":{},"f":[]}` every round.
* `v` = values read this round, `f` = names from `series` whose read failed this round. A value that cannot be
  sanity-checked is never printed: it goes to `f`. Nothing is ever zero-filled.
* Per-core values need two tick snapshots, so the **first** `h` line has no `cpu/core<n>/usage` at all (neither in
  `v` nor in `f`); they appear from the second line on. `--once` therefore never contains them.

## What is read, and how it is chosen

| Names | Source | Rule |
|---|---|---|
| `fan/<n>/rpm` | SMC (`FNum`, `F<n>Ac`) | one name per fan that answers; 0 rpm is a real reading; accepted range 0..30000 |
| `temp/<group>/celsius`, `temp/hottest/celsius` | HID thermal sensors (page 0xff00, usage 5) | grouping below; each reading must be in (10, 120] °C — sentinels such as -9200 and -999 are rejected |
| `power/system/watts` | SMC `PSTR` | accepted range 0..1000 W |
| `power/cpu/watts`, `power/gpu/watts` | IOReport "Energy Model" cumulative counters (`CPU Energy`, `GPU Energy`, also `DIE_<n>_…` on multi-die chips) | watts = counter difference / elapsed time. A CPU can never draw 0 W, so a CPU counter that does not move is treated as a dead source: not announced at start, and a round without movement goes to `f`. The GPU may be power-gated, so a zero difference is allowed there |
| `ssd/<disk>/health`, `ssd/<disk>/wear` | NVMe SMART user client (public IOKit header) | `<disk>` = BSD name of the whole disk (`disk0`). `wear` = SMART "percentage used". The drive is asked at most once a minute; in between the last answer is repeated |
| `cpu/core<n>/usage` | `host_processor_info` tick counters | busy share of the interval, 0..100; one name per logical core |

Nothing is hard-coded per chip: sensors are enumerated at start and only what answers is announced.
The private interfaces (HID event system, IOReport) are looked up with `dlsym`, so a macOS release that removes a
symbol removes only those values and does not break the program.

### Temperature grouping rule

Apple Silicon exposes dozens of raw sensors (the M5 Max here: 78 HID services, many with the same name). Each
sensor is sorted by its **own product name** (case-insensitive substring), then the readings of a group are
averaged:

| Group name | Sensors whose name contains |
|---|---|
| `cpu-performance` | `pacc`, `pcpu`, `p-core` |
| `cpu-efficiency` | `eacc`, `ecpu`, `e-core` |
| `gpu` | `gpu` |
| `ssd` | `nand`, `ssd` |
| `battery` | `battery`, `gas gauge` |
| `soc` | `tdie`, `soc` (on-chip die temperature, e.g. `PMU tdie1`) |
| (ignored, not thermal readings) | `als-temp` (ambient light), `tcal` (calibration reference) |
| (only counted for `hottest`) | everything else, e.g. `PMU tdev*` |

`temp/hottest/celsius` is the maximum over all accepted sensors. A group is announced only if at least one of its
sensors gave a valid reading at start; in a later round a group with no valid reading goes to `f`. Which groups
exist therefore differs per chip: older chips name P/E-core cluster sensors (`pACC`/`eACC`), the M5 Max here only
exposes die sensors (`PMU tdie*`), which land in `soc`. SMC temperature keys are deliberately not used: their
four-letter names are unlabeled and differ per chip, so a value could not be attributed honestly.

### SSD health mapping (`ssd/<disk>/health`)

From the NVMe critical-warning byte, the "percentage used" and the spare capacity:
`2` (failed) if the reliability-degraded bit (0x04) or read-only bit (0x08) is set, or percentage used >= 100;
else `1` (warning) if any other critical-warning bit is set (spare below threshold, temperature, volatile-memory
backup), or available spare <= its threshold, or percentage used >= 90; else `0`.

## Build

`./build.sh` (or `build()`): `xcrun --sdk macosx clang -O2 -arch arm64 -mmacosx-version-min=11.0`, linked against
IOKit and CoreFoundation only. The deployment target **11.0** is the first macOS release that runs on Apple
Silicon, chosen so one binary runs on every Apple Silicon Mac whatever macOS it has; no API newer than 11.0 is
used (`kIOMainPortDefault` is avoided for that reason). The build goes to a scratch folder under `out/`, is
smoke-tested (`--version` must equal `VERSION`), and is moved into place atomically. Exit codes: 0 ok, 3 no
compiler/SDK, 4 compile failed, 5 broken source tree, 6 built file does not run. The linker adds an ad-hoc code
signature, which is enough for a copied file to run on another Mac.

## Test switch (never set in production)

`FLEET_HELPER_TEST=…` changes behaviour only for tests:

* `no-sensors` — every reader reports "unavailable": empty `series`, the program keeps running.
* `fail-reads` — series are discovered normally, but every later read fails (everything goes to `f`).
* `selftest` — print the results of the pure decision functions (sanity ranges, sensor grouping, SSD health
  mapping, per-core arithmetic) as one JSON line, then exit. Lets tests pin rules that a single machine cannot
  trigger (sentinel sensors, a failing SSD, a counter wrap).

## Verified here and not verified

Everything above was run on one machine: an Apple M5 Max MacBook Pro, macOS 27.3. Not tested: M1 Max and M3 Ultra
(sensor names, multi-die `DIE_<n>_` energy channels, SMC keys may differ — T14 checks them), macOS releases older than
27, and running through an SSH session (T14). Source of the SMC struct layout, the HID thermal usage page and the
IOReport channel names: the same public/semi-public interfaces other tools use; they are undocumented and may change.
