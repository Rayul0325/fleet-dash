// The extra command-line arguments of the hub that the service scripts hand over (env FLEET_DASH_HUB_ARGS),
// and the data folder they imply. Kept in sync with hub/main.js (`parseArgs`, `resolveDataDir`) by tests, not
// by importing it: importing hub/main.js loads the history database module and prints a node warning.

import { resolve } from 'node:path';
import { isValidDeviceId } from '../../hub/contract.js';

/**
 * Split a string into words: whitespace separates, single or double quotes keep spaces together.
 * @param {string} text
 * @returns {string[]}
 * @throws {Error} an unclosed quote
 */
export function splitWords(text) {
  /** @type {string[]} */
  const words = [];
  let cur = '';
  let started = false;
  /** @type {string|null} */
  let quote = null;
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) words.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (quote !== null) throw new Error('따옴표가 닫히지 않았습니다.');
  if (started) words.push(cur);
  return words;
}

/**
 * @typedef {object} HubArgs
 * @property {string[]} args  the words, as given (handed to the hub unchanged)
 * @property {boolean} dev
 * @property {string|undefined} dataDir  as given (may be relative)
 * @property {string|undefined} self
 */

/**
 * Read the hub arguments the service scripts allow: `--dev`, `--data-dir DIR`, `--self ID`.
 * `--port` is not allowed here (it comes from FLEET_DASH_PORT / `fleet-dash --port`), nor anything else.
 * @param {string|string[]|undefined} input  a string (env) or the words
 * @returns {HubArgs}
 * @throws {Error} Korean message
 */
export function parseHubArgs(input) {
  const words = Array.isArray(input) ? [...input] : splitWords(input ?? '');
  /** @type {HubArgs} */
  const o = { args: [...words], dev: false, dataDir: undefined, self: undefined };
  const rest = [...words];
  while (rest.length > 0) {
    const raw = /** @type {string} */ (rest.shift());
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const name = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    const value = () => {
      const v = inline ?? rest.shift();
      if (v === undefined || v === '') throw new Error(`${name} 뒤에 값이 필요합니다.`);
      return v;
    };
    switch (name) {
      case '--dev': o.dev = true; break;
      case '--data-dir': o.dataDir = value(); break;
      case '--self': {
        const v = value();
        if (!isValidDeviceId(v)) throw new Error(`--self 값이 기기 이름 규칙에 맞지 않습니다: ${v.slice(0, 40)}`);
        o.self = v;
        break;
      }
      case '--port': throw new Error('--port 는 FLEET_DASH_HUB_ARGS 가 아니라 FLEET_DASH_PORT (또는 fleet-dash --port N)로 지정하세요.');
      default: throw new Error(`FLEET_DASH_HUB_ARGS 에서 쓸 수 없는 옵션입니다: ${raw.slice(0, 40)} (--dev, --data-dir, --self 만 가능)`);
    }
  }
  return o;
}

/**
 * The data folder of a hub started with these arguments in `repoRoot` (the service's working folder:
 * a relative `--data-dir` is relative to it). Same rule as `resolveDataDir` in hub/main.js.
 * @param {Pick<HubArgs, 'dev'|'dataDir'>} parsed @param {string} repoRoot
 * @returns {string} absolute path
 */
export function dataDirFor(parsed, repoRoot) {
  return resolve(repoRoot, parsed.dataDir ?? (parsed.dev ? 'data-dev' : 'data'));
}
