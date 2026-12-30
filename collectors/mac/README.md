# macOS collector (`collectors/mac`)

`collect.sh` measures a Mac with built-in commands only (no administrator rights, nothing
installed, nothing written) and prints the device-to-hub lines of spec 4.5 on standard output
until its output pipe closes.

## Exports (`index.js`)

| Export | Meaning |
|---|---|
| `scriptPath` | absolute path of `collect.sh` |
| `remoteCommand` | `['/bin/sh', '-s']`. Append it after the ssh options and the device name; write `readScript()` to the ssh process's standard input. The hub may close that input afterwards or keep it open |
| `localCommand` | `['/bin/sh', scriptPath]`. Runs the same script on the hub machine without SSH; standard input is not needed (`'ignore'`) |
| `readScript()` | the script text (UTF-8 string) for `remoteCommand`'s standard input; throws if the file is unreadable |

```js
import { spawn } from 'node:child_process';
import { remoteCommand, localCommand, readScript } from './collectors/mac/index.js';

// remote: the script travels over the SSH session, nothing is stored on the device
const ssh = spawn('ssh', [...sshOptions, deviceName, ...remoteCommand], { stdio: ['pipe', 'pipe', 'pipe'] });
ssh.stdin.write(readScript());

// local (the hub machine itself)
const local = spawn(localCommand[0], localCommand.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
```

Reading the output: one JSON object per line, validate each with `parseDeviceLine` from
`hub/contract.js`. The first line is always `hello`. Ending the session (closing the pipe,
killing ssh) stops the script and everything it started within a few seconds.

## What it prints

| Line | When |
|---|---|
| `hello` | once, first: `proto`, `kind: "mac"`, the spec card (6.3), `series` |
| `s` | every 2 s: the fast group; every 60 s the slow group is merged into that round's line |
| `p` | every 10 s: top 5 by CPU and by memory, process **names** only (`gpu` is `null`) |
| `spec` | hourly, the spec card again |

`series` (what this Mac can provide): `cpu/total/usage|load1`, `gpu/<n>/usage`, `vram/<n>/used`
(Apple GPUs share RAM: no `vram/*/total`), `ram/main/used|total|swapUsed|pressure`,
`disk/all/readRate|writeRate`, `disk/<volume>/used|total` (the user-visible data volume of the
internal disk, plus other internal non-hidden volumes under `/Volumes`; named like Finder shows
it, e.g. `Macintosh HD`), `net/<interface>/rxRate|txRate` (interfaces that are up at start, not
loopback), `battery/main/percent|charging|health` (only on a Mac with a battery),
`uptime/main/seconds`, plus whatever the helper announces.

Value rules (spec 5.3):

* A value this Mac can never provide is not in `series`.
* A value in `series` that could not be read this round goes to `f`, never as `0`. One failing
  command only affects its own values.
* A slow-group value is simply absent from the rounds in which it is not due. A helper value
  that the helper left out of both its `v` and `f` is likewise "not read this time".
* The series list is fixed for the session (spec 4.5: one `hello`). Interfaces and volumes that
  appear later are not reported until the next connection; one that disappears goes to `f`.

How values are defined: `cpu/total/usage` = user + system percent of the last 2 s (`iostat`,
whole percent); `ram/main/used` = Activity Monitor's "Memory Used" (anonymous - purgeable +
wired + compressor pages); `ram/main/pressure` = 100 - `kern.memorystatus_level`;
`disk/<v>/used` = capacity - free space of the APFS container (what Finder shows);
`gpu/<n>/usage` = "Device Utilization %" and `vram/<n>/used` = "In use system memory" of the
accelerator in the I/O registry (`PerformanceStatistics`); `disk/all/*Rate` = the byte counters
("Bytes (Read)" / "Bytes (Write)") of every `IOBlockStorageDriver`, matched by registry id between two
readings; rates = counter difference / elapsed seconds; process CPU % =
CPU seconds used since the previous list / seconds between lists (100 = one core), so the
first `p` line comes one interval after start.

