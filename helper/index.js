// macOS helper program (spec 4.3): where its source and build output live, and a build function.
// The hub builds the helper once on the Mac it runs on and copies helper/out/fleet-helper to each
// Mac's ~/.fleet-dash/ (that copy step belongs to the connection module, not to this folder).

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Absolute path of the single C source file. @type {string} */
export const sourcePath = join(here, 'fleet-helper.c');

/** Absolute path of the build script. @type {string} */
export const buildScriptPath = join(here, 'build.sh');

/** Absolute path where `build()` puts the binary (git-ignored; not present until built). @type {string} */
export const binaryPath = join(here, 'out', 'fleet-helper');

/** Absolute path of the one-line version file. @type {string} */
export const versionPath = join(here, 'VERSION');

/**
 * The helper's version string: the first line of `helper/VERSION`, trimmed.
 * `fleet-helper --version` prints exactly this (it is embedded at build time).
 * @type {string}
 */
export const version = readFileSync(versionPath, 'utf8').split('\n')[0].trim();

/**
 * Build reasons (machine-readable, like the other `reason` tokens in the project).
 *  - `no_compiler`   no usable clang / macOS SDK on this machine (exit 3)
 *  - `compile_failed` the compiler rejected the source (exit 4)
 *  - `bad_source`    VERSION/source missing or malformed (exit 5)
 *  - `smoke_failed`  the built file does not run or reports a different version (exit 6)
 *  - `not_macos_arm64` this machine cannot build/run the helper (not an Apple Silicon Mac)
 *  - `script_error`  anything else (timeout, spawn failure, unexpected exit code)
 * @typedef {'no_compiler'|'compile_failed'|'bad_source'|'smoke_failed'|'not_macos_arm64'|'script_error'} BuildReason
 */

/**
 * @typedef {{ok: true, binaryPath: string, version: string}} BuildSuccess
 * @typedef {{ok: false, reason: BuildReason, message: string, detail: string}} BuildFailure
 *   `message` is plain Korean for a person; `detail` is the raw script/compiler output for the log.
 */

const REASON_BY_EXIT = /** @type {Record<number, BuildReason>} */ ({
  3: 'no_compiler',
  4: 'compile_failed',
  5: 'bad_source',
  6: 'smoke_failed',
});

/**
 * Compile `fleet-helper.c` into `binaryPath` by running `build.sh` (system compiler only, no network).
 * Never throws and never rejects: every problem comes back as `{ok:false, reason, message, detail}`.
 * An existing binary is only replaced after the new one compiled and ran (`--version`).
 * @param {{env?: NodeJS.ProcessEnv, timeoutMs?: number}} [options]  `env` replaces the child's
 *   environment (tests use it to hide the compiler); `timeoutMs` defaults to 120000.
 * @returns {Promise<BuildSuccess|BuildFailure>}
 */
export function build(options = {}) {
  return new Promise((resolve) => {
    /** @param {BuildReason} reason @param {string} message @param {string} detail @returns {BuildFailure} */
    const failure = (reason, message, detail) => ({ ok: false, reason, message, detail });
    if (process.platform !== 'darwin' || process.arch !== 'arm64') {
      resolve(failure('not_macos_arm64', '이 컴퓨터는 애플 실리콘 맥이 아니어서 보조 프로그램을 만들 수 없습니다.', `${process.platform}/${process.arch}`));
      return;
    }
    try {
      execFile(
        '/bin/bash',
        [buildScriptPath],
        { env: options.env ?? process.env, timeout: options.timeoutMs ?? 120_000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const detail = `${stdout}${stderr}`.trim();
          if (!error) {
            resolve({ ok: true, binaryPath, version });
            return;
          }
          const code = typeof error.code === 'number' ? error.code : null;
          const reason = (code !== null && REASON_BY_EXIT[code]) || 'script_error';
          const message = stderr.trim().split('\n')[0] || '보조 프로그램을 만드는 중 알 수 없는 오류가 났습니다.';
          resolve(failure(reason, message, detail));
        },
      );
    } catch (error) {
      resolve(failure('script_error', '보조 프로그램 빌드를 시작할 수 없습니다.', String(error)));
    }
  });
}
