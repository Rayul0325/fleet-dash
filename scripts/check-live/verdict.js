// The verdict for one device: what the hub saw (observation), what the hub says the device is (state),
// what spec 5.2 expects (expectations.js). Pure: no network, no clock.
//
// Every check carries a severity. `fail` checks decide the exit status of the live check; `note` checks
// are reported and never fail it (the collector's CPU cost, which the spec calls a target).

import {
  COLLECTOR_COST_TARGET_PCT,
  OWNER_DEVICES,
  ONLINE_LIMIT_MS,
  PERSISTENT_FAIL_MIN_COUNT,
  PERSISTENT_FAIL_RATIO,
  SAMPLE_INTERVAL_MAX_AVG_MS,
  UNREACHABLE_LIMIT_MS,
  evaluateSeries,
  helperGroups,
  judgeSpecCard,
} from './expectations.js';
import { intervalStats } from './observer.js';

/** @param {any} cost @returns {string} the biggest shares, e.g. " (perl 1.2%, iostat 0.8%)" */
function costBreakdown(cost) {
  const parts = Object.entries(cost.byProcessPct ?? {})
    .filter(([, v]) => v >= 0.05)
    .sort((x, y) => y[1] - x[1])
    .slice(0, 4)
    .map(([k, v]) => `${k} ${v.toFixed(2)}%`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/**
 * @typedef {{id: string, label: string, ok: boolean, severity: 'fail'|'note', detail: string}} Check
 * @typedef {object} DeviceVerdict
 * @property {string} id
 * @property {string} owner  the owner's description of the machine, or ''
 * @property {string|null} expectedKind
 * @property {boolean} mayBeDown
 * @property {string} finalStatus
 * @property {string|null} statusReason
 * @property {string|null} kind
 * @property {number|null} onlineAtMs  ms from the hub start to the first `online`
 * @property {number|null} unreachableAtMs  ms from the hub start to the first `unreachable`
 * @property {Array<{atMs: number, status: string, statusReason: string|null}>} timeline
 * @property {{count: number, avgMs: number|null, minMs: number|null, maxMs: number|null}} samples
 * @property {string[]} series
 * @property {Record<string, boolean>} conditions
 * @property {string[]} missing @property {string[]} unexpected @property {string[]} excludedBySpec @property {string[]} optionalAbsent
 * @property {string[]} announcedNeverDelivered
 * @property {{names: Record<string, number>, persistent: string[]}} failedReads
 * @property {{state: string, reason: string|null, delivered: Record<string, Array<{name: string, last: number|null}>>}|null} helper
 * @property {{arrived: number, namesOnly: boolean, issues: string[], sample: {cpu: any[], ram: any[], gpu: any[]|null}|null}} procs
 * @property {{values: Record<string, unknown>|null, unknown: string[], requiredUnknown: string[]}} spec
 * @property {any} diag  the connection manager's own counters (sessions, bad lines, ...)
 * @property {any} cost
 * @property {Check[]} checks
 * @property {boolean} pass
 */

/** @param {number|null} ms */
const seconds = (ms) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)}초`);

/**
 * @param {object} input
 * @param {string} input.id
 * @param {import('./observer.js').DeviceObservation|undefined} input.obs
 * @param {any} input.state  the device record of GET /api/state (null when the hub does not list it)
 * @param {any} [input.diag]  the manager's snapshot entry for the device
 * @param {any} [input.cost]  the collector cost measurement (Macs)
 * @param {{onlineLimitMs?: number, unreachableLimitMs?: number, intervalMaxAvgMs?: number}} [input.limits]
 * @returns {DeviceVerdict}
 */
export function judgeDevice(input) {
  const { id, state } = input;
  const obs = input.obs ?? { id, statuses: [], firstOnlineAtMs: null, sampleTimes: [], delivered: {}, failed: {}, last: {}, procs: { count: 0, lastRows: null, keyProblems: [], nameProblems: [] } };
  const onlineLimit = input.limits?.onlineLimitMs ?? ONLINE_LIMIT_MS;
  const unreachableLimit = input.limits?.unreachableLimitMs ?? UNREACHABLE_LIMIT_MS;
  const intervalMax = input.limits?.intervalMaxAvgMs ?? SAMPLE_INTERVAL_MAX_AVG_MS;
  const owner = Object.hasOwn(OWNER_DEVICES, id) ? OWNER_DEVICES[id] : null;
  const mayBeDown = owner?.mayBeDown === true;

  /** @type {Check[]} */
  const checks = [];
  const add = (cid, label, ok, detail, severity = 'fail') => checks.push({ id: cid, label, ok, severity, detail });

  const finalStatus = state?.status ?? 'unknown';
  const statusReason = state?.statusReason ?? null;
  const kind = state?.kind ?? null;
  const firstUnreachable = obs.statuses.find((s) => s.status === 'unreachable');
  const reachedOnline = obs.firstOnlineAtMs !== null;
  const series = Array.isArray(state?.series) ? state.series : [];
  const stats = intervalStats(obs.sampleTimes);

  /** @type {DeviceVerdict} */
  const v = {
    id,
    owner: owner?.note ?? '',
    expectedKind: owner?.kind ?? null,
    mayBeDown,
    finalStatus,
    statusReason,
    kind,
    onlineAtMs: obs.firstOnlineAtMs,
    unreachableAtMs: firstUnreachable?.atMs ?? null,
    timeline: obs.statuses,
    samples: { count: stats.count, avgMs: stats.avgMs, minMs: stats.minMs, maxMs: stats.maxMs },
    series,
    conditions: {},
    missing: [], unexpected: [], excludedBySpec: [], optionalAbsent: [],
    announcedNeverDelivered: [],
    failedReads: { names: { ...obs.failed }, persistent: [] },
    helper: null,
    procs: { arrived: obs.procs.count, namesOnly: true, issues: [], sample: obs.procs.lastRows },
    spec: { values: state?.spec ?? null, unknown: [], requiredUnknown: [] },
    diag: input.diag ?? null,
    cost: input.cost ?? null,
    checks,
    pass: false,
  };

  if (state === null || state === undefined) {
    add('listed', '기기 목록에 있음', false, '본체의 기기 목록에 이 기기가 없습니다.');
    v.pass = false;
    return v;
  }

  // ---------------------------------------------------------------- a device that never came online
  if (!reachedOnline) {
    if (finalStatus === 'unreachable') {
      const within = v.unreachableAtMs !== null && v.unreachableAtMs <= unreachableLimit;
      if (mayBeDown) {
        add('unreachable', '응답 없음으로 잡힘', within, within ? `${seconds(v.unreachableAtMs)} 만에 '응답 없음'으로 잡혔습니다 (응답하지 않는 기기로 알려져 있음).` : `'응답 없음'으로 잡히는 데 ${seconds(v.unreachableAtMs)} 걸렸습니다 (한도 ${seconds(unreachableLimit)}).`);
      } else {
        add('online', `${seconds(onlineLimit)} 안에 연결됨`, false, `연결되지 않았습니다: 마지막 상태 '응답 없음'${v.diag?.detail ? ` (${String(v.diag.detail).slice(0, 160)})` : ''}.`);
      }
    } else if (finalStatus === 'auth_failed') {
      add('online', `${seconds(onlineLimit)} 안에 연결됨`, false, `접속이 거부되었습니다: ${statusReason ?? '이유 없음'}${v.diag?.detail ? ` (${String(v.diag.detail).slice(0, 160)})` : ''}.`);
    } else {
      add('online', `${seconds(onlineLimit)} 안에 연결됨`, false, `연결되지 않았습니다: 마지막 상태 '${finalStatus}'.`);
    }
    v.pass = checks.every((c) => c.ok || c.severity === 'note');
    return v;
  }

  // ---------------------------------------------------------------- online: the full set
  const t = v.onlineAtMs ?? 0;
  add('online', `${seconds(onlineLimit)} 안에 연결됨`, t <= onlineLimit, `${seconds(t)} 만에 연결됨 (한도 ${seconds(onlineLimit)}).`);
  // by order, not by time: "connecting" and "online" can carry the same millisecond when a device answers at once
  const firstOnline = obs.statuses.findIndex((s) => s.status === 'online');
  const offAfter = firstOnline < 0 ? [] : obs.statuses.slice(firstOnline + 1).filter((s) => s.status !== 'online');
  add('stayed-online', '관찰 내내 연결 유지', offAfter.length === 0 && finalStatus === 'online',
    offAfter.length === 0 && finalStatus === 'online' ? '연결이 끊긴 적 없음.' : `연결이 바뀐 기록: ${offAfter.map((s) => `${seconds(s.atMs)} ${s.status}`).join(', ') || finalStatus}.`);
  if (v.expectedKind) add('kind', '기기 종류', kind === v.expectedKind, `보고된 종류 '${kind}', 기대 '${v.expectedKind}'.`);

  const ev = evaluateSeries({ kind: kind ?? 'unsupported', spec: state.spec, helperState: state.helper?.state ?? null, series });
  v.conditions = ev.conditions;
  v.missing = ev.missing;
  v.unexpected = ev.unexpected;
  v.excludedBySpec = ev.excludedBySpec;
  v.optionalAbsent = ev.optionalAbsent;
  add('series-missing', '기대하는 값 이름이 모두 있음', ev.missing.length === 0, ev.missing.length === 0 ? '빠진 값 이름 없음.' : `빠진 값 이름: ${ev.missing.join(', ')}.`);
  add('series-unexpected', '기대하지 않은 값 이름이 없음', ev.unexpected.length === 0,
    ev.unexpected.length === 0 ? '기대 밖 값 이름 없음.' : `기대 밖 값 이름: ${ev.unexpected.join(', ')}${ev.excludedBySpec.length > 0 ? ' (그중 명세가 이 기종에 없다고 한 것: ' + ev.excludedBySpec.join(', ') + ')' : ''}.`);

  v.announcedNeverDelivered = series.filter((n) => !Object.hasOwn(obs.delivered, n));
  add('delivered', '알린 값이 실제로 들어옴', v.announcedNeverDelivered.length === 0,
    v.announcedNeverDelivered.length === 0 ? '알린 값 전부 숫자가 한 번 이상 들어옴.' : `알렸지만 한 번도 숫자가 오지 않은 값: ${v.announcedNeverDelivered.join(', ')}.`);

  const rounds = stats.count;
  v.failedReads.persistent = Object.entries(obs.failed)
    .filter(([, n]) => n >= PERSISTENT_FAIL_MIN_COUNT && rounds > 0 && n / rounds > PERSISTENT_FAIL_RATIO)
    .map(([name]) => name);
  const failedNames = Object.keys(obs.failed);
  add('failed-reads', '읽기 실패가 계속되지 않음', v.failedReads.persistent.length === 0,
    failedNames.length === 0 ? '읽기 실패 없음.'
      : `${v.failedReads.persistent.length === 0 ? '가끔 실패' : '계속 실패'}: ${failedNames.map((n) => `${n} ${obs.failed[n]}/${rounds}회`).slice(0, 12).join(', ')}${failedNames.length > 12 ? ' ...' : ''}.`);

  add('samples', `측정값이 약 2초마다 들어옴 (평균 ${seconds(intervalMax)} 이하)`,
    stats.count >= 5 && stats.avgMs !== null && stats.avgMs <= intervalMax,
    `${stats.count}번, 간격 평균 ${stats.avgMs === null ? '-' : seconds(stats.avgMs)} / 최소 ${seconds(stats.minMs)} / 최대 ${seconds(stats.maxMs)}.`);

  if (v.diag) {
    add('clean-lines', '형식에 안 맞아 버려진 줄이 없음', (v.diag.badLines ?? 0) === 0 && (v.diag.unlisted ?? 0) === 0,
      `버린 줄 ${v.diag.badLines ?? 0}개, 알리지 않은 이름으로 온 값 ${v.diag.unlisted ?? 0}개, 접속 ${v.diag.sessions ?? '?'}번.`);
  }

  const procProblems = [...obs.procs.keyProblems.map((k) => `허용되지 않은 필드 '${k}'`), ...obs.procs.nameProblems];
  v.procs.namesOnly = procProblems.length === 0;
  v.procs.issues = procProblems;
  add('procs', '프로그램 목록이 오고 이름만 담김', obs.procs.count > 0 && procProblems.length === 0,
    obs.procs.count === 0 ? '프로그램 목록이 한 번도 오지 않았습니다.' : procProblems.length === 0 ? `${obs.procs.count}번 받음, 이름만 담김.` : `문제: ${procProblems.join('; ')}.`);

  const card = judgeSpecCard(state.spec);
  v.spec.unknown = card.unknown;
  v.spec.requiredUnknown = card.requiredUnknown;
  add('spec-card', '사양 카드의 기본 항목이 채워짐', card.requiredUnknown.length === 0,
    card.unknown.length === 0 ? '사양 카드 전부 채워짐.' : `알 수 없음: ${card.unknown.join(', ')}${card.requiredUnknown.length > 0 ? ` (기본 항목 ${card.requiredUnknown.join(', ')} 포함)` : ''}.`);

  if (kind === 'mac') {
    const helperState = state.helper?.state ?? 'unknown';
    add('helper', '보조 프로그램이 설치됨', helperState === 'installed', `보조 프로그램 상태 '${helperState}'${state.helper?.reason ? `: ${state.helper.reason}` : ''}.`);
    const groups = helperGroups(series);
    /** @type {Record<string, Array<{name: string, last: number|null}>>} */
    const delivered = {};
    for (const [group, list] of Object.entries(groups)) {
      delivered[group] = list.filter((n) => Object.hasOwn(obs.delivered, n)).map((n) => ({ name: n, last: Object.hasOwn(obs.last, n) ? obs.last[n] : null }));
    }
    v.helper = { state: helperState, reason: state.helper?.reason ?? null, delivered };
    if (ev.optionalAbsent.length > 0) add('optional-absent', '명세가 허용하는 없는 값', true, `이 맥이 내지 않는 값: ${ev.optionalAbsent.join(', ')} (명세 4.3: 읽히는 것만 냄).`, 'note');
    if (v.cost) {
      const pct = v.cost.steadyPct ?? v.cost.sincePct ?? null;
      if (pct === null) add('cost', `수집기 부담 (한 코어의 ${COLLECTOR_COST_TARGET_PCT}% 이하 목표)`, true, `재지 못했습니다: ${v.cost.error ?? '이유 모름'}.`, 'note');
      else add('cost', `수집기 부담 (한 코어의 ${COLLECTOR_COST_TARGET_PCT}% 이하 목표)`, pct <= COLLECTOR_COST_TARGET_PCT, `한 코어의 ${pct.toFixed(2)}%${pct > COLLECTOR_COST_TARGET_PCT ? ' - 목표 초과' : ''}${costBreakdown(v.cost)}.`, 'note');
    }
  }

  v.pass = checks.every((c) => c.ok || c.severity === 'note');
  return v;
}

/**
 * The overall verdict: every device passes, and the side checks (Windows nothing written, Mac folder only,
 * nothing left running) pass.
 * @param {DeviceVerdict[]} devices
 * @param {Array<{ok: boolean, severity?: string}>} sideChecks
 */
export function overallPass(devices, sideChecks) {
  return devices.every((d) => d.pass) && sideChecks.every((c) => c.ok || c.severity === 'note');
}
