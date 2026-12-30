// Command line of `scripts/uninstall` (started by the sh entry file with node on a known path).

import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT, createService } from './service.js';
import { runUninstall } from './uninstall.js';

/** @type {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} */
function runCommand(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (/** @type {any} */ (error)).code === 'number' ? (/** @type {any} */ (error)).code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * @param {string[]} argv
 * @param {Partial<import('./uninstall.js').UninstallDeps>} [overrides]
 * @returns {Promise<number>}
 */
export async function main(argv, overrides = {}) {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const env = process.env;
  const out = overrides.out ?? ((t) => process.stdout.write(t));
  const err = overrides.err ?? ((t) => process.stderr.write(t));
  try {
    return await runUninstall({
      argv,
      env,
      repoRoot,
      out,
      err,
      interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
      confirm: async (question) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return /^(y|yes|예|네)$/i.test((await rl.question(question)).trim());
        } finally {
          rl.close();
        }
      },
      makeService: () => {
        const svc = createService({
          env,
          repoRoot,
          nodePath: env.FLEET_DASH_NODE_PATH || process.execPath,
          home: env.HOME || homedir(),
          uid: process.getuid?.() ?? 0,
          run: runCommand,
          out,
          err,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          fetch: globalThis.fetch,
        });
        return svc;
      },
      ...overrides,
    });
  } catch (e) {
    err(`예상하지 못한 문제: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.FAIL;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
