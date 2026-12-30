// macOS collector: how the hub starts it. The script itself is collect.sh in this folder.
//
// The script is never stored on the device. The hub pipes the file into a shell on the
// device's standard input; the shell runs it and prints device-to-hub lines (spec 4.5) until
// its output pipe closes. It takes no arguments.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of `collect.sh`. */
export const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'collect.sh');

/**
 * Arguments the hub appends after the ssh options and the device name. The shell reads the
 * script from its standard input, so the hub must write the script text (see `readScript`)
 * to the ssh process's standard input. Separate array elements, never one shell string.
 * @type {readonly string[]}
 */
export const remoteCommand = Object.freeze(['/bin/sh', '-s']);

/**
 * Executable and arguments that run the same script on the hub machine itself (no SSH). The
 * shell reads the script from the file, so no standard input is needed (use 'ignore').
 * `/bin/sh -s` with the script on standard input behaves identically.
 * @type {readonly string[]}
 */
export const localCommand = Object.freeze(['/bin/sh', scriptPath]);

/**
 * The script text to write to the standard input of `remoteCommand`.
 * @returns {string}
 * @throws {Error} when collect.sh cannot be read
 */
export function readScript() {
  return readFileSync(scriptPath, 'utf8');
}
