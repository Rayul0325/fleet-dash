// Helpers shared by the tests in scripts/lib (not a test file itself, not used at run time).
// Everything lives in temporary folders removed at the end of the test; launchctl is a fake.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

/** @param {import('node:test').TestContext} t @param {string} [prefix] @returns {string} a real (symlink-free) temporary folder */
export function tempDir(t, prefix = 'fd-scripts-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A stand-in for `launchctl` that keeps one job's state. `calls` records every invocation.
 * @param {string} target `gui/<uid>/<label>`
 * @param {{failBootstrap?: string}} [opts]
 */
export function fakeLaunchctl(target, opts = {}) {
  const state = { loaded: false, pid: /** @type {number|null} */ (null), nextPid: 1000, calls: /** @type {string[][]} */ ([]), failBootstrap: opts.failBootstrap ?? null };
  /** @type {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} */
  const run = async (file, args) => {
    state.calls.push(args);
    const [verb, ...rest] = args;
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const no = (code, stderr) => ({ code, stdout: '', stderr });
    switch (verb) {
      case 'print':
        if (rest[0] !== target) return no(113, `Could not find service "${rest[0]}"`);
        if (!state.loaded) return no(113, 'Could not find service');
        return ok(`${target} = {\n\tactive count = 1\n\tstate = ${state.pid === null ? 'not running' : 'running'}\n${state.pid === null ? '' : `\tpid = ${state.pid}\n`}}\n`);
      case 'bootstrap':
        if (state.failBootstrap) return no(125, state.failBootstrap);
        if (state.loaded) return no(5, 'Bootstrap failed: 5: Input/output error');
        if (!existsSync(rest[1])) return no(2, 'No such file');
        state.loaded = true;
        state.pid = state.nextPid++;
        return ok();
      case 'bootout':
        if (!state.loaded) return no(113, 'Could not find service');
        state.loaded = false;
        state.pid = null;
        return ok();
      case 'kickstart': {
        if (!state.loaded) return no(113, 'Could not find service');
        if (rest[0] === '-k' || state.pid === null) state.pid = state.nextPid++;
        return ok();
      }
      default:
        return no(1, `unexpected verb ${verb}`);
    }
  };
  return { state, run, verbs: () => state.calls.map((c) => c[0]) };
}

/** A fake `fetch` for /api/state. @param {() => {status?: number, body?: any}|null} answer null = connection refused */
export function fakeFetch(answer) {
  /** @type {typeof fetch} */
  const f = async () => {
    const a = answer();
    if (a === null) throw new TypeError('fetch failed');
    return /** @type {Response} */ (/** @type {unknown} */ ({ status: a.status ?? 200, json: async () => a.body }));
  };
  return f;
}

/** An install folder that holds just enough for the service script to accept it. @param {string} root */
export function makeInstallFolder(root) {
  mkdirSync(join(root, 'hub'), { recursive: true });
  writeFileSync(join(root, 'hub', 'main.js'), '// stand-in\n');
}

/** An executable script. @param {string} file @param {string} body */
export function writeExecutable(file, body) {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

/**
 * A throw-away git repository whose HEAD holds the given files (`force` paths are added with `git add -f`, as when someone
 * commits data by mistake). @param {string} dir @param {Record<string, string|{content: string, mode?: number}>} files
 */
export function makeRepo(dir, files) {
  mkdirSync(dir, { recursive: true });
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFiles(dir, files);
  git('add', '-f', '-A');
  git('commit', '-q', '-m', 'test commit');
  return { git, head: () => git('rev-parse', 'HEAD').trim() };
}

/** @param {string} dir @param {Record<string, string|{content: string, mode?: number}>} files */
export function writeFiles(dir, files) {
  for (const [rel, spec] of Object.entries(files)) {
    const file = join(dir, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    const content = typeof spec === 'string' ? spec : spec.content;
    writeFileSync(file, content);
    if (typeof spec !== 'string' && spec.mode !== undefined) chmodSync(file, spec.mode);
  }
}
