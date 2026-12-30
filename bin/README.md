# bin/ - the `fleet-dash` command

The command-line tool of spec 10.2. Plain Node (>= 22.13), no dependencies, no shell strings.
`package.json` declares `bin/fleet-dash` as the `fleet-dash` command.

```
bin/fleet-dash       executable wrapper (shebang, mode 755): calls run() and sets the exit status
bin/cli.js           run(argv, deps) -> Promise<exit status>, parseArgs(), resolvePort(), EXIT
bin/text.js          clean() (strip terminal escapes), displayWidth(), table(), formatLocalTime(), formatAgo()
bin/testkit.js       helpers for the tests only
bin/*.test.js        unit tests (fake fetch), integration tests (real in-process dev hub, real executable)
```

## Commands

| Command | What it does |
|---|---|
| `fleet-dash status` | hub running?, the address reached, one line per device (name, id, status, notes), number of open warnings |
| `fleet-dash device list` | listed devices in order: id, name, kind, status |
| `fleet-dash device add <id>` | `POST /api/devices`; on `unknown_host_name` also lists the names that can be added (`GET /api/host-names`) |
| `fleet-dash device remove <id>` | `DELETE /api/devices/<id>` (the id is URL-encoded) |
| `fleet-dash settings get` | every name of the contract's `settingNames()` with value and unit |
| `fleet-dash settings set <name> <value> [--yes]` | `PUT /api/settings`. A retention shrink is shown and refused (exit 1) unless `--yes` |
| `fleet-dash start \| stop \| restart` | runs `scripts/service <command> [args...]` |
| `fleet-dash uninstall [--purge-data]` | runs `scripts/uninstall [args...]` |
| `fleet-dash help`, `--help`, no arguments | Korean usage text, exit 0 |

Option `--port N` (anywhere on the line for hub commands; before the command word for the script
commands). Port order: `--port`, then environment variable `FLEET_DASH_PORT`, then 4780. Hub commands only ever
talk to `http://127.0.0.1:<port>`.

## Exit statuses (stable - install scripts rely on them)

| Status | Meaning |
|---|---|
| 0 | success (also help) |
| 1 | the hub answered with an error (Korean message + `오류 코드: <code>` on standard error), or something that is not a hub answered, or a retention shrink was refused for lack of `--yes` |
| 2 | wrong usage (unknown command/option/setting name, value not a number, bad port); nothing was sent |
| 3 | the hub is not running (connection refused) or did not answer within 10 s |
| 4 | `scripts/service` / `scripts/uninstall` is missing, not a file, not executable, or could not be started |

`start|stop|restart|uninstall` exit with the **script's own status** (a script killed by a signal gives 128 +
signal number), so such a status can collide with 1 to 4; the script's own text on standard error tells them apart.

## Contract with `scripts/service` and `scripts/uninstall` (written by T15)

- `scripts/service` is called with the command word first: `scripts/service start|stop|restart [extra args as typed]`.
- `scripts/uninstall` is called with the arguments after `uninstall` only: `scripts/uninstall [--purge-data]`.
- Both are started by absolute path (`<repository root>/scripts/...`, the root is found from the real path of
  `bin/fleet-dash`, so symbolic links work) with an argument array, no shell, standard input/output/error inherited.
- `--port N` given before the command word is handed over as the environment variable `FLEET_DASH_PORT`.
- If the file is missing or not executable the tool prints `아직 설치되지 않았습니다.` and where it looked, exit 4.

## Output rules

- Plain Korean for a person; no colour.
- Everything that came from the hub (names, reasons, messages) and everything typed is passed through `clean()`:
  terminal escape sequences (CSI, OSC, DCS, two-character escapes, the 8-bit forms), other control characters
  and bidirectional overrides are removed before printing.
- Tables are aligned by display width: Korean characters count two columns (`displayWidth`).
- Errors go to standard error, results to standard output. Times that a person reads use this computer's time zone.

## Using the function in tests

```js
import { run } from './bin/cli.js';
const status = await run(['device', 'list', '--port', '4780'], {
  fetch, stdout, stderr, env, spawn, repoRoot, // timeoutMs optional (default 10000)
});
```

`run` never calls `process.exit` and never reads global state other than what is in `deps`.

## Known limits

- `GET /api/state` does not report which addresses the hub listens on, so `status` shows the address it reached
  the hub on and says so.
- The display width table is an approximation of the Unicode East Asian Width classes (Korean, Chinese, Japanese,
  fullwidth forms, common emoji); unusual emoji sequences may be off by a column.
