# scripts/

## `check-live.js` (`npm run check:live`)

Real-device check. It starts the hub in this process (temporary data folder, loopback only, free port,
`selfDeviceId` m03, real `ssh` and real host names), watches it for about 90 s through its own SSE stream and
`/api/state`, stops it, and prints a Korean verdict table. Exit code 0 only if every reachable device met
the expectations of spec 5.2 and win2 was reported `unreachable` in time (it is usually switched off).

```
npm run check:live -- [--seconds 90] [--out <file.json>] [--self m03]
```

- The JSON (everything the table is made of) goes to `--out` (default: a file in the system temp folder).
- Needs the real devices (ssh names m01, m02, m03, win1, win2, win3). Do not run it for fun: it connects to all of them.
- It never writes on a device except `~/.fleet-dash/` on Macs (the hub's own helper install). The Windows PCs get a
  before/after read-only listing; the Macs get a listing of `~/.fleet-dash/` and a look for leftover processes.
- Collector CPU cost per Mac is read from the kernel (`proc_pid_rusage`, so the CPU time of finished short-lived
  children is included) twice during the watch; the target of spec 5.2 is reported as a note, not a failure.

### Layout

| File | What |
|---|---|
| `check-live.js` | command line, JSON file, exit code |
| `check-live/run.js` | `runCheck(options)`: order of events (before snapshots, hub, watch, cost samples, stop, after snapshots, judge) |
| `check-live/expectations.js` | spec 5.2 as data: owner devices, per-kind value rules, limits. Only place the expectations live |
| `check-live/observer.js` | reads `/api/stream` (SSE) and `/api/state` of the running hub |
| `check-live/verdict.js` | one verdict per device from the observations |
| `check-live/render.js` | the table (display-width aware for Hangul) and the report text |
| `check-live/probes.js` | read-only probes: `win-snapshot.ps1` (Windows), folder listing and process checks (Mac), `mac-probe.py` (CPU time) |

Tests (`*.test.js` next to the code) run in `npm test`: fake devices and stub probes only, no real device.

## Install, service and uninstall (`deploy`, `service`, `uninstall`, `fleet-dash`)

The hub runs on the Mac Studio (your hub Mac) as a per-user LaunchAgent (label `com.rayul.fleet-dash`, plist in
`~/Library/LaunchAgents/`). Auto-login is off there: after a reboot the service starts only once the user logs in.
Never a system daemon, never sudo. The user-facing description (Korean) is the root `README.md`.

The four entry files are POSIX `/bin/sh` (macOS sh is bash 3.2: no arrays, no `declare -A`). In a non-interactive ssh
command and under launchd the PATH is only `/usr/bin:/bin:/usr/sbin:/sbin`, so they find node themselves
(`lib/find-node.sh`: env `FLEET_DASH_NODE`, then `command -v node`, `$HOME/.nodejs/bin/node`, common places; needs
node >= 22.13, else exit 127 with a Korean message) and hand over to a Node module in `lib/`.

| Entry | Runs on | What |
|---|---|---|
| `deploy` | development machine | `scripts/deploy [--host m02] [--dir '~/services/fleet-dash'] [--port 4780] [--dry-run] [--rollback]` |
| `service` | Mac Studio | `scripts/service <install\|start\|stop\|restart\|status\|remove>`; `fleet-dash start\|stop\|restart` call it |
| `uninstall` | Mac Studio | `scripts/uninstall [--purge-data] [--yes]`; `fleet-dash uninstall` calls it |
| `fleet-dash` | anywhere | launcher for `bin/fleet-dash` that finds node itself: `ssh m02 '~/services/fleet-dash/scripts/fleet-dash status'` |

### deploy

1. refuses unless `git status --porcelain` is empty (only committed content travels);
2. preflight over ssh (reachable, remote node >= 22.13, target folder is empty or already fleet-dash, port free unless our own service holds it);
3. `git archive HEAD` (minus `data`, `data-dev`, `node_modules`, `.git`, `.dryforge`) as one tar stream through one `ssh` into the temporary sibling `<dir>.incoming`, plus a `DEPLOYED` file (commit, date);
4. stops the installed service, moves every top-level entry of `<dir>` except `data` and `data-dev` to `<dir>.previous` (one generation), moves the new entries in (files removed from the repository disappear);
5. `service install` (registers and starts), then waits for `/api/state` = 200 (`service status --wait 90`) and prints the listening addresses.

`--rollback` swaps `<dir>.previous` back in (steps 4-5); running it twice goes forward again. `--dry-run` prints the steps and remote scripts and runs nothing remote.
Plain `ssh <host> <command>`: no key file is read or named, no `ssh -n`. Test hook: env `FLEET_DASH_SSH` replaces the ssh program.
Real deployment: `scripts/deploy` (from a clean committed tree). Rollback: `scripts/deploy --rollback`.

### service

`install` writes the plist from the real node and install paths (`ProgramArguments` = node, `hub/main.js`, `--port N`; `WorkingDirectory`, `RunAtLoad`, `KeepAlive`, `ThrottleInterval` 10, `ProcessType` Background, `Nice` 5, stdout and stderr to `<data>/launchd.log`) and registers it with `launchctl bootstrap gui/<uid>`. All verbs are idempotent; `stop` is `bootout` (stays stopped until `start` or the next login). `launchd.log` is renamed to `launchd.log.1` on `start`/`restart` when over 1 MiB (the hub caps its own `hub.log`).
`status` exit codes: 0 running and answering, 1 not registered, 3 registered but not running, 4 running but not answering, 5 registered on another port than `FLEET_DASH_PORT`.

| Env | Meaning |
|---|---|
| `FLEET_DASH_LABEL` | service name (default `com.rayul.fleet-dash`); a throw-away label makes a separate dev instance |
| `FLEET_DASH_PORT` | port (default 4780; `fleet-dash --port N start` sets it); a new value re-registers the plist |
| `FLEET_DASH_HUB_ARGS` | extra hub options at install time: `--dev`, `--data-dir DIR`, `--self ID` (quotes allowed) |
| `FLEET_DASH_NODE` | node to use (otherwise looked up) |

### uninstall

Removes the service first (nothing may reconnect and reinstall helpers meanwhile), then deletes `~/.fleet-dash/` on every Mac of the device list (removed devices and the hub's own device included) through `removeHelperEverywhere()` on a connection manager that is never started, and names the Macs it could not reach (exit 1 then). With `--dev` in `FLEET_DASH_HUB_ARGS` the fake devices of `hub/server/devmode.js` are used, never real ssh. The data folder is deleted only with `--purge-data` (asks first on a terminal; without a terminal `--yes` is required), the deleted entries are listed, and it is kept when a Mac could not be cleaned (its device list is the record for a retry) or does not look like a fleet-dash data folder. The program folder is never deleted: the command is printed.

### Layout (`lib/`)

| File | What |
|---|---|
| `find-node.sh` | node lookup (sourced by the entry files and embedded in the remote preflight) |
| `plist.js` | LaunchAgent plist text (XML-escaped), read-back parser, label/port checks |
| `hub-args.js` | `FLEET_DASH_HUB_ARGS` parsing and the data folder it implies (tests compare with `hub/main.js`) |
| `service.js` / `service-cli.js` | the service verbs (launchctl, fetch and sleep injected) / command line |
| `uninstall.js` / `uninstall-cli.js` | uninstall logic / command line |
| `deploy.js` / `deploy-cli.js` | deploy plan, remote scripts, runner / command line |
| `testkit.js` | fake launchctl, temp repos, shared by the tests |

Tests (`lib/*.test.js`) run in `npm test` with a fake launchctl, a fake ssh (runs the remote command locally under a temp HOME), fake devices and temp git repositories: nothing real is touched.
