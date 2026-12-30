// Keeps `<data folder>/launchd.log` bounded at every start of the hub.
//
// Under launchd the hub's standard output and error ARE that file (the service property list names
// it as StandardOutPath/StandardErrorPath). The service script (scripts/lib/service.js) renames it
// when the service is registered, but a hub that exits at start-up (an unreadable settings file)
// is restarted by launchd every few seconds and never goes through that code, so the file would
// grow without limit.
//
// A rename is not an option here: launchd's descriptor follows the inode, so the renamed file would
// keep receiving the output and the new name would stay empty. What does work is truncating the
// file in place: launchd opens it with O_APPEND (measured on macOS), so the next write lands at the
// new end of file and leaves no hole. The old content is copied to `<file>.1` first (one previous
// generation, like the other logs), and the last lines stay in the live file.

import { closeSync, fstatSync, openSync, readSync, renameSync, ftruncateSync, writeFileSync, writeSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

/** The file launchd writes the hub's output to (must equal LOG_NAME of scripts/lib/service.js; a test checks). */
export const LAUNCHD_LOG_NAME = 'launchd.log';
/** Above this size the file is rotated (must equal LOG_ROTATE_BYTES of scripts/lib/service.js; a test checks). */
export const LAUNCHD_LOG_MAX_BYTES = 1024 * 1024;
/** How much of the end stays in the live file so that the last messages are still where people look first. */
export const LAUNCHD_LOG_KEEP_BYTES = 16 * 1024;

/**
 * @param {number} fd @param {number} size @param {number} want
 * @returns {Buffer} the last `want` bytes, starting at a line start when there is one
 */
function tailOf(fd, size, want) {
  const length = Math.min(size, want);
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, size - length + done);
    if (n <= 0) break;
    done += n;
  }
  const got = buf.subarray(0, done);
  if (length === size) return got; // the whole file: nothing was cut off
  const nl = got.indexOf(0x0a);
  return nl === -1 || nl === got.length - 1 ? got : got.subarray(nl + 1);
}

/**
 * Rotate `<dataDir>/launchd.log` when it is over the limit. Never throws: a failure here must not stop the hub.
 * @param {string} dataDir
 * @param {{maxBytes?: number, keepBytes?: number}} [options]
 * @returns {{rotated: boolean, error?: string}}
 */
export function boundLaunchdLog(dataDir, options = {}) {
  const maxBytes = options.maxBytes ?? LAUNCHD_LOG_MAX_BYTES;
  const keepBytes = options.keepBytes ?? LAUNCHD_LOG_KEEP_BYTES;
  const file = join(dataDir, LAUNCHD_LOG_NAME);
  let fd = -1;
  try {
    let st;
    try {
      st = lstatSync(file);
    } catch {
      return { rotated: false }; // no file: not started by launchd, or nothing written yet
    }
    if (!st.isFile() || st.size <= maxBytes) return { rotated: false };
    fd = openSync(file, 'r+');
    const size = fstatSync(fd).size;
    if (size <= maxBytes) return { rotated: false };
    // 1. the previous generation: the last `maxBytes` of the old content (replaces an older copy)
    const previous = tailOf(fd, size, maxBytes);
    const tmp = `${file}.1.tmp`;
    writeFileSync(tmp, previous);
    renameSync(tmp, `${file}.1`);
    // 2. the live file keeps only its last lines; the writer that holds it open appends after them
    const keep = Buffer.from(tailOf(fd, size, keepBytes));
    ftruncateSync(fd, 0);
    if (keep.length > 0) writeSync(fd, keep, 0, keep.length, 0);
    return { rotated: true };
  } catch (error) {
    return { rotated: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}
