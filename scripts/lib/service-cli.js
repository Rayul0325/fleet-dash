// Command line of `scripts/service` (started by the sh entry file with node on a known path).

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT, createService } from './service.js';

export const USAGE = [
  '사용법: scripts/service <install|start|stop|restart|status|remove>',
  '  install   로그인 서비스로 등록하고 시작합니다 (여러 번 실행해도 됩니다)',
  '  start     멈춰 있으면 시작합니다',
  '  stop      멈춥니다 (start 로 다시 시작)',
  '  restart   다시 시작합니다',
  '  status    상태를 보여 줍니다. 종료 코드 0 = 실행 중이고 응답함, 1 = 등록 안 됨, 3 = 멈춰 있음, 4 = 응답 없음, 5 = 포트가 다름',
  '            status --wait 초   응답할 때까지 그 시간만큼 기다립니다',
  '  remove    서비스 등록을 풀고 설정 파일을 지웁니다 (기록·로그는 그대로)',
  '환경 변수: FLEET_DASH_LABEL (서비스 이름, 기본 com.rayul.fleet-dash), FLEET_DASH_PORT (포트, 기본 4780),',
  '           FLEET_DASH_HUB_ARGS (본체에 줄 옵션: --dev --data-dir 폴더 --self 이름), FLEET_DASH_NODE (node 경로)',
].join('\n');

/**
 * @param {string[]} argv
 * @returns {{verb: string, wait: number}|{error: string}}
 */
export function parseCommand(argv) {
  const [verb, ...rest] = argv;
  if (verb === undefined) return { error: '무엇을 할지 알려 주세요.' };
  if (!['install', 'start', 'stop', 'restart', 'status', 'remove'].includes(verb)) return { error: `알 수 없는 명령입니다: ${verb.slice(0, 40)}` };
  let wait = 0;
  while (rest.length > 0) {
    const a = /** @type {string} */ (rest.shift());
    if (verb === 'status' && a === '--wait') {
      const v = rest.shift();
      if (v === undefined || !/^\d{1,4}$/.test(v)) return { error: '--wait 뒤에는 초(0~9999)를 적어 주세요.' };
      wait = Number(v);
    } else {
      return { error: `${verb} 에서 쓸 수 없는 값입니다: ${a.slice(0, 40)}` };
    }
  }
  return { verb, wait };
}

/** @type {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} */
function runCommand(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof /** @type {any} */ (error).code === 'number' ? /** @type {any} */ (error).code : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * @param {string[]} argv
 * @param {Partial<import('./service.js').ServiceDeps>} [overrides]
 * @returns {Promise<number>}
 */
export async function main(argv, overrides = {}) {
  const cmd = parseCommand(argv);
  const err = overrides.err ?? ((t) => process.stderr.write(t));
  if ('error' in cmd) {
    err(`${cmd.error}\n${USAGE}\n`);
    return EXIT.USAGE;
  }
  if (process.platform !== 'darwin' && overrides.run === undefined) {
    err('이 명령은 맥(launchd)에서만 쓸 수 있습니다.\n');
    return EXIT.FAIL;
  }
  let svc;
  try {
    svc = createService({
      env: process.env,
      repoRoot: join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
      nodePath: process.env.FLEET_DASH_NODE_PATH || process.execPath,
      home: process.env.HOME || homedir(),
      uid: process.getuid?.() ?? 0,
      run: runCommand,
      out: (t) => process.stdout.write(t),
      err,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      fetch: globalThis.fetch,
      ...overrides,
    });
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.USAGE;
  }
  try {
    if (cmd.verb === 'status') return await svc.status({ wait: cmd.wait });
    return await svc[/** @type {'install'|'start'|'stop'|'restart'|'remove'} */ (cmd.verb)]();
  } catch (e) {
    err(`예상하지 못한 문제: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT.FAIL;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
