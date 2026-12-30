// `scripts/deploy`: ship the committed tree to the Mac Studio and (re)start the login service there.
//
// Run on the development machine. Order (each step prints its own Korean line):
//   1 점검    ssh reachable, node >= 22.13 there, state of the target folder, port free unless our own service holds it
//   2 보내기  `git archive HEAD` (tracked files only, minus data, data-dev, node_modules, .git, .dryforge) piped through
//             ONE ssh as a tar stream into a temporary sibling folder `<dir>.incoming`; DEPLOYED is written there
//   3 멈추기  the installed service is stopped (so no file changes under a running hub)
//   4 바꾸기  every top-level entry of `<dir>` except data and data-dev moves to `<dir>.previous` (one generation kept),
//             the new entries move in. Files removed from the repository disappear this way
//   5 시작    `service install` (registers and starts the new version)
//   6 확인    wait until /api/state answers 200 on the remote; print the listening addresses
// `--rollback` swaps `<dir>.previous` back in (steps 3-6). `--dry-run` prints the steps and the remote commands
// and runs nothing remote.
//
// Nothing here reads a key file or an ssh configuration file: the ssh program is called as `ssh <host> <command>`.
// The ssh program can be replaced with env FLEET_DASH_SSH (tests and the local rehearsal use a stand-in).

import { execFile, spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, checkPort } from './plist.js';

export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2 });
export const DEFAULT_HOST = 'm02';
export const DEFAULT_DIR = '~/services/fleet-dash';

/** Top-level names that never travel, even when somebody committed one by force. */
export const EXCLUDED = Object.freeze(['data', 'data-dev', 'node_modules', '.git', '.dryforge']);
/** Top-level names on the target that a deploy never moves or deletes. */
export const KEPT_ON_TARGET = Object.freeze(['data', 'data-dev']);

export const USAGE = [
  '사용법: scripts/deploy [--host m02] [--dir ~/services/fleet-dash] [--port 4780] [--dry-run] [--rollback]',
  '  커밋된 내용을 맥 스튜디오로 올리고 서비스를 다시 띄웁니다. 작업 폴더에 커밋하지 않은 변경이 있으면 거부합니다.',
  '  --dry-run    할 일과 원격 명령만 보여 주고 아무것도 하지 않습니다',
  '  --rollback   바로 전에 올렸던 버전(<폴더>.previous)으로 되돌립니다',
  '  기록·설정 폴더(data, data-dev)는 건드리지 않습니다.',
].join('\n');

/** @param {string} s */
export const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * @param {string[]} argv
 * @returns {{host: string, dir: string, port: number, dryRun: boolean, rollback: boolean, help: boolean}|{error: string}}
 */
