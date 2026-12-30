// The connection names defined in the hub user's SSH client configuration (spec 3.3, 10.1).
//
// Only plain `Host` names count: a pattern containing `*`, `?` or `!` is not a name, and a name
// that could never be a device id (spec 3.1) is left out too. `Include` directives are followed
// (relative paths are relative to the folder of the user configuration, like ssh does). `Match`
// blocks define no names and are ignored. The file is only READ; nothing is written.
//
// This module reads the configuration FILE, it never runs ssh. Nothing here opens a network
// connection.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isValidDeviceId } from '../contract.js';

const MAX_DEPTH = 16;
const MAX_FILES = 200;

/**
 * @typedef {object} HostNamesOptions
 * @property {string} [file]  the configuration file (default: <home>/.ssh/config)
 * @property {string} [home]  the home folder (default: the current user's); `~` in an Include means this
 */

/** Split a configuration line into words, honouring double quotes, stopping at a `#` comment. */
function words(line) {
  const out = [];
  let cur = '';
  let inQuote = false;
  let has = false;
  for (const ch of line) {
    if (inQuote) {
      if (ch === '"') inQuote = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuote = true;
      has = true;
    } else if (ch === '#' && !has && cur === '') {
      break; // a comment runs to the end of the line
    } else if (/\s/.test(ch)) {
      if (cur !== '' || has) out.push(cur);
      cur = '';
      has = false;
    } else if (ch === '=' && out.length === 0 && !has) {
      // `Host=value`: the first `=` separates keyword and argument
      if (cur !== '') out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur !== '' || has) out.push(cur);
  return out;
}

/** Expand a path with `*` / `?` in any segment into the existing files it matches (sorted). */
function expandGlob(pattern) {
  if (!/[*?]/.test(pattern)) return [pattern];
  const abs = resolve(pattern.startsWith('/') ? pattern : `/${pattern}`);
  const segments = abs.split('/').filter(Boolean);
  let paths = ['/'];
  for (const seg of segments) {
    const next = [];
    if (/[*?]/.test(seg)) {
      const re = new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
      for (const p of paths) {
        let entries = [];
        try { entries = readdirSync(p).sort(); } catch { /* not a readable directory */ }
        for (const e of entries) if (re.test(e)) next.push(join(p, e));
      }
    } else {
      for (const p of paths) next.push(join(p, seg));
    }
    paths = next;
  }
  return paths;
}

/**
 * The wildcard-free `Host` names of the user's SSH configuration, in file order, no duplicates.
 * A missing or unreadable file gives an empty list (fail closed: no names, no connections).
 * @param {HostNamesOptions} [options]
 * @returns {string[]}
 */
export function readSshHostNames(options = {}) {
  const home = options.home ?? homedir();
  const mainFile = options.file ?? join(home, '.ssh', 'config');
  const baseDir = dirname(mainFile);
  /** @type {string[]} */
  const names = [];
  const seen = new Set();
  const visited = new Set();
  let files = 0;

  /** @param {string} file @param {number} depth */
  function readFile(file, depth) {
    const key = resolve(file);
    if (depth > MAX_DEPTH || visited.has(key) || files >= MAX_FILES) return;
    visited.add(key);
    let text;
    try {
      if (!statSync(key).isFile()) return;
      text = readFileSync(key, 'utf8');
      files += 1;
    } catch {
      return;
    }
    for (const raw of text.split(/\r?\n/)) {
      const w = words(raw.trim());
      if (w.length < 2) continue;
      const keyword = w[0].toLowerCase();
      if (keyword === 'host') {
        for (const name of w.slice(1)) {
          if (/[*?!]/.test(name) || !isValidDeviceId(name) || seen.has(name)) continue;
          seen.add(name);
          names.push(name);
        }
      } else if (keyword === 'include') {
        for (let target of w.slice(1)) {
          if (target.startsWith('~/')) target = join(home, target.slice(2));
          const full = isAbsolute(target) ? target : join(baseDir, target);
          for (const f of expandGlob(full)) readFile(f, depth + 1);
        }
      }
    }
  }

  readFile(mainFile, 0);
  return names;
}

/**
 * A synchronous `() => string[]` for `openConfig({hostNames})` and for the manager. The file is
 * read again on every call, so a name added to the SSH configuration is seen without a restart.
 * @param {HostNamesOptions} [options]
 * @returns {() => string[]}
 */
export function makeHostNames(options = {}) {
  return () => readSshHostNames(options);
}
