// The view-model of the settings screen: everything the screen draws, computed from the store state.
// Pure: no DOM, no network, no clock (the caller passes `now`).
//
// THE READ-ONLY SWITCH is `readOnly` below, and nothing else decides it. A screen that is not on the hub
// machine (`state.isHubLocal !== true`), or that the hub refused with `hub_only`, gets `controls: null`
// on every device row, `add: null`, and rules/retention with `editable: false`. The view draws a change
// control only where the model carries one, so removing the switch makes the model tests fail.

import { DEVICE_STATUS } from '../app/contract.js';
import { formatAgo } from '../app/format.js';
import { readOnlyGuidance, hostKeyCommand } from './commands.js';
import { RETENTION_MAX, RETENTION_MIN, RULES, SSD_STEPS } from './constants.js';

export const KIND_LABELS = Object.freeze({
  mac: '맥',
  windows: '윈도우',
  unsupported: '지원하지 않는 종류',
  unknown: '아직 모름',
});

export const HELPER_LABELS = Object.freeze({
  not_needed: '필요 없음',
  pending: '설치 대기 중',
  installed: '설치됨',
  failed: '설치 실패',
});

export const SELF_REMOVE_REASON = '이 기기는 대시보드 본체가 돌아가는 컴퓨터 자신이라 삭제할 수 없습니다.';

/**
 * Host-key and login guidance of a device whose status is `auth_failed` (spec 3.2).
 * @param {string} deviceId @param {string|null} reason
 * @returns {{title:string, text:string, command:string|null}}
 */
export function authGuidance(deviceId, reason) {
  switch (reason) {
    case 'host_key_unknown':
      return {
        title: '처음 보는 기기라 확인이 필요합니다',
        text: '맥 스튜디오에서 이 기기에 한 번 직접 접속해 확인해 주세요. 아래 한 줄을 맥 스튜디오의 터미널에서 실행하고, 물어보면 yes 를 입력합니다. 그 뒤에는 대시보드가 스스로 다시 연결합니다.',
        command: hostKeyCommand(deviceId),
      };
    case 'host_key_changed':
      return {
        title: '기기의 신원 정보가 이전과 달라졌습니다',
        text: '이 이름의 컴퓨터가 새로 설치되었거나 다른 컴퓨터로 바뀐 것이 아닌지 먼저 확인해 주세요. 의도한 변경이라면 맥 스튜디오에서 이 기기에 직접 접속해 새 신원을 확인해야 합니다.',
        command: null,
      };
    case 'key_rejected':
      return {
        title: '접속 열쇠가 거부되었습니다',
        text: '기기는 응답하지만 로그인을 받아 주지 않습니다. 맥 스튜디오의 SSH 열쇠가 이 기기에 등록되어 있는지 확인해 주세요. 고쳐지면 대시보드가 스스로 다시 연결합니다.',
        command: null,
      };
    default:
      return {
        title: '접속이 거부되었습니다',
        text: '기기는 응답하지만 로그인을 받아 주지 않습니다. 맥 스튜디오에서 이 기기에 직접 접속해 보고 이유를 확인해 주세요. 고쳐지면 대시보드가 스스로 다시 연결합니다.',
        command: null,
      };
  }
}

/**
 * What a removal does, in plain words, for the confirmation (spec 3.4).
 * @param {{kind:string, status:string, helper?:{state?:string}|null}} device
 * @param {number} retentionDays
 * @returns {string[]}
 */
export function removalConsequences(device, retentionDays) {
  const lines = [
    '측정이 멈추고, 화면에서 바로 사라집니다.',
    `지금까지의 기록은 지우지 않고 보관 기간(${retentionDays}일)이 지나면서 저절로 없어집니다. 그 전에 같은 이름으로 다시 추가하면 이름·색·기록이 그대로 돌아옵니다.`,
  ];
  if (device.kind === 'mac') {
    lines.push(device.status === 'online'
      ? '지금 연결되어 있어서, 이 맥에 설치된 보조 프로그램 파일(~/.fleet-dash 폴더)을 함께 지웁니다.'
      : '지금은 이 맥에 연결할 수 없어 보조 프로그램 파일을 바로 지우지 못합니다. 파일이 남아 있다고 기록해 두고, 나중에 전체 지우기 명령이 처리합니다.');
  } else if (device.kind === 'windows') {
    lines.push('이 기기에는 설치된 파일이 없어서 기기 쪽은 건드리지 않습니다.');
  }
  return lines;
}

/** @param {number} sec @returns {string} `30초`, `1분`, `1분 30초`, `2시간` */
export function formatSustain(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}초`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}시간`);
  if (m > 0) parts.push(`${m}분`);
  if (r > 0) parts.push(`${r}초`);
  return parts.join(' ');
}

const SSD_JOSA = Object.freeze({ 0: '이', 1: '가', 2: '이' });

/**
 * One sentence that says what a rule does with the given numbers.
 * @param {typeof RULES[number]} meta @param {{threshold:number, sustainSec:number}} values
 */
export function describeRule(meta, values) {
  const { threshold, sustainSec } = values;
  const immediately = sustainSec === 0;
  if (meta.id === 'ssd-health') {
    const step = Object.hasOwn(SSD_STEPS, threshold) ? SSD_STEPS[/** @type {0|1|2} */ (threshold)] : String(threshold);
    const josa = Object.hasOwn(SSD_JOSA, threshold) ? SSD_JOSA[/** @type {0|1|2} */ (threshold)] : '이(가)';
    return immediately
      ? `${meta.watch} ‘${step}’${josa} 아니게 되면 바로 경고합니다.`
      : `${meta.watch} ‘${step}’${josa} 아닌 상태가 ${formatSustain(sustainSec)} 동안 이어지면 경고합니다.`;
  }
  const value = `${threshold}${meta.unit}`;
  return immediately
    ? `${meta.watch} ${value} 이상이 되면 바로 경고합니다.`
    : `${meta.watch} ${value} 이상인 상태가 ${formatSustain(sustainSec)} 동안 이어지면 경고합니다.`;
}

