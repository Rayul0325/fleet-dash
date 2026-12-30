// What the live check expects from a device (spec 5.2, "지금 확인된 기기별 기대치"), written once, as data.
//
// The rules read what the DEVICE says about itself (its kind, its spec card, whether the Mac helper is
// installed, and the value names it announced in `hello`). Where the spec says "when the machine has it"
// (battery, fans, an NVIDIA GPU), the condition is derived from the spec card, never from a device id.
//
// `evaluateSeries()` turns one announced `series` list into a verdict:
//   missing      expected value names that were not announced (a failure)
//   unexpected   announced names that spec 5.2 does not expect for that kind of machine (a failure)
//   optionalAbsent  values the spec allows a machine not to have (a note, never a failure)
//
// Nothing here talks to a device or to the hub; it is pure and table-tested.

import { parseSeriesName } from '../../hub/contract.js';

/** A device must reach `online` within this long after the hub started (spec 12 item 2). */
export const ONLINE_LIMIT_MS = 60_000;

/**
 * A device that does not answer must be reported `unreachable` within this long: one connection attempt
 * (ConnectTimeout 10 s) plus the kind probe's own timeout margin.
 */
export const UNREACHABLE_LIMIT_MS = 30_000;

/** Average gap between two `s` lines must stay near the 2 s interval of spec 4.2. */
export const SAMPLE_INTERVAL_MAX_AVG_MS = 3_000;

/** Collector cost target on a Mac, percent of one core (spec 4.1). Reported, never a reason to fail. */
export const COLLECTOR_COST_TARGET_PCT = 3;

/** A name that failed in more than this share of the rounds (and at least 3 times) is a persistent failure. */
export const PERSISTENT_FAIL_RATIO = 0.25;
export const PERSISTENT_FAIL_MIN_COUNT = 3;

/**
 * The six computers the owner has, by SSH connection name. `kind` is the owner's own statement of what the
 * machine is (used only as a sanity check next to what the device reports); `mayBeDown` marks the one that
 * currently does not answer. A name that is not in this table is simply judged by what it reports.
 * @type {Readonly<Record<string, {kind?: 'mac'|'windows', mayBeDown?: boolean, note: string}>>}
 */
export const OWNER_DEVICES = Object.freeze({
  m03: { kind: 'mac', note: 'MacBook Pro, Apple M5 Max (이 컴퓨터, 직접 측정)' },
  m01: { kind: 'mac', note: 'MacBook, Apple M1 Max' },
  m02: { kind: 'mac', note: 'Mac Studio, Apple M3 Ultra' },
  'win1': { kind: 'windows', note: 'Windows PC, RTX 4090' },
  'win3': { kind: 'windows', note: 'Windows 11 PC, RTX 5080' },
  'win2': { kind: 'windows', mayBeDown: true, note: 'Windows PC (지금은 응답하지 않음)' },
});

// ------------------------------------------------------------------ rules

/**
 * @typedef {object} Rule
 * @property {string} label  what a person reads when it is missing, e.g. `disk/<볼륨>/used`
 * @property {RegExp} re     which announced names satisfy it
 * @property {number} [min]  how many must match (default 1)
 * @property {boolean} [note]  an optional value worth a note when the machine does not have it
 */

