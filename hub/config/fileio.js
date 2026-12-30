// Reading and replacing the settings file safely (spec section 11).
import { basename, dirname, join } from 'node:path';
import { ConfigFileError } from './errors.js';

let seq = 0;

/** Prefix shared by every temporary file this module writes next to `path`. */
export function tmpPrefix(path) {
  return `${basename(path)}.tmp-`;
}

/**
 * Replace the file at `path` with `text` as one step: the data goes into a temporary file in the SAME
 * directory, is flushed to disk, and is then renamed over the target. A crash at any point leaves
 * either the old file or the new file, never a half-written one. On failure the temporary file is
 * removed and the original error is thrown.
 * @param {typeof import('node:fs')} fs
 * @param {string} path
 * @param {string} text
 */
export function atomicWrite(fs, path, text) {
  const dir = dirname(path);
  const tmp = join(dir, `${tmpPrefix(path)}${process.pid}-${++seq}`);
  let fd;
  let created = false;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    const buf = Buffer.from(text, 'utf8');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already failing */ }
    }
    if (created) {
      try { fs.unlinkSync(tmp); } catch { /* nothing more to do */ }
    }
    throw err;
  }
  // Make the rename itself durable. Best effort: not every platform allows syncing a directory.
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* ignore */ }
}

/**
 * Read the settings file.
 * @param {typeof import('node:fs')} fs
 * @param {string} path
 * @returns {string|null} the text, or null when the file does not exist
 * @throws {ConfigFileError} kind `unreadable` (cannot be read) or `corrupt` (not valid UTF-8)
 */
export function readSettingsText(fs, path) {
  let buf;
  try {
    buf = fs.readFileSync(path);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new ConfigFileError(
      'unreadable',
      `설정 파일을 열 수 없어 시작하지 않았습니다: ${path} (${err && err.code ? err.code : String(err)}). 파일은 건드리지 않았습니다.`,
      { cause: err, path },
    );
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (err) {
    throw new ConfigFileError(
      'corrupt',
      `설정 파일이 깨져 있어 시작하지 않았습니다: ${path} (글자 형식이 올바르지 않습니다). 파일은 그대로 두었습니다. 직접 고치거나 다른 곳으로 옮긴 뒤 다시 시작해 주세요.`,
      { cause: err, path },
    );
  }
}

/**
 * Remove temporary files left behind by a crash during an earlier write of `path`.
 * @param {typeof import('node:fs')} fs
 * @param {string} path
 */
export function removeStaleTempFiles(fs, path) {
  try {
    const prefix = tmpPrefix(path);
    for (const name of fs.readdirSync(dirname(path))) {
      if (name.startsWith(prefix)) {
        try { fs.unlinkSync(join(dirname(path), name)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}
