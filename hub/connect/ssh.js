// Everything about talking to a device through the system `ssh`: the argument array, the
// environment, how a failure is classified, how the kind probe answer is read, and the few
// fixed commands the hub runs on a Mac for the helper (spec 3.2, 3.4, 4.1, 4.3).
//
// Rules this file enforces:
//  - the device id is ONE element of the argument array and is never part of any string;
//  - the commands that run on the device are built from constants (and a version string that is
//    checked against a strict pattern); nothing a device or a person typed is spliced in;
//  - the only folder ever touched on a device is ~/.fleet-dash/ (spec 4.3).

import { HELPER_DIR } from '../contract.js';

/** The system ssh client. */
export const SSH_BINARY = '/usr/bin/ssh';

/**
 * One short command that works under a POSIX shell, Windows `cmd.exe` and Windows PowerShell 5.1
 * (either can be the SSH default shell of a Windows PC). On a Mac or Linux there is no `cmd`, so only
 * `uname` prints (`Darwin`, `Linux`). `cmd.exe` hands the whole line to `ver`, which ignores the rest;
 * PowerShell runs `ver` and then fails on `uname` (exit 1, the answer is already printed). Both print
 * a line with `Windows`. No `||`: PowerShell 5.1 refuses to parse it and prints nothing.
 */
export const PROBE_COMMAND = 'cmd /c ver; uname -s';

/**
 * @typedef {object} SshTuning
 * @property {number} [connectTimeoutSec]  how long one connection attempt may take (default 10)
 * @property {number} [aliveIntervalSec]   keep-alive probe interval (default 5)
 * @property {number} [aliveCountMax]      unanswered probes before ssh gives up (default 3; 5 x 3 = 15 s)
 */

/**
 * The argument array for one ssh call to a device: options first, then `--`, then the device
 * id as its own element, then the remote command as separate elements. `StrictHostKeyChecking`
 * is forced to `yes` on the command line, which wins over whatever the user's own ssh
 * configuration says, so an unknown host key is never accepted automatically.
 *
 * @param {string} deviceId  becomes exactly one element
 * @param {readonly string[]} remoteArgs  the remote command, one element per argument (may be empty)
 * @param {SshTuning} [tuning]
 * @returns {string[]}
 */
export function buildSshArgs(deviceId, remoteArgs, tuning = {}) {
  const connect = tuning.connectTimeoutSec ?? 10;
  const interval = tuning.aliveIntervalSec ?? 5;
  const count = tuning.aliveCountMax ?? 3;
  return [
    '-T', '-a', '-x',
    '-o', 'BatchMode=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `ConnectTimeout=${Math.max(1, Math.round(connect))}`,
    '-o', 'ConnectionAttempts=1',
    '-o', `ServerAliveInterval=${Math.max(1, Math.round(interval))}`,
    '-o', `ServerAliveCountMax=${Math.max(1, Math.round(count))}`,
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'SendEnv=-*',
    '--',
    deviceId,
    ...remoteArgs,
  ];
}

/**
 * Environment of the ssh process: the C locale, so its error messages are the predictable
 * English ones that `classifySshFailure` reads.
 * @param {NodeJS.ProcessEnv} [base]
 * @returns {NodeJS.ProcessEnv}
 */
