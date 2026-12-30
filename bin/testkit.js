// Helpers for the bin/ tests (not a test file itself, never used at run time).

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { run } from './cli.js';

/** A JSON answer for the fake fetch. @param {number} status @param {unknown} json */
export const reply = (status, json) => ({ status, json });

/** The error body the hub sends. */
export const hubError = (status, code, message, detail = null) => reply(status, { error: { code, message, detail } });

/**
 * A fake `fetch` that answers from a handler `(method, path, body) => reply | Error | undefined`.
 * Every request is recorded in `calls`.
 * @param {(method: string, path: string, body: any, url: string) => any} handler
 */
export function fakeFetch(handler) {
  /** @type {Array<{method:string, path:string, url:string, body:any, headers:any}>} */
  const calls = [];
  const fetch = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    const u = new URL(url);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const call = { method: init.method ?? 'GET', path: u.pathname + u.search, url, body, headers: init.headers ?? {} };
    calls.push(call);
    const r = await handler(call.method, call.path, body, url);
    if (r instanceof Error) throw r;
    if (r === undefined) return new Response('{"error":{"code":"not_found","message":"없음","detail":null}}', { status: 404 });
    return new Response(typeof r.json === 'string' ? r.json : JSON.stringify(r.json), { status: r.status });
  };
  return { fetch: /** @type {typeof globalThis.fetch} */ (fetch), calls };
}

/**
 * Run a command line against fakes. Resolves `{status, out, err, calls}`.
 * @param {string[]} argv
 * @param {object} [o]
 * @param {typeof globalThis.fetch} [o.fetch]
 * @param {Record<string,string|undefined>} [o.env]
 * @param {string} [o.repoRoot]
 * @param {any} [o.spawn]
 * @param {number} [o.timeoutMs]
 */
export async function runFake(argv, o = {}) {
  let out = '';
  let err = '';
  const status = await run(argv, {
    fetch: o.fetch ?? (async () => { throw new Error('fetch must not be called'); }),
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    env: o.env ?? {},
    spawn: o.spawn ?? spawn,
    repoRoot: o.repoRoot ?? '/nonexistent-fleet-dash-root',
    timeoutMs: o.timeoutMs,
  });
  return { status, out, err };
}

/** A temporary folder that the caller removes with the returned `cleanup`. */
export function tempDir(prefix = 'fd-bin-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Write an executable script `<root>/scripts/<name>`.
 * @param {string} root @param {string} name @param {string} body shell script body (after the shebang)
 * @param {number} [mode]
 */
export function writeScript(root, name, body, mode = 0o755) {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  const p = join(root, 'scripts', name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, mode);
  return p;
}