Per-core CPU load is **not** produced here: no built-in command exposes it without administrator
rights. It arrives through the helper as `cpu/core<n>/usage`.

## The optional helper

If `$HOME/.fleet-dash/fleet-helper` exists and is executable it is started once as
`fleet-helper --stream 2` (standard input `/dev/null`). Its `h-hello` series are added to
`hello.series` (the script waits up to 3 s for it before printing `hello`), its `h` records are
merged into the `s` lines. No helper, a failing start, an invalid hello or a late hello all mean
"no helper": its names are simply not in `series`. If it dies or goes silent later, every name it
announced is reported in `f` and the script keeps running; it is not restarted.

## Commands used (all read-only, absolute paths)

`iostat -n 0 -C -w 2` (one streaming process), `vm_stat` and `sysctl vm.swapusage kern.memorystatus_level` (only when the reader below is not available), `sysctl` (`kern.boottime`, `hw.*`), `netstat -inb` (`-n`: without it name lookups
can take seconds), `ifconfig -lu`, `ioreg -r -d 0 -w 0 -y -c AppleSmartBattery` (battery, every 60 s; also `-c IOAccelerator` and `-c IOBlockStorageDriver` when the reader below is not available),
`df -kPl`, `mount`, `diskutil list internal` (start only), `ps -Aco pid,time,rss,comm` (`-c`: executable
name only, never arguments), `system_profiler SPHardwareDataType -json`, `sw_vers`, `hostname`, and the
reader below. Every child gets standard input from `/dev/null` (the reader: a pipe from this
script) and a 4 s timeout. `/usr/bin/perl` (shipped with macOS) is required; without it the script prints
one line on standard error and exits 1.

### The reader

GPU load, graphics memory and the disk byte counters are only in the I/O registry. `ioreg` needs 10 to 15 ms
of CPU per call (more on a Mac with a bigger registry; `-d`, `-k`, `-n`, `-a` and a single class do not make
it cheaper; `-c` takes one class only), and two calls per round were most of the script's cost. Every process
start costs about 1 ms of CPU in the child plus about 1 ms in perl, even for `vm_stat` or `sysctl`. So the
script starts one long-lived `/usr/bin/osascript -l JavaScript -e <program>` (ships with macOS; the program
text is inside `collect.sh`, nothing is written) that makes the same system calls the commands make:

| What | Call in the reader | Replaces |
|---|---|---|
| GPU `usage`, `mem`, name | IOKit: `IORegistryEntryCreateCFProperty` of every `IOAccelerator` | `ioreg -c IOAccelerator` |
| disk byte counters per storage driver | IOKit, same for `IOBlockStorageDriver` | `ioreg -c IOBlockStorageDriver` |
| page counts (`vm`, `pg`) | `host_statistics64(HOST_VM_INFO64)`, page size | `vm_stat` |
| swap used (`sw`), memory level (`lv`) | `sysctlbyname("vm.swapusage")`, `("kern.memorystatus_level")` | `sysctl vm.swapusage kern.memorystatus_level` |

Per round, perl writes a sequence number to its standard input; the reader answers with one JSON line (the
registry values as numbers, the kernel structures as base64 of the raw bytes, decoded by perl). Each reading is
taken when asked for; nothing is cached or repeated. About 2 ms of CPU per round, instead of 4 child processes.
The swap figure keeps the rounding of `sysctl` (MiB with two decimals), so it equals what the command gave.

* The first reading is the discovery reading (GPU count and names) and has the start-up time to answer
  (up to the larger of `HELLO_WAIT_MS` and `CMD_TIMEOUT_S`). If the reader cannot start or does not answer, the whole
  session uses the commands of the earlier versions.
* A part a reply leaves out or cannot be decoded (GPU class not found, no vm figures, ...) is read with the
  command that used to give it, in that round. A GPU entry without a figure goes to `f` for that figure.
