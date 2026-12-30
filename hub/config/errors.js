import { ERROR_CODES } from '../contract.js';

/**
 * A rule of the configuration was broken by the caller (bad name, duplicate, unknown id ...).
 * `code` is always one of the keys of `ERROR_CODES` in hub/contract.js, `status` the HTTP status the
 * contract assigns to it, and `message` is plain Korean that may be shown to the owner as it is.
 */
export class ConfigError extends Error {
  /**
   * @param {keyof typeof ERROR_CODES} code
   * @param {string} message Korean text for the owner
   * @param {unknown} [detail] stays `null` for every error this module raises
   */
  constructor(code, message, detail = null) {
    super(message);
    if (!Object.hasOwn(ERROR_CODES, code)) throw new TypeError(`not a contract error code: ${String(code)}`);
    this.name = 'ConfigError';
    /** @type {keyof typeof ERROR_CODES} */
    this.code = code;
    /** @type {number} */
    this.status = ERROR_CODES[code];
    this.detail = detail;
  }
}

/**
 * The settings FILE could not be used. Not a contract error code: the hub should refuse to start
 * (kind corrupt | invalid | unreadable) or report that saving failed (write_failed), and show `message`.
 * `closed` is raised when a configuration that was already closed is used again.
 */
export class ConfigFileError extends Error {
  /**
   * @param {'corrupt'|'invalid'|'unreadable'|'write_failed'|'closed'} kind
   * @param {string} message Korean text for the owner
   * @param {{cause?: unknown, path?: string}} [info]
   */
  constructor(kind, message, info = {}) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause });
    this.name = 'ConfigFileError';
    this.kind = kind;
    this.path = info.path ?? null;
  }
}
