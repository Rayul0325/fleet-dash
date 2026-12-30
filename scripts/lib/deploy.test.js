import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  EXCLUDED, KEPT_ON_TARGET, archivePathspecs, buildPlan, filesToShip, isExcluded, parseCommand, remotePathExpr, runDeploy, shq, swapScript,
} from './deploy.js';
import { makeRepo, tempDir, writeExecutable, writeFiles } from './testkit.js';

/** What a small fleet-dash checkout looks like, plus the things that must never travel (some committed by force). */
const FILES = {
  'package.json': '{\n  "name": "fleet-dash",\n  "version": "0.0.0"\n}\n',
  'hub/main.js': '// hub\n',
  'scripts/service': { content: '#!/bin/sh\necho service "$@"\n', mode: 0o755 },
  'scripts/lib/find-node.sh': '# find\n',
  'README.md': 'readme\n',
  'data/history.db': 'SECRET-HISTORY',
  'data-dev/settings.json': '{}',
  '.dryforge/spec.md': 'internal',
  'node_modules/m/index.js': 'x',
};

/** A free TCP port (nothing listens on it). */
function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
      srv.close(() => resolve(port));
    });
  });
}

/** `ssh` stand-in: logs the call, then runs the remote command on this machine (HOME = a temp folder). @param {string} dir @param {string} home */
function fakeSsh(dir, home) {
  const log = join(dir, 'ssh-calls.log');
  const file = join(dir, 'fake-ssh');
  writeExecutable(file, [
    '#!/bin/sh',
    `echo "call" >> '${log}'`,
    'while [ $# -gt 0 ]; do case $1 in -o) shift 2 ;; *) break ;; esac; done',
    'host=$1; shift',
    `HOME='${home}'; export HOME`,
    'exec sh -c "$1"',
    '',
  ].join('\n'));
  return { file, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0) };
}

/** A repository, a fake remote and a runner. @param {import('node:test').TestContext} t */
async function setup(t) {
  const root = tempDir(t);
  const repo = join(root, 'repo');
  const repoApi = makeRepo(repo, FILES);
  const home = join(root, 'remote-home');
  mkdirSync(home, { recursive: true });
  const ssh = fakeSsh(root, home);
  const port = await freePort();
  const target = join(home, 'services', 'fleet-dash');
  /** @type {string[]} */ const outs = [];
  /** @type {string[]} */ const errs = [];
  /** @param {string[]} [extra] @param {{skip?: string[]}} [o] */
  const run = (extra = [], o = {}) => runDeploy({
    argv: ['--host', 'testhost', '--dir', '~/services/fleet-dash', '--port', String(port), ...extra],
    env: { FLEET_DASH_SSH: ssh.file },
    repoRoot: repo,
    out: (x) => outs.push(x),
    err: (x) => errs.push(x),
    skip: new Set(o.skip ?? ['stop', 'install', 'wait']),
  });
  return { root, repo, repoApi, home, ssh, port, target, run, outs, errs, text: () => outs.join(''), errText: () => errs.join('') };
}

test('remotePathExpr: ~/ becomes "$HOME", everything is single-quoted; unsafe or shallow folders are refused', () => {
  assert.equal(remotePathExpr('~/services/fleet-dash'), `"$HOME"'/services/fleet-dash'`);
  assert.equal(remotePathExpr('~/services/fleet-dash/'), `"$HOME"'/services/fleet-dash'`);
  assert.equal(remotePathExpr('/Users/example/my dir/x'), `'/Users/example/my dir/x'`);
  assert.equal(remotePathExpr("~/it's"), `"$HOME"'/it'\\''s'`, 'a quote cannot break out');
  for (const bad of ['~', '~/', '/', '/Users', 'relative/dir', '~/../x', '~/a/./b', '~//x', '', '~/a\nb', '/a/b\u0000c']) {
    assert.throws(() => remotePathExpr(bad), /--dir/, JSON.stringify(bad));
  }
  assert.equal(shq("a'b"), `'a'\\''b'`);
});