* If a request goes unanswered in time, or the reader dies, it is stopped and the commands are used from then on
  (that same round already). Replies with an older sequence number are dropped.
* When this script ends (or is killed) the reader is stopped; if perl is killed without cleanup the reader
  sees end of input on its pipe and exits.
* `FLEET_MAC_IOKIT=0` forces the commands (diagnostics, comparisons).

Process tree: `sh` -> `perl` -> {`iostat`, `osascript`, `fleet-helper`}; short-lived commands come and go.
Cost, measured on a MacBook Pro (M5 Max, load average 4 to 8), 60 s steady state, percent of one core:
2.5 with the commands, 1.2 with the reader (perl 0.13, its short children 0.5, `osascript` 0.11, the
helper 0.35, which is not part of this script). The project's live check (`npm run check:live`, 36 s window) gave,
before and after: M1 Max 4.5 to 5.1 -> 2.4, M3 Ultra 5.9 -> 3.5 (of which the helper 1.1), M5 Max 2.5 to 3.1 -> 1.2.
On the M1 and the M3 the `osascript` share was 0.4 to 0.5 (0.1 on the M5). What is left in the children: the 10 s process list
(about 30 ms of CPU, of which 13 ms is the executable-name column: `ps -c` names differ from
`proc_pidpath` names for about 3 % of processes, so it cannot be replaced), `netstat -inb` every round
(about 2 ms), and the 60 s group (`df`, battery `ioreg`, `sysctl kern.boottime`).

## Lifetime

The script stops (and kills its children) when a write to standard output fails, on SIGPIPE,
SIGTERM, SIGHUP, SIGINT, and when the shell that started it disappears. `iostat` and the helper
also end by themselves at their next write once the pipe is gone.

## Tests and fixtures

`collect.test.js` replays recorded outputs. Test-only environment variables (`FLEET_MAC_*`, all
optional; defaults are the contract `DEFAULTS`): `FIXTURES` (directory of recorded outputs; also
switches to a fake clock), `ROUNDS` (stop after N fast rounds; 5 in fixture mode), `FAST_MS`,
`PROCS_MS`, `SLOW_MS`, `RARE_MS`, `PROCS_TOP`, `HELLO_WAIT_MS`, `CMD_TIMEOUT_S`, `PACE_MS` (real
wait per round in fixture mode), `FAKE_NOW` (epoch seconds of the fake clock), `HELPER` (path of
a stand-in helper), `IOKIT_CMD` (path of a stand-in reader process), `IOKIT` (`0`: always use `ioreg`),
`DEBUG` (diagnostics on stderr).

Fixture naming: the n-th call of the command labelled `<label>` reads `<label>.<n>.out`, else
`<label>.out`; `<label>.fail` (or `<label>.<n>.fail`) makes it fail; `iostat.stream` is the
whole iostat output; `iokit.<n>.out` is the reader's n-th reply (1 = discovery, 2 = baseline, 3.. = rounds;
a set without `iokit.1.out` makes the collector use the recorded `ioreg_gpu`/`ioreg_blk` outputs instead);
`volumes.out` lists `<name><TAB><link target>` for `/Volumes`. Labels are
the first argument of `run_cmd` in `collect.sh`. `test/fixtures/mac/record.mjs` records a new
set from the Mac it runs on (personal data removed); `test/fixtures/mac/real/` is one such set;
`test/fixtures/mac/record.mjs <dir> 8 2 --iokit-only` records only the reader replies (it runs the program text
embedded in `collect.sh`); `test/fixtures/mac/fake-helper.sh` is the stand-in helper and
`test/fixtures/mac/fake-iokit.sh` the stand-in reader (modes: silent, hang, die, stale and junk replies); `test/fixtures/mac/sample-live-30s.ndjson`
is 30 s of real output of the script.

Run against this Mac for real: `FLEET_MAC_LIVE=1 npm test`.
