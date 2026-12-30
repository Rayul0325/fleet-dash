# Windows collector

Reads hardware values on a Windows 11 PC and prints them as lines of JSON (spec 4.5) for the hub.
Runs under the Windows PowerShell 5.1 that ships with Windows, as the ordinary logged-in user.
Nothing is installed, nothing is written on the device (no file, no temp file), nothing is elevated,
no process is stopped, only built-in .NET APIs, performance counters, WMI queries and (when present)
`nvidia-smi` are read.

## Files

| File | What |
|---|---|
| `collect.ps1` | the collector. Pure ASCII, PowerShell 5.1 syntax. Sent over the SSH session's standard input, never stored on the device |
| `index.js` | what the hub imports |
| `record.js` | developer tool that runs the collector on a real device and records the output (not used by the hub) |
| `*.test.js` | `index.test.js` (launcher), `collect.static.test.js` (text of the script), `recordings.test.js` (real recordings in `test/fixtures/windows/`) |

## Exports of `index.js`

| Name | Meaning |
|---|---|
| `scriptPath` | absolute path of `collect.ps1` |
| `remoteCommand` | frozen array, append after the ssh options and the device name: `['powershell','-NoProfile','-NonInteractive','-EncodedCommand','<base64>']` |
| `scriptWaitMs` | how long the started command waits for the whole script before it ends itself (60 s) |
| `scriptEndMarker` | the line `#FLEET-DASH-END` that ends the script on standard input |
| `stdinPayload(script?)` | text to write to standard input once: the script (LF line ends) + the marker line |
| `readScript()` | contents of `collect.ps1` |
| `bootstrapSource`, `encodeCommand(text)` | the PowerShell text inside the encoded command, and the UTF-16LE base64 encoder (exposed for tests) |

## Usage (hub side)

```js
import { spawn } from 'node:child_process';
import { remoteCommand, stdinPayload } from './collectors/windows/index.js';

// deviceId is ONE argument of the array, never part of a shell string
const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', deviceId, ...remoteCommand]);
child.stdin.write(stdinPayload()); // do NOT call child.stdin.end(): keep standard input open
child.stdout.on('data', (chunk) => { /* split on "\n", parseDeviceLine() each line */ });
// to stop: child.kill() -- the collector notices within about 2 s (see Lifetime)
```

Why a bootstrap: the default SSH shell on these machines is `cmd.exe` with a Korean code page. It mangles
quotes and non-ASCII text and limits a command line to 8,191 characters. The command above is about 1.6 KB
and contains only letters, digits, `-`, `+`, `/`, `=`. The encoded payload sets UTF-8 console output,
reads standard input line by line until the marker line, and runs the text (`Invoke-Expression`).
When the marker line has not arrived within `scriptWaitMs`, it ends itself (exit code 3).
The script is read from standard input, so no quoting problem exists for it.

## Output

`hello` (once, first), then every 2 s an `s` line, every 10 s a `p` line, hourly a `spec` line.
All intervals are named variables at the top of `collect.ps1` (equal to `DEFAULTS` in `hub/contract.js`;
a test checks that).

| Group | Names | Cadence |
|---|---|---|
| cpu | `cpu/total/usage`, `cpu/core<n>/usage` (one per logical processor) | 2 s |
| ram | `ram/main/used`, `ram/main/swapUsed` (page file in use; left out if no page file) | 2 s |
| disk rates | `disk/all/readRate`, `disk/all/writeRate` | 2 s |
| net | `net/<adapter>/rxRate`, `txRate` for adapters that are Up and have counters (Tailscale included; loopback and down adapters skipped) | 2 s |
| gpu | `gpu/<n>/usage\|temp\|power\|fan`, `vram/<n>/used\|total` via ONE `nvidia-smi` CSV call per round; only names whose value was numeric at start are announced | 2 s |
| slow | `ram/main/total`, `disk/<letter>/used\|total` (fixed drives), `uptime/main/seconds`, `battery/main/percent\|charging` (only if `Win32_Battery` has an instance) | 60 s, merged into that round's `s` line |
| rare | `ssd/disk<id>/health` (from `MSFT_PhysicalDisk.HealthStatus`) and `ssd/disk<id>/wear` (only when the reliability counter has a value), SSD/NVMe disks only | at start, then hourly |

