// The macOS helper's life on a device (spec 3.4, 4.3): is it there and current, copy it over the
// session, delete it. Remote devices are reached with the commands from ssh.js through a `run`
// function the manager provides (which owns the ssh guards); the hub's own device is handled with
// plain file operations on its home directory.
//
// Everything is confined to ~/.fleet-dash/ (HELPER_DIR from the contract). Nothing here uses sudo,
// scp or anything outside that folder.

import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HELPER_DIR } from '../contract.js';
import { INSTALL_EXIT, classifySshFailure, installCommand, isSafeVersion, removeCommand, versionCommand } from './ssh.js';

/** Short Korean reasons shown with `helper.state === 'failed'` (spec 3.1). */
export const HELPER_REASONS = Object.freeze({
  no_compiler: '이 맥에 컴파일러가 없어 보조 프로그램을 만들 수 없습니다.',
  compile_failed: '보조 프로그램을 컴파일하지 못했습니다.',
  not_macos_arm64: '본체가 애플 실리콘 맥이 아니어서 보조 프로그램을 만들 수 없습니다.',
  build_failed: '보조 프로그램을 만들지 못했습니다.',
  unreadable: '만들어 둔 보조 프로그램 파일을 읽지 못했습니다.',
  copy_failed: '보조 프로그램을 기기에 복사하지 못했습니다.',
  refused: '기기가 보조 프로그램 실행을 거부했습니다.',
  connection: '보조 프로그램을 복사하는 중 접속이 끊겼습니다.',
  not_in_ssh_config: '이 이름은 본체의 SSH 설정에 없어 접속하지 않았습니다.',
});

/** @param {string} buildReason a BuildReason from helper/index.js */
export function reasonForBuild(buildReason) {
  if (buildReason === 'no_compiler' || buildReason === 'compile_failed' || buildReason === 'not_macos_arm64') return HELPER_REASONS[buildReason];
  return HELPER_REASONS.build_failed;
}

/**
 * Build the helper once per hub run and remember the answer. A failed build is remembered too (a
 * missing compiler does not fix itself), until `force` asks for a fresh attempt.
 * @param {{build: () => Promise<any>, version: string}} helper
 */
export function makeBuildCache(helper) {
  /** @type {Promise<any>|null} */
  let cached = null;
  return {
    /** @param {boolean} [force] @returns {Promise<{ok: true, binaryPath: string, version: string}|{ok: false, reason: string}>} */
    ensure(force = false) {
      if (force || cached === null) {
        cached = Promise.resolve()
          .then(() => helper.build())
          .then((r) => (r && r.ok === true && typeof r.binaryPath === 'string' ? r : { ok: false, reason: String(r?.reason ?? 'script_error') }))
          .catch((error) => ({ ok: false, reason: 'script_error', error }));
      }
      return cached;
    },
  };
}

// ---------------------------------------------------------------- remote (through ssh)

/**
 * @typedef {(remoteArgs: string[], opts: {stdin?: string|Buffer, timeoutMs?: number, signal?: AbortSignal}) => Promise<any>} RunRemote
 *   what the manager provides: runs `ssh ... <id> <remoteArgs>`, or answers `{blocked: reason}` without
 *   starting anything, or a ProcResult
 */

/**
 * Read the helper version installed on the device.
 * @param {RunRemote} run @param {number} timeoutMs @param {AbortSignal} signal
 * @returns {Promise<{kind: 'ok', version: string|null}|{kind: 'blocked', reason: string}|{kind: 'failed', status: 'unreachable'|'auth_failed', reason: string|null, detail: string}|{kind: 'aborted'}>}
 */
export async function remoteVersion(run, timeoutMs, signal) {
  const r = await run([versionCommand()], { timeoutMs, signal });
  if (r.blocked) return { kind: 'blocked', reason: r.blocked };
  if (r.killReason === 'abort') return { kind: 'aborted' };
  if (r.error || r.killReason === 'timeout' || r.code === 255) {
    const c = classifySshFailure(r.stderr);
    return { kind: 'failed', status: c.status, reason: c.reason, detail: r.error ? `spawn: ${r.error.message}` : r.killReason === 'timeout' ? 'timeout' : r.stderr.trim().slice(-200) };
  }
  if (r.code !== 0) return { kind: 'ok', version: null };
  const v = r.stdout.split('\n')[0].trim();
  return { kind: 'ok', version: v === '' ? null : v };
}

