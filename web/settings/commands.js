// What a read-only screen tells the owner to do instead (spec 9, 10.2): copyable command lines for the
// Mac Studio, and opening this screen on the Mac Studio itself. Pure: no DOM.
//
// Only commands of spec 10.2 appear here (`fleet-dash device add|remove`, `fleet-dash settings set`), plus
// `ssh <name>` for a device whose host key is not known yet (spec 3.2) and the SSH tunnel of spec 9 (`ssh -L`).

import { RULES } from './constants.js';

export const DEFAULT_PORT = 4780;

/**
 * The address that opens this screen on the Mac Studio itself: the loopback entry of the state's `urls`.
 * @param {unknown} urls
 * @returns {{url:string, port:number}}
 */
export function loopbackAddress(urls) {
  for (const u of Array.isArray(urls) ? urls : []) {
    if (typeof u !== 'string') continue;
    try {
      const p = new URL(u);
      if (p.protocol === 'http:' && (p.hostname === '127.0.0.1' || p.hostname === 'localhost' || p.hostname === '[::1]')) {
        const port = Number(p.port) || 80;
        return { url: `http://127.0.0.1:${port}/`, port };
      }
    } catch {
      // not an address: skip it
    }
  }
  return { url: `http://127.0.0.1:${DEFAULT_PORT}/`, port: DEFAULT_PORT };
}

/**
 * @typedef {{label:string, text:string}} CopyLine
 * @typedef {{id:string, title:string, steps:string[], lines:CopyLine[], notes:string[]}} GuidanceOption
 */

/**
 * The notice of a screen that may not change anything.
 * @param {{urls?: unknown}} [input]
 * @returns {{headline:string, reason:string, options: GuidanceOption[]}}
 */
export function readOnlyGuidance(input = {}) {
  const { url, port } = loopbackAddress(input.urls);
  const ruleExample = RULES[0];
  return {
    headline: '이 화면에서는 보기만 할 수 있습니다',
    reason: '기기를 더하고 빼는 일, 이름·색·순서, 경고 기준, 보관 기간은 대시보드 본체가 있는 맥 스튜디오에서만 바꿀 수 있습니다.',
    options: [
      {
        id: 'open-on-hub',
        title: '맥 스튜디오에서 이 화면을 엽니다',
        steps: ['맥 스튜디오의 브라우저에서 아래 주소를 엽니다.', '위쪽의 설정 버튼을 누르면 바꿀 수 있는 화면이 열립니다.'],
        lines: [{ label: '맥 스튜디오에서 여는 주소', text: url }],
        notes: [],
      },
      {
        id: 'commands',
        title: '맥 스튜디오의 터미널에서 명령으로 바꿉니다',
        steps: ['아래 한 줄을 맥 스튜디오의 터미널에 붙여 넣고 실행합니다. 꺾쇠(< >) 안과 숫자는 바꿔 씁니다.'],
        lines: [
          { label: '기기 추가', text: 'fleet-dash device add <접속 이름>' },
          { label: '기기 삭제', text: 'fleet-dash device remove <접속 이름>' },
          { label: '보관 기간(일)', text: 'fleet-dash settings set retentionDays 60' },
          { label: `${ruleExample.title} 기준`, text: `fleet-dash settings set rule.${ruleExample.id}.threshold 80` },
          { label: `${ruleExample.title} 지속 시간(초)`, text: `fleet-dash settings set rule.${ruleExample.id}.sustainSec 30` },
        ],
        notes: [
          `경고 규칙 이름: ${RULES.map((r) => r.id).join(', ')}. 기준값은 .threshold, 지속 시간은 .sustainSec 로 끝납니다.`,
          '보관 기간을 줄이는 명령은 지워질 범위를 보여 주고 멈춥니다. 내용을 확인한 뒤 같은 명령 끝에 --yes 를 붙여 다시 실행해야 실제로 바뀝니다.',
        ],
      },
      {
        id: 'tunnel',
        title: '다른 기기에서 SSH 터널로 엽니다',
        steps: [
          '이 기기의 터미널에서 아래 명령을 실행해 둔 채로 둡니다.',
          `그 상태에서 이 기기의 브라우저로 http://127.0.0.1:${port}/ 를 열면 맥 스튜디오에서 연 것과 같게 바꿀 수 있습니다.`,
        ],
        lines: [{ label: 'SSH 터널', text: `ssh -L ${port}:127.0.0.1:${port} <맥 스튜디오 접속 이름>` }],
        notes: [],
      },
    ],
  };
}

/**
 * Spec 3.2: an unknown host key is confirmed once by hand from the Mac Studio.
 * @param {string} deviceId
 */
export function hostKeyCommand(deviceId) {
  return `ssh ${deviceId}`;
}