export function parseCommand(argv) {
  const o = { host: DEFAULT_HOST, dir: DEFAULT_DIR, port: DEFAULT_PORT, dryRun: false, rollback: false, help: false };
  const rest = [...argv];
  while (rest.length > 0) {
    const raw = /** @type {string} */ (rest.shift());
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const name = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    const value = () => inline ?? rest.shift();
    switch (name) {
      case '--dry-run': o.dryRun = true; break;
      case '--rollback': o.rollback = true; break;
      case '--help': case '-h': o.help = true; break;
      case '--host': {
        const v = value();
        if (v === undefined || !/^[A-Za-z0-9][A-Za-z0-9._@-]{0,100}$/.test(v)) return { error: `--host 값이 올바르지 않습니다: ${String(v).slice(0, 40)}` };
        o.host = v;
        break;
      }
      case '--dir': {
        const v = value();
        if (v === undefined) return { error: '--dir 뒤에 폴더를 적어 주세요.' };
        try {
          remotePathExpr(v);
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
        o.dir = v;
        break;
      }
      case '--port': {
        try {
          o.port = checkPort(value());
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
        break;
      }
      default: return { error: `알 수 없는 옵션입니다: ${raw.slice(0, 40)}` };
    }
  }
  return o;
}

/**
 * The folder as a piece of remote shell text that is safe to paste into a command: `~/` becomes `"$HOME"`, every
 * other character is single-quoted. The folder must be at least one level under the home folder (or two levels
 * deep when absolute): the swap moves every entry of it, so it must never be a home folder or `/`.
 * @param {string} dir
 * @returns {string}
 * @throws {Error} Korean message
 */
export function remotePathExpr(dir) {
  // eslint-disable-next-line no-control-regex
  if (typeof dir !== 'string' || dir === '' || /[\u0000-\u001f\u007f]/.test(dir)) throw new Error('--dir 에 쓸 수 없는 문자가 있습니다.');
  const d = dir.replace(/\/+$/, '');
  const home = d.startsWith('~/');
  if (!home && !d.startsWith('/')) throw new Error(`--dir 는 ~/ 로 시작하거나 절대 경로여야 합니다: ${dir.slice(0, 60)}`);
  const parts = (home ? d.slice(2) : d.slice(1)).split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error(`--dir 에 '.' '..' 나 빈 칸이 들어 있습니다: ${dir.slice(0, 60)}`);
  if (!home && parts.length < 2) throw new Error(`--dir 가 너무 얕은 위치입니다: ${dir.slice(0, 60)}`);
  return home ? `"$HOME"${shq(`/${parts.join('/')}`)}` : shq(`/${parts.join('/')}`);
}

/** Is this repository path (relative to the root) one that never travels? @param {string} path */
export function isExcluded(path) {
  return EXCLUDED.includes(path.split('/')[0]);
}

/** The pathspecs for `git archive`: everything, minus the excluded top-level names. */
export const archivePathspecs = () => ['--', '.', ...EXCLUDED.map((n) => `:(exclude)${n}`)];

const FIND_NODE_FILE = join(dirname(fileURLToPath(import.meta.url)), 'find-node.sh');

// ---------------------------------------------------------------- remote scripts (POSIX sh, run as `sh -c '<script>'`)

/** @param {{dir: string, port: number}} c */
export function preflightScript(c) {
  const D = remotePathExpr(c.dir);
  return [
    'set -u',
    `D=${D}`,
    `PORT=${c.port}`,
    readFileSync(FIND_NODE_FILE, 'utf8'),
    'fd_find_node || exit 20',
    'echo "원격 node: $FD_NODE (v$(fd_node_version "$FD_NODE"))"',
    'if [ -e "$D" ] && [ ! -d "$D" ]; then echo "대상이 폴더가 아닙니다: $D" >&2; exit 21; fi',
    'if [ -d "$D" ] && [ -n "$(ls -A "$D" 2>/dev/null)" ]; then',
    '  if [ ! -f "$D/package.json" ] || ! grep -q \'"name": *"fleet-dash"\' "$D/package.json"; then',
    '    echo "대상 폴더가 비어 있지 않고 fleet-dash 폴더도 아닙니다: $D (덮어쓰지 않습니다)" >&2; exit 22',
    '  fi',
    '  if [ -f "$D/DEPLOYED" ]; then echo "대상 폴더: 기존 설치 ($(tr \'\\n\' \' \' < "$D/DEPLOYED"))"; else echo "대상 폴더: 기존 설치 (DEPLOYED 없음)"; fi',
    'elif [ -d "$D" ]; then echo "대상 폴더: 비어 있음"; else echo "대상 폴더: 새로 만듭니다"; fi',
    'if nc -z -G 2 127.0.0.1 "$PORT" >/dev/null 2>&1; then',
    '  own=no',
    '  if [ -x "$D/scripts/service" ]; then',
    '    FLEET_DASH_PORT=$PORT "$D/scripts/service" status >/dev/null 2>&1; rc=$?',
    '    case $rc in 0|4) own=yes ;; esac',
    '  fi',
    '  if [ "$own" = yes ]; then echo "포트 $PORT: 우리 서비스가 쓰는 중 (정상)"; else echo "포트 $PORT 를 다른 프로그램이 쓰고 있습니다. --port 로 다른 번호를 고르세요." >&2; exit 23; fi',
    'else echo "포트 $PORT: 비어 있음"; fi',
    '',
  ].join('\n');
}

/** @param {{dir: string, sha: string, date: string}} c */
export function receiveScript(c) {
  const D = remotePathExpr(c.dir);
  return [
    'set -eu',
    `D=${D}`,
    'I="$D.incoming"',
    'rm -rf "$I"',
    'mkdir -p "$(dirname "$D")"',
    'mkdir "$I"',
    'if ! tar -xf - -C "$I"; then echo "받은 내용을 풀지 못했습니다" >&2; rm -rf "$I"; exit 30; fi',
    'if [ ! -f "$I/hub/main.js" ] || [ ! -f "$I/scripts/service" ]; then echo "받은 내용이 올바르지 않습니다 (hub/main.js 또는 scripts/service 가 없음)" >&2; rm -rf "$I"; exit 31; fi',
    `printf 'commit: %s\\ndeployed: %s\\n' ${shq(c.sha)} ${shq(c.date)} > "$I/DEPLOYED"`,
    'echo "받은 파일: $(find "$I" -type f | wc -l | tr -d \' \')개"',
    '',
  ].join('\n');
}

/** @param {{dir: string}} c */
export function stopScript(c) {
  return [
    'set -u',
    `D=${remotePathExpr(c.dir)}`,
    'if [ -x "$D/scripts/service" ]; then "$D/scripts/service" stop; else echo "기존 서비스가 없습니다 (처음 설치)"; fi',
    '',
  ].join('\n');
}

/**
 * Move the new entries in. `from` is `$D.incoming` (deploy) or `$D.previous` (rollback). The data folders stay.
 * @param {{dir: string, from: 'incoming'|'previous'}} c
 */
export function swapScript(c) {
  const keep = KEPT_ON_TARGET.join('|');
  return [
    'set -eu',
    `D=${remotePathExpr(c.dir)}`,
    `S="$D.${c.from}"`,
    'P="$D.previous"',
    'if [ ! -d "$S" ] || [ ! -f "$S/hub/main.js" ]; then echo "바꿔 넣을 폴더가 없습니다: $S" >&2; exit 40; fi',
    'mkdir -p "$D"',
    'OLD="$D.old.$$"',
    'mkdir "$OLD"',
    'trap \'echo "바꾸는 도중 멈췄습니다. 이전 파일은 $OLD 에 있습니다." >&2\' EXIT',
    'for e in "$D"/* "$D"/.[!.]* "$D"/..?*; do',
    '  { [ -e "$e" ] || [ -h "$e" ]; } || continue',
    '  b=${e##*/}',
    `  case $b in ${keep}) continue ;; esac`,
    '  mv "$e" "$OLD"/',
    'done',
    'for e in "$S"/* "$S"/.[!.]* "$S"/..?*; do',
    '  { [ -e "$e" ] || [ -h "$e" ]; } || continue',
    '  b=${e##*/}',
    `  case $b in ${keep}) continue ;; esac`,
    '  mv "$e" "$D"/',
    'done',
    'rm -rf "$S"',
    'rm -rf "$P"',
    'mv "$OLD" "$P"',
    'trap - EXIT',
    'echo "바꿨습니다. 이전 버전은 $P 에 한 벌 남겨 둡니다."',
    '',
  ].join('\n');
}

/** @param {{dir: string, port: number}} c */
export function installScript(c) {
  return ['set -eu', `D=${remotePathExpr(c.dir)}`, `FLEET_DASH_PORT=${c.port} "$D/scripts/service" install`, ''].join('\n');
}

/** @param {{dir: string, port: number}} c */
export function waitScript(c) {
  return [
    'set -u',
    `D=${remotePathExpr(c.dir)}`,
    `FLEET_DASH_PORT=${c.port} "$D/scripts/service" status --wait 90`,
    'rc=$?',
    'if [ "$rc" -ne 0 ]; then',
    '  echo "--- 로그 끝부분 ---" >&2',
    '  tail -n 15 "$D/data/hub.log" "$D/data/launchd.log" >&2 2>/dev/null',
    'fi',
    'exit $rc',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- plan

/**
 * @typedef {object} Step
 * @property {string} id  preflight | receive | stop | swap | install | wait
 * @property {string} title
 * @property {string} script  the remote script
 * @property {boolean} [pipesTar]  its standard input is the tar stream from git
 * @property {string} onFail  what the failure means for the service, in Korean
 */

/**
 * @param {{host: string, dir: string, port: number, sha: string, date: string, rollback: boolean}} c
 * @returns {Step[]}
 */
export function buildPlan(c) {
  const where = `${c.host}:${c.dir}`;
  if (c.rollback) {
    return [
      { id: 'preflight', title: `접속 확인 (${c.host})`, script: 'echo "접속됨"\n', onFail: '아무것도 바꾸지 않았습니다.' },
      { id: 'stop', title: '서비스 멈추기', script: stopScript(c), onFail: '서비스 상태가 확실하지 않습니다. status 로 확인하세요.' },
      { id: 'swap', title: '이전 버전으로 바꾸기', script: swapScript({ dir: c.dir, from: 'previous' }), onFail: '서비스가 멈춘 채입니다. 위 메시지의 안내를 보세요.' },
      { id: 'install', title: '서비스 등록·시작', script: installScript(c), onFail: '이전 버전 파일은 돌려놨지만 서비스가 시작되지 않았습니다.' },
      { id: 'wait', title: '응답 확인', script: waitScript(c), onFail: '서비스가 응답하지 않습니다. 로그를 확인하세요.' },
    ];
  }
  return [
    { id: 'preflight', title: `점검 (${where}, 포트 ${c.port})`, script: preflightScript(c), onFail: '아무것도 바꾸지 않았습니다 (서비스는 그대로).' },
    { id: 'receive', title: '커밋된 파일 보내기', script: receiveScript(c), pipesTar: true, onFail: '서비스와 기존 폴더는 그대로입니다 (<폴더>.incoming 은 다음 실행 때 지워집니다).' },
    { id: 'stop', title: '서비스 멈추기', script: stopScript(c), onFail: '서비스 상태가 확실하지 않습니다. status 로 확인하세요. 기존 파일은 그대로입니다.' },
    { id: 'swap', title: '새 파일로 바꾸기 (data 는 그대로)', script: swapScript({ dir: c.dir, from: 'incoming' }), onFail: '서비스가 멈춘 채입니다. 이전 파일은 <폴더>.old.* 에 있습니다.' },
    { id: 'install', title: '서비스 등록·시작', script: installScript(c), onFail: '새 파일은 올라갔지만 서비스가 시작되지 않았습니다. --rollback 으로 이전 버전을 되살릴 수 있습니다.' },
    { id: 'wait', title: '응답 확인', script: waitScript(c), onFail: '서비스가 응답하지 않습니다. 로그를 확인하고, 필요하면 --rollback 하세요.' },
  ];
}

// ---------------------------------------------------------------- running

/**
 * @typedef {object} DeployDeps
 * @property {string[]} argv
 * @property {Record<string, string|undefined>} env
 * @property {string} repoRoot
 * @property {(text: string) => void} out @property {(text: string) => void} err
 * @property {() => Date} [now]
 * @property {Set<string>} [skip]  step ids not to run (tests: no service)
 */

/** @param {string} root @param {string[]} args @returns {Promise<string>} */
function git(root, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr).trim() || error.message));
      else resolve(String(stdout));
    });
  });
}