test('parseCommand: defaults, every option, and exit-2 style errors (including an option-looking host)', () => {
  assert.deepEqual(parseCommand([]), { host: 'm02', dir: '~/services/fleet-dash', port: 4780, dryRun: false, rollback: false, help: false });
  const o = parseCommand(['--host', 'm01', '--dir', '/Users/a/b', '--port=4790', '--dry-run', '--rollback']);
  assert.deepEqual(o, { host: 'm01', dir: '/Users/a/b', port: 4790, dryRun: true, rollback: true, help: false });
  for (const bad of [['--host', '-oProxyCommand=x'], ['--host'], ['--port', '0'], ['--port', 'abc'], ['--dir', '/'], ['--nope'], ['stray']]) {
    assert.ok('error' in /** @type {any} */ (parseCommand(bad)), JSON.stringify(bad));
  }
});

test('archive: the real `git archive` carries exactly the tracked files minus data, data-dev, node_modules, .git, .dryforge', async (t) => {
  const s = await setup(t);
  const tarFile = join(s.root, 'out.tar');
  execFileSync('sh', ['-c', `git -C '${s.repo}' archive --format=tar HEAD ${archivePathspecs().map(shq).join(' ')} > '${tarFile}'`]);
  const listed = execFileSync('tar', ['-tf', tarFile], { encoding: 'utf8' }).split('\n').filter((l) => l !== '' && !l.endsWith('/')).sort();
  const tracked = execFileSync('git', ['-C', s.repo, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const must of ['data/history.db', 'data-dev/settings.json', '.dryforge/spec.md', 'node_modules/m/index.js']) {
    assert.ok(tracked.includes(must), `${must} really is committed in this fixture`);
    assert.ok(!listed.includes(must), `${must} does not travel`);
  }
  for (const name of listed) assert.ok(!EXCLUDED.includes(name.split('/')[0]), name);
  assert.deepEqual(listed, ['README.md', 'hub/main.js', 'package.json', 'scripts/lib/find-node.sh', 'scripts/service']);
  assert.deepEqual((await filesToShip(s.repo)).sort(), listed, 'the file list shown in the plan is the one that is shipped');
});

test('archive: for this repository, nothing under an excluded name and the entry scripts keep mode 755', async () => {
  const root = join(import.meta.dirname, '..', '..');
  const listed = execFileSync('sh', ['-c', `git -C '${root}' archive --format=tar HEAD ${archivePathspecs().map(shq).join(' ')} | tar -tvf -`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
  for (const line of listed) {
    const name = line.split(/\s+/).slice(8).join(' ');
    assert.ok(!isExcluded(name), name);
  }
  for (const f of ['scripts/service', 'scripts/uninstall', 'scripts/deploy', 'scripts/fleet-dash']) {
    const line = listed.find((l) => l.endsWith(` ${f}`));
    // (git archive lists committed files only: before the first commit there is nothing to find)
    if (line !== undefined) assert.match(line, /^-rwx/, f); // git archive writes 0775 for executables; the extracting umask turns it into 755
  }
});

test('deploy refuses a repository with uncommitted changes and contacts nobody', async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, 'README.md'), 'changed but not committed\n');
  assert.equal(await s.run(), 1);
  assert.match(s.errText(), /커밋하지 않은 변경/);
  assert.match(s.errText(), /README\.md/);
  assert.equal(s.ssh.calls(), 0, 'no ssh call was made');
  assert.ok(!existsSync(s.target));
});

test('deploy refuses an untracked file as well (git status --porcelain must be empty)', async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.repo, 'new-file.txt'), 'x');
  assert.equal(await s.run(), 1);
  assert.equal(s.ssh.calls(), 0);
});

