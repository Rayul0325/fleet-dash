// The sh entry files: how they find node (the target has only /usr/bin:/bin:/usr/sbin:/sbin on PATH), their modes, and
// that they stay plain POSIX sh.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir, writeExecutable } from './testkit.js';

const SCRIPTS = join(import.meta.dirname, '..');
const ROOT = join(SCRIPTS, '..');
const FIND_NODE = join(SCRIPTS, 'lib', 'find-node.sh');
const ENTRIES = ['service', 'uninstall', 'deploy', 'fleet-dash'];
const BARE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/** @param {string} file @param {string[]} args @param {Record<string, string>} env */
const run = (file, args, env) => spawnSync(file, args, { encoding: 'utf8', env: { PATH: BARE_PATH, ...env } });

/** Run fd_find_node in a fresh sh and report what it chose. @param {Record<string, string>} env */
function find(env) {
  const r = spawnSync('/bin/sh', ['-c', `. '${FIND_NODE}'; if fd_find_node; then echo "FOUND $FD_NODE"; else echo NOTFOUND; fi`], { encoding: 'utf8', env: { PATH: BARE_PATH, ...env } });
  return { out: r.stdout.trim(), err: r.stderr };
}

/** A stand-in node that only knows how to print its version. @param {string} file @param {string} version */
function fakeNode(file, version) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeExecutable(file, `#!/bin/sh\necho ${version}\n`);
}

test('fd_version_ok compares numbers, not text: 22.13 and up pass, 22.9 and 20.x do not', () => {
  const ok = (/** @type {string} */ v) => spawnSync('/bin/sh', ['-c', `. '${FIND_NODE}'; fd_version_ok ${v}`]).status === 0;
  for (const v of ['22.13.0', '22.23.2', '23.0.0', '24.18.0', '100.1.0', '22.100.0']) assert.ok(ok(v), v);
  for (const v of ['22.12.9', '22.9.0', '22.0.0', '20.19.0', '18.20.4', '21.99.0', 'v22.13.0', '']) assert.ok(!ok(v || "''"), v);
});

test('node lookup: FLEET_DASH_NODE wins and is never silently replaced', (t) => {
  const dir = tempDir(t);
  const good = join(dir, 'good', 'node');
  const old = join(dir, 'old', 'node');
  fakeNode(good, '24.18.0');
  fakeNode(old, '20.1.0');
  assert.deepEqual(find({ FLEET_DASH_NODE: good, HOME: dir }), { out: `FOUND ${good}`, err: '' });
  const bad = find({ FLEET_DASH_NODE: old, HOME: dir, PATH: `${join(dir, 'good')}:${BARE_PATH}` });
  assert.equal(bad.out, 'NOTFOUND', 'an explicit but too old node is an error, not a fallback');
  assert.match(bad.err, /버전이 낮습니다: v20\.1\.0/);
  const missing = find({ FLEET_DASH_NODE: join(dir, 'nope'), HOME: dir });
  assert.equal(missing.out, 'NOTFOUND');
  assert.match(missing.err, /실행할 수 없습니다/);
});

test('node lookup: PATH first, then $HOME/.nodejs/bin/node; a too-old one is skipped and named', (t) => {
  const dir = tempDir(t);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  fakeNode(join(home, '.nodejs', 'bin', 'node'), '24.18.0');
  assert.equal(find({ HOME: home }).out, `FOUND ${join(home, '.nodejs', 'bin', 'node')}`, 'not on PATH: found in $HOME/.nodejs/bin');
  fakeNode(join(dir, 'pathbin', 'node'), '22.23.0');
  assert.equal(find({ HOME: home, PATH: `${join(dir, 'pathbin')}:${BARE_PATH}` }).out, `FOUND ${join(dir, 'pathbin', 'node')}`, 'PATH comes first');
  fakeNode(join(dir, 'oldbin', 'node'), '18.20.0');
  assert.equal(find({ HOME: home, PATH: `${join(dir, 'oldbin')}:${BARE_PATH}` }).out, `FOUND ${join(home, '.nodejs', 'bin', 'node')}`, 'an old node on PATH is skipped');
});