/** @param {string} url @returns {boolean} */
function isLoopbackUrl(url) {
  try {
    const h = new URL(url).hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
  } catch {
    return false;
  }
}

/**
 * @typedef {{status:'idle'|'loading'|'ready'|'error', names:Array<{name:string, removed:boolean}>}} HostNamesState
 * @typedef {{now?:number, hostNames?:HostNamesState, urls?:string[], forcedReadOnly?:boolean}} ModelExtras
 */

/**
 * @param {import('../app/store.js').AppState} state
 * @param {ModelExtras} [extras]
 */
export function buildSettingsModel(state, extras = {}) {
  const now = extras.now ?? state.hubNow ?? 0;
  // ---- the one switch: only the hub machine may change anything (spec 9)
  const readOnly = state.isHubLocal !== true || extras.forcedReadOnly === true;
  const retentionDays = state.settings?.retentionDays ?? 30;

  const sorted = [...state.devices].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const devices = sorted.map((d, index) => {
    const status = Object.hasOwn(DEVICE_STATUS, d.status) ? d.status : 'connecting';
    const reasonCode = status === 'auth_failed' ? (d.statusReason ?? null) : null;
    const guidance = status === 'auth_failed' ? authGuidance(d.id, reasonCode) : null;
    const neverConnected = d.series == null && d.lastSeenAt == null;
    let lastResponse;
    if (status === 'online') lastResponse = '지금 응답 중';
    else if (typeof d.lastSeenAt === 'number') lastResponse = formatAgo(now - d.lastSeenAt);
    else lastResponse = neverConnected ? '아직 연결된 적 없음' : '응답 기록 없음';
    const helperState = d.helper?.state && Object.hasOwn(HELPER_LABELS, d.helper.state) ? d.helper.state : 'pending';
    const helper = {
      state: helperState,
      label: HELPER_LABELS[/** @type {keyof typeof HELPER_LABELS} */ (helperState)],
      reason: helperState === 'failed' ? (d.helper?.reason ?? null) : null,
      leftover: d.helper?.leftover === true,
    };
    const local = d.local === true;
    /** @type {null|{rename:true, color:true, move:{up:boolean, down:boolean}, remove:{available:boolean, reason:string|null}, reinstall:boolean}} */
    const controls = readOnly ? null : {
      rename: true,
      color: true,
      move: { up: index > 0, down: index < sorted.length - 1 },
      remove: local ? { available: false, reason: SELF_REMOVE_REASON } : { available: true, reason: null },
      reinstall: d.kind === 'mac',
    };
    return {
      id: d.id,
      displayName: d.displayName,
      color: d.color,
      order: d.order ?? index,
      position: index + 1,
      total: sorted.length,
      local,
      kind: d.kind,
      kindLabel: KIND_LABELS[/** @type {keyof typeof KIND_LABELS} */ (d.kind)] ?? KIND_LABELS.unknown,
      status,
      statusLabel: DEVICE_STATUS[/** @type {keyof typeof DEVICE_STATUS} */ (status)],
      away: status !== 'online',
      bad: status === 'auth_failed',
      reasonCode,
      guidance,
      lastResponse,
      helper,
      removeInfo: removalConsequences({ kind: d.kind, status, helper: d.helper }, retentionDays),
      controls,
    };
  });

  const savedRules = Array.isArray(state.settings?.warningRules) ? state.settings.warningRules : [];
  const rules = RULES.map((meta) => {
    const saved = savedRules.find((r) => r?.id === meta.id);
    const known = saved && Number.isFinite(saved.threshold) && Number.isFinite(saved.sustainSec);
    const current = known ? { threshold: saved.threshold, sustainSec: saved.sustainSec } : null;
    return {
      id: meta.id,
      title: meta.title,
      unit: meta.unit,
      min: meta.min,
      max: meta.max,
      integer: meta.integer,
      defaults: { threshold: meta.threshold, sustainSec: meta.sustainSec },
      current,
      isDefault: current !== null && current.threshold === meta.threshold && current.sustainSec === meta.sustainSec,
      summary: current ? describeRule(meta, current) : null,
      editable: !readOnly && current !== null,
    };
  });

  const hostNames = extras.hostNames ?? { status: 'idle', names: [] };
  const add = readOnly ? null : {
    status: hostNames.status,
    names: hostNames.names.map((n) => ({ name: n.name, removed: n.removed === true })),
    empty: hostNames.status === 'ready' && hostNames.names.length === 0,
  };

  const urls = (extras.urls ?? []).filter((u) => typeof u === 'string');
  const addresses = [...urls].sort((a, b) => Number(isLoopbackUrl(b)) - Number(isLoopbackUrl(a)))
    .map((url) => ({ url, loopback: isLoopbackUrl(url) }));

  return {
    loaded: state.loaded === true,
    readOnly,
    notice: readOnly ? readOnlyGuidance({ urls }) : null,
    devices,
    add,
    rules,
    retention: { days: retentionDays, min: RETENTION_MIN, max: RETENTION_MAX, editable: !readOnly },
    addresses,
  };
}