test('--dry-run prints every step and the remote scripts, and runs nothing remote', async (t) => {
  const s = await setup(t);
  assert.equal(await s.run(['--dry-run']), 0, s.errText());
  assert.equal(s.ssh.calls(), 0, 'not one ssh call');
  assert.ok(!existsSync(s.home) || readdirSync(s.home).length === 0, 'nothing was created on the "remote"');
  const text = s.text();
  for (const step of ['점검', '커밋된 파일 보내기', '서비스 멈추기', '새 파일로 바꾸기', '서비스 등록·시작', '응답 확인']) assert.ok(text.includes(step), step);
  for (const name of EXCLUDED) assert.ok(text.includes(`:(exclude)${name}`), `${name} is excluded in the archive command shown`);
  assert.match(text, /git -C .* archive --format=tar HEAD/);
  assert.match(text, /파일 5개를 보냅니다/);
  assert.match(text, /tar -xf - -C "\$I"/);
  assert.match(text, /scripts\/service" install/);
  assert.match(text, /status --wait 90/);
});

test('deploy (transfer and swap): a fresh target gets the committed files, DEPLOYED, and never data or internal folders', async (t) => {
  const s = await setup(t);
  assert.equal(await s.run(), 0, s.errText() + s.text());
  assert.deepEqual(readdirSync(s.target).sort(), ['DEPLOYED', 'README.md', 'hub', 'package.json', 'scripts']);
  assert.ok(!existsSync(join(s.target, 'data')) && !existsSync(join(s.target, '.dryforge')) && !existsSync(join(s.target, 'node_modules')));
  const deployed = readFileSync(join(s.target, 'DEPLOYED'), 'utf8');
  assert.ok(deployed.includes(`commit: ${s.repoApi.head()}`));
  assert.match(deployed, /deployed: \d{4}-\d\d-\d\dT/);
  assert.ok(statSync(join(s.target, 'scripts', 'service')).mode & 0o100, 'the executable bit survived the stream');
  assert.ok(!existsSync(`${s.target}.incoming`), 'the temporary sibling folder is gone');
});

test('deploy (swap): data and data-dev stay untouched, files removed from the repository disappear, one previous copy is kept', async (t) => {
  const s = await setup(t);
  assert.equal(await s.run(), 0, s.errText());
  // the remote now has runtime data and a leftover that is no longer in the repository
  mkdirSync(join(s.target, 'data'), { recursive: true });
  writeFileSync(join(s.target, 'data', 'history.db'), 'PRECIOUS');
  mkdirSync(join(s.target, 'data-dev'), { recursive: true });
  writeFileSync(join(s.target, 'data-dev', 'settings.json'), 'DEV');
  mkdirSync(join(s.target, 'helper', 'out'), { recursive: true });
  writeFileSync(join(s.target, 'old-removed-file.txt'), 'gone soon');
  // a new commit that also removes README.md
  s.repoApi.git('rm', '-q', 'README.md');
  writeFiles(s.repo, { 'hub/new.js': '// new\n' });
  s.repoApi.git('add', '-A');
  s.repoApi.git('commit', '-q', '-m', 'second');
  assert.equal(await s.run(), 0, s.errText());
  assert.equal(readFileSync(join(s.target, 'data', 'history.db'), 'utf8'), 'PRECIOUS', 'data is untouched');
  assert.equal(readFileSync(join(s.target, 'data-dev', 'settings.json'), 'utf8'), 'DEV');
  assert.ok(!existsSync(join(s.target, 'old-removed-file.txt')) && !existsSync(join(s.target, 'README.md')), 'removed files are gone');
  assert.ok(existsSync(join(s.target, 'hub', 'new.js')));
  assert.ok(existsSync(join(`${s.target}.previous`, 'README.md')), 'the previous version is kept next to it');
  assert.ok(existsSync(join(`${s.target}.previous`, 'old-removed-file.txt')));
  assert.ok(!existsSync(join(`${s.target}.previous`, 'data')), 'the previous copy does not take the data along');
  assert.ok(readFileSync(join(s.target, 'DEPLOYED'), 'utf8').includes(s.repoApi.head()));
});

test('rollback: swaps the previous version back in (data stays) and swaps again to go forward', async (t) => {
  const s = await setup(t);
  await s.run();
  mkdirSync(join(s.target, 'data'), { recursive: true });
  writeFileSync(join(s.target, 'data', 'x'), 'keep');
  writeFiles(s.repo, { 'hub/v2.js': '// v2\n' });
  s.repoApi.git('add', '-A');
  s.repoApi.git('commit', '-q', '-m', 'v2');
  await s.run();
  assert.ok(existsSync(join(s.target, 'hub', 'v2.js')));
  mkdirSync(join(`${s.target}.previous`, 'data'), { recursive: true });
  writeFileSync(join(`${s.target}.previous`, 'data', 'evil.txt'), 'must not move in');
  assert.equal(await s.run(['--rollback']), 0, s.errText());
  assert.ok(!existsSync(join(s.target, 'data', 'evil.txt')), 'a data folder inside the incoming version is never moved in');
  assert.ok(!existsSync(join(s.target, 'hub', 'v2.js')), 'back to the first version');
  assert.ok(existsSync(join(`${s.target}.previous`, 'hub', 'v2.js')), 'the newer one is now the "previous"');
  assert.equal(readFileSync(join(s.target, 'data', 'x'), 'utf8'), 'keep');
  assert.equal(await s.run(['--rollback']), 0);
  assert.ok(existsSync(join(s.target, 'hub', 'v2.js')), 'rolling back twice goes forward again');
});

test('rollback with nothing to go back to fails and changes nothing', async (t) => {
  const s = await setup(t);
  await s.run();
  const before = readdirSync(s.target).sort();
  assert.equal(await s.run(['--rollback']), 1);
  assert.match(s.errText() + s.text(), /바꿔 넣을 폴더가 없습니다/);
  assert.deepEqual(readdirSync(s.target).sort(), before);
});

test('deploy refuses a non-empty target folder that is not fleet-dash, and leaves it as it was', async (t) => {
  const s = await setup(t);
  mkdirSync(s.target, { recursive: true });
  writeFileSync(join(s.target, 'somebody-elses.txt'), 'mine');
  assert.equal(await s.run(), 1);
  assert.match(s.text() + s.errText(), /fleet-dash 폴더도 아닙니다/);
  assert.deepEqual(readdirSync(s.target), ['somebody-elses.txt']);
  assert.ok(!existsSync(`${s.target}.incoming`), 'nothing was sent');
});

test('deploy refuses when another program holds the port', async (t) => {
  const s = await setup(t);
  const srv = createServer();
  await new Promise((r) => srv.listen(s.port, '127.0.0.1', () => r(undefined)));
  t.after(() => srv.close());
  assert.equal(await s.run(), 1);
  assert.match(s.text() + s.errText(), /다른 프로그램이 쓰고 있습니다/);
  assert.ok(!existsSync(s.target));
});

test('deploy fails with exit 1 when ssh itself fails, saying which step and that the service is untouched', async (t) => {
  const s = await setup(t);
  const code = await runDeploy({
    argv: ['--host', 'testhost', '--port', String(s.port)],
    env: { FLEET_DASH_SSH: '/usr/bin/false' },
    repoRoot: s.repo,
    out: (x) => s.outs.push(x),
    err: (x) => s.errs.push(x),
  });
  assert.equal(code, 1);
  assert.match(s.errText(), /실패: "점검/);
  assert.match(s.errText(), /서비스는 그대로/);
});

test('plan: swap never moves the kept names, the receive step is the only one fed by the tar stream, ids are in order', () => {
  const plan = buildPlan({ host: 'h', dir: '~/services/fleet-dash', port: 4780, sha: 'a'.repeat(40), date: '2026-01-01T00:00:00.000Z', rollback: false });
  assert.deepEqual(plan.map((p) => p.id), ['preflight', 'receive', 'stop', 'swap', 'install', 'wait']);
  assert.deepEqual(plan.filter((p) => p.pipesTar).map((p) => p.id), ['receive']);
  for (const name of KEPT_ON_TARGET) assert.ok(swapScript({ dir: '~/x/y', from: 'incoming' }).includes(`case $b in ${KEPT_ON_TARGET.join('|')}) continue ;; esac`), name);
  const rb = buildPlan({ host: 'h', dir: '~/services/fleet-dash', port: 4780, sha: '', date: 'd', rollback: true });
  assert.deepEqual(rb.map((p) => p.id), ['preflight', 'stop', 'swap', 'install', 'wait']);
  for (const step of plan) assert.ok(!/\bsudo\b|\brm -rf "\$D"/.test(step.script), `${step.id}: no sudo, no deleting the target folder as a whole`);
});
