// Command line of `scripts/deploy` (started by the sh entry file with node on a known path).

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT, runDeploy } from './deploy.js';

/**
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
export async function main(argv) {
  try {
    return await runDeploy({
      argv,
      env: process.env,
      repoRoot: join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
      out: (t) => process.stdout.write(t),
      err: (t) => process.stderr.write(t),
    });
  } catch (e) {
    process.stderr.write(`예상하지 못한 문제: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.FAIL;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