/** The files `git archive` will carry, by the same exclusion rule. @param {string} root @returns {Promise<string[]>} */
export async function filesToShip(root) {
  const all = (await git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])).split('\0').filter(Boolean);
  return all.filter((p) => !isExcluded(p));
}

/**
 * Run `ssh <host> sh -c <script>`, optionally with the tar stream of `git archive` as its standard input.
 * @param {{ssh: string, host: string, script: string, archive: {root: string}|null, out: (line: string) => void}} o
 * @returns {Promise<number>} exit code of the remote script (non-zero also when git failed)
 */
function runRemote(o) {
  return new Promise((resolve) => {
    const sshArgs = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', o.host, `sh -c ${shq(o.script)}`];
    const child = spawn(o.ssh, sshArgs, { stdio: [o.archive ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    /** @type {import('node:child_process').ChildProcess|null} */
    let producer = null;
    let producerCode = 0;
    let producerDone = o.archive === null;
    let childCode = /** @type {number|null} */ (null);
    let producerErr = '';
    const finish = () => {
      if (childCode === null || !producerDone) return;
      if (childCode === 0 && producerCode !== 0) {
        o.out(`  git archive 가 실패했습니다 (코드 ${producerCode}): ${producerErr.trim()}`);
        resolve(producerCode);
      } else resolve(childCode);
    };
    for (const stream of [child.stdout, child.stderr]) {
      let buf = '';
      stream?.setEncoding('utf8');
      stream?.on('data', (/** @type {string} */ chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          o.out(`  ${buf.slice(0, i)}`);
          buf = buf.slice(i + 1);
        }
      });
      stream?.on('end', () => { if (buf !== '') o.out(`  ${buf}`); });
    }
    child.on('error', (e) => {
      o.out(`  ssh 를 실행하지 못했습니다: ${e.message}`);
      childCode = 255;
      producer?.kill();
      producerDone = true;
      finish();
    });
    child.on('close', (code) => {
      childCode = code ?? 255;
      finish();
    });
    if (o.archive) {
      producer = spawn('git', ['-C', o.archive.root, 'archive', '--format=tar', 'HEAD', ...archivePathspecs()], { stdio: ['ignore', 'pipe', 'pipe'] });
      producer.stderr?.setEncoding('utf8');
      producer.stderr?.on('data', (/** @type {string} */ d) => { producerErr += d; });
      producer.stdout?.pipe(/** @type {NodeJS.WritableStream} */ (child.stdin));
      child.stdin?.on('error', () => { /* ssh ended early: its own exit code tells why */ });
      producer.on('close', (code) => {
        producerCode = code ?? 1;
        producerDone = true;
        finish();
      });
      producer.on('error', (e) => {
        producerErr += e.message;
        producerCode = 1;
        producerDone = true;
        finish();
      });
    }
  });
}

/**
 * @param {DeployDeps} deps
 * @returns {Promise<number>} exit code
 */
export async function runDeploy(deps) {
  const out = (/** @type {string} */ s) => deps.out(`${s}\n`);
  const err = (/** @type {string} */ s) => deps.err(`${s}\n`);
  const cmd = parseCommand(deps.argv);
  if ('error' in cmd) {
    err(`${cmd.error}\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (cmd.help) {
    out(USAGE);
    return EXIT.OK;
  }
  const now = (deps.now ?? (() => new Date()))();
  let sha = '';
  /** @type {string[]} */
  let files = [];
  if (!cmd.rollback) {
    // Local guards: this must be the top of a git repository with everything committed.
    try {
      const top = (await git(deps.repoRoot, ['rev-parse', '--show-toplevel'])).trim();
      if (realpathSync(top) !== realpathSync(deps.repoRoot)) throw new Error(`${deps.repoRoot} 은(는) git 저장소의 맨 위 폴더가 아닙니다.`);
      sha = (await git(deps.repoRoot, ['rev-parse', 'HEAD'])).trim();
      const dirty = (await git(deps.repoRoot, ['status', '--porcelain'])).trim();
      if (dirty !== '') {
        const lines = dirty.split('\n');
        err('커밋하지 않은 변경이 있어 올리지 않습니다. 올라가는 것은 커밋된 내용뿐이라, 먼저 커밋하세요:');
        for (const l of lines.slice(0, 10)) err(`  ${l}`);
        if (lines.length > 10) err(`  ... 외 ${lines.length - 10}개`);
        return EXIT.FAIL;
      }
      files = await filesToShip(deps.repoRoot);
    } catch (e) {
      err(`올릴 내용을 확인하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
      return EXIT.FAIL;
    }
    if (files.length === 0) {
      err('올릴 파일이 없습니다.');
      return EXIT.FAIL;
    }
  }
  const plan = buildPlan({ host: cmd.host, dir: cmd.dir, port: cmd.port, sha, date: now.toISOString(), rollback: cmd.rollback });
  const ssh = deps.env.FLEET_DASH_SSH && deps.env.FLEET_DASH_SSH !== '' ? deps.env.FLEET_DASH_SSH : 'ssh';

  if (cmd.dryRun) {
    out(`[연습 실행] ${cmd.rollback ? '되돌리기' : '올리기'}: ${cmd.host}:${cmd.dir} (포트 ${cmd.port}). 원격에서는 아무것도 실행하지 않습니다.`);
    if (!cmd.rollback) {
      out(`커밋 ${sha.slice(0, 10)} 의 파일 ${files.length}개를 보냅니다. 보내지 않는 것: ${EXCLUDED.join(', ')} 과 커밋되지 않은 파일. 원격의 ${KEPT_ON_TARGET.join(', ')} 는 건드리지 않습니다.`);
    }
    plan.forEach((s, i) => {
      out(`\n[${i + 1}/${plan.length}] ${s.title}`);
      if (s.pipesTar) out(`  이 컴퓨터: git -C ${shq(deps.repoRoot)} archive --format=tar HEAD ${archivePathspecs().map(shq).join(' ')}  |  (아래 ssh 의 입력으로)`);
      out(`  이 컴퓨터: ${ssh} -o BatchMode=yes -o ConnectTimeout=10 ${cmd.host} "sh -c '<아래 스크립트>'"`);
      out('  원격 스크립트:');
      for (const l of s.script.split('\n')) if (l !== '') out(`    | ${l}`);
    });
    return EXIT.OK;
  }

  out(cmd.rollback ? `되돌리기: ${cmd.host}:${cmd.dir}` : `올리기: 커밋 ${sha.slice(0, 10)} (파일 ${files.length}개) -> ${cmd.host}:${cmd.dir}`);
  /** @type {string[]} */
  const lastLines = [];
  const show = (/** @type {string} */ line) => {
    out(line);
    lastLines.push(line);
  };
  let n = 0;
  for (const s of plan) {
    n += 1;
    if (deps.skip?.has(s.id)) {
      out(`[${n}/${plan.length}] ${s.title} — 건너뜀`);
      continue;
    }
    out(`[${n}/${plan.length}] ${s.title}`);
    const code = await runRemote({ ssh, host: cmd.host, script: s.script, archive: s.pipesTar ? { root: deps.repoRoot } : null, out: show });
    if (code !== 0) {
      err(`실패: "${s.title}" 단계 (종료 코드 ${code}${code === 255 ? ', 접속 실패' : ''}). ${s.onFail}`);
      err(`서비스 상태 보기: ssh ${cmd.host} ${shq(`${cmd.dir.replace(/\/+$/, '')}/scripts/service status`)}`);
      return EXIT.FAIL;
    }
  }
  out(cmd.rollback ? '이전 버전으로 되돌렸습니다.' : `올렸습니다: 커밋 ${sha.slice(0, 10)}. 문제가 생기면 'scripts/deploy --rollback --host ${cmd.host}' 로 직전 버전으로 되돌릴 수 있습니다.`);
  return EXIT.OK;
}

