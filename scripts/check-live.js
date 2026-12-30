// `npm run check:live` - the live check against the owner's real computers (spec 12 item 2).
//
//   node scripts/check-live.js [--seconds N] [--out FILE] [--self ID]
//
// Starts a hub in this process on a temporary folder (loopback only, a free port), lets it measure the six
// default devices through the real ssh for `--seconds` (default 90), prints a plain-Korean verdict table
// and writes the same data as JSON to `--out`. Exit status 0 only when every reachable device met its
// expectations, the unreachable one was reported unreachable, and nothing was left on the devices.
// Read-only on every device; on the Macs the helper is installed into ~/.fleet-dash/ (that is the point).

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProbes } from './check-live/probes.js';
import { renderReport } from './check-live/render.js';
import { runCheck } from './check-live/run.js';

export const USAGE = [
  '사용법: npm run check:live -- [--seconds 초] [--out 파일] [--self 기기이름]',
  '  --seconds  기기를 지켜보는 시간 (기본 90초)',
  '  --out      결과를 JSON으로 저장할 파일 (기본: 임시 폴더의 fleet-dash-check-live-<시각>.json)',
  '  --self     이 컴퓨터를 가리키는 기기 이름 (기본 m03)',
].join('\n');

/**
 * @param {readonly string[]} argv
 * @returns {{seconds: number, out: string, selfDeviceId: string, help: boolean}}
 * @throws {Error} a Korean message for a bad option
 */
export function parseArgs(argv) {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const o = { seconds: 90, out: join(tmpdir(), `fleet-dash-check-live-${stamp}.json`), selfDeviceId: 'm03', help: false };
  const args = [...argv];
  while (args.length > 0) {
    const raw = /** @type {string} */ (args.shift());
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const name = eq > 0 ? raw.slice(0, eq) : raw;
    const take = () => {
      const v = eq > 0 ? raw.slice(eq + 1) : args.shift();
      if (v === undefined) throw new Error(`${name} 뒤에 값이 필요합니다.`);
      return v;
    };
    switch (name) {
      case '--help': case '-h': o.help = true; break;
      case '--seconds': {
        const v = take();
        if (!/^\d{1,4}$/.test(v) || Number(v) < 5) throw new Error(`--seconds 값이 올바르지 않습니다: ${v.slice(0, 20)} (5 이상의 정수)`);
        o.seconds = Number(v);
        break;
      }
      case '--out': o.out = resolve(take()); break;
      case '--self': {
        const v = take();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) throw new Error(`--self 값이 기기 이름 규칙에 맞지 않습니다: ${v.slice(0, 40)}`);
        o.selfDeviceId = v;
        break;
      }
      default: throw new Error(`알 수 없는 옵션입니다: ${raw.slice(0, 40)}`);
    }
  }
  return o;
}

/**
 * @param {readonly string[]} argv
 * @returns {Promise<number>} the exit status
 */
export async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n${USAGE}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  process.stdout.write(`실기기 점검을 시작합니다 (관찰 ${args.seconds}초, 결과 파일: ${args.out}).\n`);
  /** @type {any} */
  let result;
  try {
    result = await runCheck({
      seconds: args.seconds,
      selfDeviceId: args.selfDeviceId,
      probes: createProbes({ selfDeviceId: args.selfDeviceId }),
      log: (line) => process.stdout.write(`${line}\n`),
    });
  } catch (error) {
    process.stderr.write(`점검을 끝내지 못했습니다: ${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
    return 1;
  }
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`\n${renderReport(result)}\n\n결과 파일: ${args.out}\n`);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exit(code); }, (error) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
    process.exit(1);
  });
}