/**
 * Copy the built helper to the device by streaming it over the session's standard input.
 * @param {RunRemote} run
 * @param {{binaryPath: string, version: string}} built
 * @param {number} timeoutMs @param {AbortSignal} signal
 * @returns {Promise<{ok: true}|{ok: false, reason: keyof typeof HELPER_REASONS, aborted?: boolean}>}
 */
export async function remoteInstall(run, built, timeoutMs, signal) {
  if (!isSafeVersion(built.version)) return { ok: false, reason: 'build_failed' };
  let bytes;
  try {
    bytes = await readFile(built.binaryPath);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const r = await run([installCommand(built.version)], { stdin: bytes, timeoutMs, signal });
  if (r.blocked) return { ok: false, reason: 'not_in_ssh_config' };
  if (r.killReason === 'abort') return { ok: false, reason: 'connection', aborted: true };
  if (r.code === 0 && !r.error && !r.killReason) return { ok: true };
  if (r.code === INSTALL_EXIT.refused) return { ok: false, reason: 'refused' };
  if (r.code === INSTALL_EXIT.copyFailed) return { ok: false, reason: 'copy_failed' };
  if (r.error || r.killReason || r.code === 255) return { ok: false, reason: 'connection' };
  return { ok: false, reason: 'copy_failed' };
}

/**
 * Delete ~/.fleet-dash/ on a device.
 * @param {RunRemote} run @param {number} timeoutMs @param {AbortSignal} signal
 * @returns {Promise<{ok: true}|{ok: false, reason: string}>}
 */
export async function remoteRemove(run, timeoutMs, signal) {
  const r = await run([removeCommand()], { timeoutMs, signal });
  if (r.blocked) return { ok: false, reason: r.blocked };
  if (r.error) return { ok: false, reason: 'spawn_error' };
  if (r.killReason === 'timeout') return { ok: false, reason: 'timeout' };
  if (r.killReason === 'abort') return { ok: false, reason: 'aborted' };
  if (r.code === 0) return { ok: true };
  if (r.code === 255) {
    const c = classifySshFailure(r.stderr);
    return { ok: false, reason: c.reason ?? c.status };
  }
  return { ok: false, reason: `exit_${r.code}` };
}

// ---------------------------------------------------------------- the hub's own device (files)

/** @param {string} homeDir */
const dirOf = (homeDir) => join(homeDir, HELPER_DIR);

/**
 * Installed helper version in the hub's own home (null when no executable helper is there).
 * @param {string} homeDir
 * @returns {string|null}
 */
export function localVersion(homeDir) {
  try {
    const bin = statSync(join(dirOf(homeDir), 'fleet-helper'));
    if (!bin.isFile() || (bin.mode & 0o100) === 0) return null;
    const v = readFileSync(join(dirOf(homeDir), 'VERSION'), 'utf8').split('\n')[0].trim();
    return v === '' ? null : v;
  } catch {
    return null;
  }
}

/**
 * Copy the built helper into the hub's own ~/.fleet-dash/ (temporary name, executable, rename, VERSION last).
 * @param {string} homeDir @param {{binaryPath: string, version: string}} built
 * @returns {{ok: true}|{ok: false, reason: keyof typeof HELPER_REASONS}}
 */
export function localInstall(homeDir, built) {
  if (!isSafeVersion(built.version)) return { ok: false, reason: 'build_failed' };
  const dir = dirOf(homeDir);
  const tmp = join(dir, '.fleet-helper.tmp');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyFileSync(built.binaryPath, tmp);
    chmodSync(tmp, 0o700);
    renameSync(tmp, join(dir, 'fleet-helper'));
    writeFileSync(join(dir, 'VERSION'), `${built.version}\n`);
    return { ok: true };
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return { ok: false, reason: 'copy_failed' };
  }
}

/**
 * Delete the hub's own ~/.fleet-dash/.
 * @param {string} homeDir
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
export function localRemove(homeDir) {
  try {
    rmSync(dirOf(homeDir), { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message.slice(0, 80) : 'remove_failed' };
  }
}