export function sshEnvironment(base = process.env) {
  return { ...base, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' };
}

/**
 * @typedef {{status: 'unreachable'|'auth_failed', reason: 'key_rejected'|'host_key_unknown'|'host_key_changed'|null}} SshFailure
 */

/**
 * Turn the error text of a failed ssh call (C locale) into a device state (spec 3.2).
 *   permission denied                      -> auth_failed + key_rejected
 *   host key verification, key unknown     -> auth_failed + host_key_unknown
 *   host key verification, key changed     -> auth_failed + host_key_changed
 *   everything else (timeouts, refusals, no route, name resolution, dropped link, unknown text)
 *                                          -> unreachable
 * @param {string} stderrText
 * @returns {SshFailure}
 */
export function classifySshFailure(stderrText) {
  const t = String(stderrText ?? '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed|Offending .* key in/i.test(t)) {
    return { status: 'auth_failed', reason: 'host_key_changed' };
  }
  if (/Host key verification failed|No .* host key is known|host key is not known/i.test(t)) {
    return { status: 'auth_failed', reason: 'host_key_unknown' };
  }
  if (/Permission denied|Too many authentication failures|Authentication (failed|refused)/i.test(t)) {
    return { status: 'auth_failed', reason: 'key_rejected' };
  }
  return { status: 'unreachable', reason: null };
}

/**
 * Read the output of PROBE_COMMAND.
 * @param {string} stdout
 * @returns {'mac'|'windows'|'unsupported'}
 */
export function parseProbeOutput(stdout) {
  const t = String(stdout ?? '');
  if (/^\s*Darwin\b/m.test(t)) return 'mac';
  if (/windows/i.test(t)) return 'windows';
  return 'unsupported';
}

// ---------------------------------------------------------------- helper commands on a Mac

const VERSION_RE = /^[0-9A-Za-z._+-]{1,64}$/;

/** @param {string} version @returns {boolean} */
export function isSafeVersion(version) {
  return typeof version === 'string' && VERSION_RE.test(version);
}

/** Exit codes of the install script (besides 0 = installed). */
export const INSTALL_EXIT = Object.freeze({ copyFailed: 41, refused: 42 });

// The folder on the device, relative to $HOME. A constant of the contract, never built from input.
const DIR = `$HOME/${HELPER_DIR}`;

/** @param {string} script a script without single quotes */
function sh(script) {
  if (script.includes("'")) throw new Error('helper script must not contain a single quote');
  return `/bin/sh -c '${script}'`;
}

/**
 * One argument: prints the installed helper version (nothing when no helper is there).
 * The remote login shell may be anything; the script itself always runs in /bin/sh.
 */
export function versionCommand() {
  return sh(`[ -x "${DIR}/fleet-helper" ] && cat "${DIR}/VERSION"`);
}

/**
 * One argument: reads the helper binary from standard input into a temporary name inside the
 * folder, makes it executable, runs it once (`--version` must print `version`), renames it
 * into place and writes VERSION last. Every failure path removes the temporary file and exits
 * with INSTALL_EXIT.copyFailed or INSTALL_EXIT.refused; success exits 0. Nothing outside
 * ~/.fleet-dash/ is touched, no sudo, no scp.
 * @param {string} version the version the hub's helper reports
 */
export function installCommand(version) {
  if (!isSafeVersion(version)) throw new Error(`unsafe helper version string: ${JSON.stringify(String(version)).slice(0, 40)}`);
  const t = `${DIR}/.fleet-helper.tmp`;
  return sh([
    'umask 077',
    `mkdir -p "${DIR}" || exit ${INSTALL_EXIT.copyFailed}`,
    `cat > "${t}" || { rm -f "${t}"; exit ${INSTALL_EXIT.copyFailed}; }`,
    `chmod 700 "${t}" || { rm -f "${t}"; exit ${INSTALL_EXIT.copyFailed}; }`,
    `v=$("${t}" --version 2>/dev/null) || { rm -f "${t}"; exit ${INSTALL_EXIT.refused}; }`,
    `[ "$v" = "${version}" ] || { rm -f "${t}"; exit ${INSTALL_EXIT.refused}; }`,
    `mv -f "${t}" "${DIR}/fleet-helper" || { rm -f "${t}"; exit ${INSTALL_EXIT.copyFailed}; }`,
    `printf "%s\\n" "${version}" > "${DIR}/VERSION" || exit ${INSTALL_EXIT.copyFailed}`,
  ].join('; '));
}

/** One argument: deletes the whole ~/.fleet-dash/ folder (spec 3.4, 10.3). */
export function removeCommand() {
  return sh(`rm -rf "${DIR}"`);
}