test('node lookup: nothing usable gives exit 127 with a Korean message and the way out', (t) => {
  const dir = tempDir(t);
  const old = join(dir, 'oldbin');
  fakeNode(join(old, 'node'), '18.20.0');
  const empty = join(dir, 'empty-home');
  mkdirSync(empty, { recursive: true });
  const probe = find({ HOME: empty, PATH: `${old}:${BARE_PATH}`, FLEET_DASH_NODE_COMMON: '' });
  assert.equal(probe.out, 'NOTFOUND');
  assert.match(probe.err, /node 22\.13 이상을 찾지 못했습니다/);
  assert.match(probe.err, /버전이 낮은 것:.*\(v18\.20\.0\)/);
  assert.match(probe.err, /FLEET_DASH_NODE=/);
  for (const e of ENTRIES) {
    const r = run(join(SCRIPTS, e), ['--help'], { HOME: empty, PATH: `${old}:${BARE_PATH}`, FLEET_DASH_NODE_COMMON: '' });
    assert.equal(r.status, 127, e);
  }
});

test('the entry files work with the bare ssh PATH when FLEET_DASH_NODE names node (the Mac Studio case)', () => {
  const env = { FLEET_DASH_NODE: process.execPath, HOME: ROOT };
  let r = run(join(SCRIPTS, 'service'), [], env);
  assert.equal(r.status, 2, 'service without a verb: usage');
  assert.match(r.stderr, /사용법: scripts\/service/);
  r = run(join(SCRIPTS, 'uninstall'), ['--nope'], env);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /사용법: fleet-dash uninstall/);
  r = run(join(SCRIPTS, 'uninstall'), ['--help'], env);
  assert.equal(r.status, 0);
  r = run(join(SCRIPTS, 'deploy'), ['--nope'], env);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /사용법: scripts\/deploy/);
  r = run(join(SCRIPTS, 'deploy'), ['--help'], env);
  assert.equal(r.status, 0);
  r = run(join(SCRIPTS, 'fleet-dash'), ['help'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fleet-dash/);
});

test('the entry files are found through a symbolic link too', (t) => {
  const dir = tempDir(t);
  const link = join(dir, 'svc-link');
  symlinkSync(join(SCRIPTS, 'service'), link);
  const r = run(link, [], { FLEET_DASH_NODE: process.execPath, HOME: ROOT });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /사용법: scripts\/service/);
});

test('the entry files are executable regular files (mode 755 in git once committed), start with #!/bin/sh and are plain POSIX sh', () => {
  const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '-s', '--', ...ENTRIES.map((e) => `scripts/${e}`)], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const line of tracked) assert.match(line, /^100755 /, line);
  for (const e of [...ENTRIES, 'lib/find-node.sh']) {
    const file = join(SCRIPTS, e);
    const text = readFileSync(file, 'utf8');
    if (e !== 'lib/find-node.sh') {
      assert.ok(statSync(file).isFile());
      assert.equal(statSync(file).mode & 0o111, 0o111, `${e} is executable`);
      assert.ok(text.startsWith('#!/bin/sh\n'), `${e} shebang`);
    }
    for (const bad of [/\[\[/, /declare -A/, /\bmapfile\b/, /\breadarray\b/, /^\s*function /m, /<\(/, /\$\{[A-Za-z_]+,,?\}/, /\bsource\b/]) assert.ok(!bad.test(text.replace(/^\s*#.*$/gm, '')), `${e}: ${bad}`);
    const syntax = spawnSync('/bin/sh', ['-n', file], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${e}: ${syntax.stderr}`);
  }
});

test('a missing HOME does not break the lookup (set -u safe)', (t) => {
  const dir = tempDir(t);
  const good = join(dir, 'node');
  fakeNode(good, '24.0.0');
  const r = spawnSync('/bin/sh', ['-uc', `. '${FIND_NODE}'; fd_find_node && echo "FOUND $FD_NODE"`], { encoding: 'utf8', env: { PATH: `${dir}:${BARE_PATH}` } });
  assert.equal(r.stdout.trim(), `FOUND ${good}`, r.stderr);
});