const names = (...list) => list.map((n) => ({ label: n, re: new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`) }));
const noted = (rules) => rules.map((r) => ({ ...r, note: true }));

const COMMON_MAC = [
  ...names('cpu/total/usage', 'cpu/total/load1', 'gpu/0/usage', 'vram/0/used',
    'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/pressure',
    'disk/all/readRate', 'disk/all/writeRate', 'uptime/main/seconds'),
  { label: 'disk/<볼륨>/used', re: /^disk\/(?!all\/)[^/]+\/used$/ },
  { label: 'disk/<볼륨>/total', re: /^disk\/(?!all\/)[^/]+\/total$/ },
  { label: 'net/<인터페이스>/rxRate', re: /^net\/[^/]+\/rxRate$/ },
  { label: 'net/<인터페이스>/txRate', re: /^net\/[^/]+\/txRate$/ },
];

const COMMON_WINDOWS = [
  ...names('cpu/total/usage', 'ram/main/used', 'ram/main/total',
    'disk/all/readRate', 'disk/all/writeRate', 'uptime/main/seconds'),
  { label: 'disk/<드라이브>/used', re: /^disk\/(?!all\/)[^/]+\/used$/ },
  { label: 'disk/<드라이브>/total', re: /^disk\/(?!all\/)[^/]+\/total$/ },
  { label: 'net/<어댑터>/rxRate', re: /^net\/[^/]+\/rxRate$/ },
  { label: 'net/<어댑터>/txRate', re: /^net\/[^/]+\/txRate$/ },
];

const MAC_BATTERY = names('battery/main/percent', 'battery/main/charging', 'battery/main/health');

const NVIDIA_NAMES = names(
  'gpu/0/usage', 'gpu/0/temp', 'gpu/0/power', 'gpu/0/fan', 'vram/0/used', 'vram/0/total',
);

/** @param {Record<string, unknown>|null|undefined} spec */
export function hasNvidiaGpu(spec) {
  const gpus = Array.isArray(spec?.gpus) ? spec.gpus : [];
  return gpus.some((g) => typeof g?.name === 'string' && /nvidia|geforce|\brtx\b|\bgtx\b|quadro/i.test(g.name));
}

/** A Mac laptop has a battery; the spec card's model says "MacBook ...". @param {Record<string, unknown>|null|undefined} spec */
export function macHasBattery(spec) {
  return typeof spec?.model === 'string' && /macbook/i.test(spec.model);
}

/** Every Mac model that is not an Air has at least one fan. @param {Record<string, unknown>|null|undefined} spec */
export function macHasFans(spec) {
  return !(typeof spec?.model === 'string' && /macbook air/i.test(spec.model));
}

/** @param {unknown} cores */
const coreRule = (cores) => ({
  label: typeof cores === 'number' ? `cpu/core<n>/usage (${cores}개: 코어 수)` : 'cpu/core<n>/usage (1개 이상)',
  re: /^cpu\/core\d+\/usage$/,
  min: typeof cores === 'number' && cores > 0 ? cores : 1,
});

/**
 * Required rules and allowed (optional) patterns for one device.
 * @param {{kind: string, spec: Record<string, unknown>|null|undefined, helperInstalled: boolean}} ctx
 * @returns {{conditions: Record<string, boolean>, required: Rule[], optional: Rule[]}}
 */
export function rulesFor(ctx) {
  const { kind, spec, helperInstalled } = ctx;
  if (kind === 'mac') {
    const battery = macHasBattery(spec);
    const fans = macHasFans(spec);
    /** @type {Rule[]} */ const required = [...COMMON_MAC];
    /** @type {Rule[]} */ const optional = [];
    if (battery) required.push(...MAC_BATTERY); else optional.push(...MAC_BATTERY);
    if (helperInstalled) {
      required.push(coreRule(spec?.cores));
      if (fans) required.push({ label: 'fan/<n>/rpm (1개 이상)', re: /^fan\/\d+\/rpm$/ });
      else optional.push({ label: 'fan/<n>/rpm', re: /^fan\/\d+\/rpm$/ });
      required.push({ label: 'temp/<센서>/celsius (1개 이상)', re: /^temp\/[^/]+\/celsius$/ });
      required.push({ label: 'power/{system,cpu,gpu}/watts (1개 이상)', re: /^power\/(system|cpu|gpu)\/watts$/ });
      optional.push(...noted(names('power/system/watts', 'power/cpu/watts', 'power/gpu/watts')));
      optional.push(...noted([{ label: 'ssd/<디스크>/health', re: /^ssd\/[^/]+\/health$/ }, { label: 'ssd/<디스크>/wear', re: /^ssd\/[^/]+\/wear$/ }]));
    }
    return { conditions: { battery, fans, helperInstalled, nvidia: false }, required, optional };
  }
  if (kind === 'windows') {
    const nvidia = hasNvidiaGpu(spec);
    /** @type {Rule[]} */ const required = [...COMMON_WINDOWS, coreRule(spec?.cores)];
    /** @type {Rule[]} */ const optional = [
      ...names('ram/main/swapUsed'),
      ...names('battery/main/percent', 'battery/main/charging', 'battery/main/health'),
      ...noted([{ label: 'ssd/<디스크>/health', re: /^ssd\/[^/]+\/health$/ }, { label: 'ssd/<디스크>/wear', re: /^ssd\/[^/]+\/wear$/ }]),
    ];
    if (nvidia) required.push(...NVIDIA_NAMES);
    return { conditions: { battery: false, fans: false, helperInstalled: false, nvidia }, required, optional };
  }
  return { conditions: { battery: false, fans: false, helperInstalled: false, nvidia: false }, required: [], optional: [] };
}

/** Names the spec explicitly says Windows does not have (owner decision). */
export const WINDOWS_EXCLUDED = Object.freeze([
  /^fan\/[^/]+\/rpm$/, /^temp\//, /^power\/(system|cpu)\//, /^cpu\/total\/load1$/, /^ram\/main\/pressure$/,
]);

/**
 * Compare one announced `series` list with what spec 5.2 expects for this machine.
 * @param {{kind: string, spec?: Record<string, unknown>|null, helperState?: string|null, series: readonly string[]}} input
 * @returns {{conditions: Record<string, boolean>, missing: string[], unexpected: string[], excludedBySpec: string[], optionalAbsent: string[]}}
 */
export function evaluateSeries(input) {
  const series = [...new Set(input.series)];
  const { conditions, required, optional } = rulesFor({
    kind: input.kind,
    spec: input.spec ?? null,
    helperInstalled: input.helperState === 'installed',
  });
  const missing = [];
  for (const rule of required) {
    const min = rule.min ?? 1;
    const have = series.filter((n) => rule.re.test(n)).length;
    if (have < min) missing.push(min > 1 ? `${rule.label} - ${have}개만 있음` : rule.label);
  }
  const allowed = [...required, ...optional];
  const unexpected = series.filter((n) => !allowed.some((r) => r.re.test(n)));
  const excludedBySpec = input.kind === 'windows' ? unexpected.filter((n) => WINDOWS_EXCLUDED.some((re) => re.test(n))) : [];
  const optionalAbsent = optional.filter((r) => r.note === true && !series.some((n) => r.re.test(n))).map((r) => r.label);
  return { conditions, missing, unexpected, excludedBySpec, optionalAbsent };
}

// ------------------------------------------------------------------ spec card

/** The card keys every real computer can answer; a null here is a collector defect, not a property of the machine. */
export const SPEC_REQUIRED_KEYS = Object.freeze(['hostname', 'osName', 'osVersion', 'cores', 'ramTotal']);
export const SPEC_ALL_KEYS = Object.freeze(['model', 'chip', 'cores', 'ramTotal', 'gpus', 'osName', 'osVersion', 'hostname']);

/**
 * @param {Record<string, unknown>|null|undefined} spec
 * @returns {{unknown: string[], requiredUnknown: string[]}}
 */
export function judgeSpecCard(spec) {
  const unknown = SPEC_ALL_KEYS.filter((k) => spec?.[k] === null || spec?.[k] === undefined || (Array.isArray(spec[k]) && spec[k].length === 0));
  return { unknown, requiredUnknown: unknown.filter((k) => SPEC_REQUIRED_KEYS.includes(k)) };
}

// ------------------------------------------------------------------ helper-delivered values

/**
 * Group the names a Mac helper delivers (spec 4.3): fan, temp, power, ssd and per-core CPU load.
 * @param {readonly string[]} series
 */
export function helperGroups(series) {
  const groups = { fan: [], temp: [], power: [], ssd: [], cores: [] };
  for (const n of series) {
    const p = parseSeriesName(n);
    if (!p) continue;
    if (p.family === 'fan') groups.fan.push(n);
    else if (p.family === 'temp') groups.temp.push(n);
    else if (p.family === 'power') groups.power.push(n);
    else if (p.family === 'ssd') groups.ssd.push(n);
    else if (p.family === 'cpu' && /^core\d+$/.test(p.target)) groups.cores.push(n);
  }
  return groups;
}