Not provided on Windows (owner decision): `fan/*/rpm`, `temp/*`, `power/system`, `power/cpu`,
`cpu/total/load1`, `ram/main/pressure`. They are not in `series` and nothing tries to read them.

Failure rules (spec 5.3): a value the machine can never provide is not in `series`. A value in `series`
that could not be read this round goes into `f` and is never sent as 0. Each query group has its own
try/catch, so one failing query only moves its own names to `f` and the loop keeps running.
Rates (net) need a previous reading: the first `s` line comes one interval after `hello`.

Target names (drive letter, adapter name) pass through the same rule as the contract's `sanitizeTarget`
(`/` and control characters become `_`, trimmed, empty becomes `_`). Adapter and process names can be Korean;
output is raw UTF-8 bytes written to the standard output stream (never through the console code page).

`p` line: `cpu` = top 5 by CPU (percent of the whole machine, 0-100), `ram` = top 5 by private working set
(bytes), process NAME only (the `#2` instance suffix of the counters is removed; no command line, no path).
`gpu` = top 5 with GPU use above 0 from the Windows `GPU Engine` counters (per process: the highest of the
summed engine-type utilisations), an empty array when nothing uses the GPU, `null` only if that counter
category cannot be read. A process with no GPU engine instance has no GPU context and is reported as 0.

## Lifetime (what happens when the SSH session ends)

Measured on Windows 11 OpenSSH (see the report of task T4 for the commands):
the sshd session ends but `powershell.exe` is left running, writes to standard output never fail (the .NET
console stream ignores a broken pipe) and standard input never reports end-of-file. So the script cannot
rely on a failed write. What it does instead:

1. At start it finds its ancestor `sshd` process (process tree from the `Process` counters), keeps a handle
   to it and checks `HasExited` before every round (every 2 s). When the session's sshd is gone, the script
   exits. Measured on `win3`: the collector was gone within 3 s after the local `ssh` was killed (SIGKILL and
   SIGTERM); with this check removed the process was still running 20 s later (that one test process was stopped by hand, by its pid).
2. When the bootstrap saw the end marker (`$FleetDashStdinOpen`), the script also watches standard input
   and exits on end-of-file. This is a second signal for transports where it works. It is only enabled when
   the hub keeps standard input open, so a hub that closes it right after the script does not stop the collector.

Before the script has arrived neither check runs, because both are part of the script. A connection lost at
that moment used to leave the bootstrap waiting on standard input for days (0.2 s of CPU, about 70 MB each;
nine were found on win1 and win2 on 2026-12-24, reproduced on `win3` by killing `ssh` before the script was
sent). The bootstrap therefore gives up after `scriptWaitMs`. Measured on `win3`: gone after the limit both with the
client killed and with the client still connected; `ssh` cut at nine moments between 0.3 s and 2.7 s after
sending the script left nothing behind.

Not covered: a network that drops without any TCP close. Then sshd itself keeps the session (and so the
collector) until its own timeout; the hub reconnects with a new session in the meantime.

## Test-only switches in `collect.ps1`

`$TestFailGroups` (names of query groups to force to fail: `cpu ram disk-usage disk-rate net gpu uptime
battery ssd procs`) and `$TestIncludeDownAdapters`. Both are inert in the shipped file (a test checks it);
`record.js --fail net,gpu` and `--down-adapters yes` flip them in the copy that is sent.

## Recording a session

```
node collectors/windows/record.js --host win3 --seconds 72 --out test/fixtures/windows/win3-normal
```

Writes the exact bytes the device printed (`.ndjson`), receive times per line (`.times.json`) and `.meta.json`.
Read-only on the device. After it ends the local `ssh` is killed, which doubles as a lifetime check.

## Known limits

- `series` is fixed at connect: an adapter that comes up later, or a GPU that appears later, is not announced
  until the next session. Adapters that go away are reported in `f`.
- Cold start: the first run after PowerShell was idle for a few minutes took 7.1-7.8 s until the `hello` line on
  `win3` (about 5 s of it is Windows loading the performance counters for the first time); warm it takes
  2.2-2.8 s. That is under the 10 s silence limit but not by much: the hub should allow more for the first line.
- Collector cost on `win3`: about 3.0% of one core (0.13% of the machine) in steady state, plus about 1.6 s of CPU at
  start, and 150-180 MB of memory.
- `battery/*` and a non-zero per-process GPU list could not be verified on `win3` (no battery, GPU idle).
