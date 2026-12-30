// What the settings screen needs from the contract, restated for the browser (only `web/` is served, so
// the screen cannot import /hub/contract.js). `constants.test.js` imports both and fails when they
// disagree. Pure: no DOM, no network.

/** Display name length (spec 3.1), counted in characters. */
export const DISPLAY_NAME_MIN = 1;
export const DISPLAY_NAME_MAX = 40;

/** Retention in days (spec 6.1). */
export const RETENTION_MIN = 1;
export const RETENTION_MAX = 365;

/** Device colours the owner can choose from, with a plain Korean name for screen readers. */
export const PALETTE = Object.freeze([
  { color: '#2f6fed', name: '파랑' },
  { color: '#e0683c', name: '주황' },
  { color: '#1f9d73', name: '초록' },
  { color: '#a855c8', name: '보라' },
  { color: '#d19a10', name: '노랑' },
  { color: '#d6457a', name: '분홍' },
  { color: '#0f9bb5', name: '청록' },
  { color: '#7a8a1e', name: '올리브' },
  { color: '#6366d8', name: '남색' },
  { color: '#b5552f', name: '갈색' },
  { color: '#3b9a3b', name: '연두' },
  { color: '#8c6bb1', name: '연보라' },
]);
export const DEVICE_PALETTE = Object.freeze(PALETTE.map((p) => p.color));

/**
 * The five warning rules (spec 8). Only `threshold` and `sustainSec` are ever edited; `id`, `target`
 * and `op` are shown, never sent.
 * `watch`: what the rule looks at, in plain words (a subject phrase that already carries its particle). `min`/`max`/`unit`: the input limits and the unit shown next to the input.
 */
export const RULES = Object.freeze([
  Object.freeze({
    id: 'gpu-temp', target: 'gpu/*/temp', op: '>=', threshold: 85, sustainSec: 30,
    title: 'GPU 온도', watch: '그래픽카드(GPU)의 온도가', unit: '°C', min: 30, max: 120, integer: false,
  }),
  Object.freeze({
    id: 'sensor-temp', target: 'temp/*/celsius', op: '>=', threshold: 95, sustainSec: 30,
    title: '센서 온도', watch: '온도 센서 중 하나라도', unit: '°C', min: 30, max: 150, integer: false,
  }),
  Object.freeze({
    id: 'disk-full', target: 'disk/*/usedPct', op: '>=', threshold: 90, sustainSec: 0,
    title: '저장장치 사용량', watch: '저장장치(볼륨) 중 하나라도 사용 비율이', unit: '%', min: 1, max: 100, integer: false,
  }),
  Object.freeze({
    id: 'ram-full', target: 'ram/main/usedPct', op: '>=', threshold: 92, sustainSec: 60,
    title: '메모리(RAM) 사용량', watch: '메모리(RAM) 사용 비율이', unit: '%', min: 1, max: 100, integer: false,
  }),
  Object.freeze({
    id: 'ssd-health', target: 'ssd/*/health', op: '!=', threshold: 0, sustainSec: 0,
    title: 'SSD 상태', watch: 'SSD 상태가', unit: '단계', min: 0, max: 2, integer: true,
  }),
]);

export const RULE_IDS = Object.freeze(RULES.map((r) => r.id));

/** Longest sustain time the screen accepts: one day, in seconds. */
export const SUSTAIN_MAX_SEC = 86_400;

/** SSD health steps (spec 5.2): 0 normal, 1 caution, 2 failing. */
export const SSD_STEPS = Object.freeze({ 0: '정상', 1: '주의', 2: '고장' });

/** @param {string} id */
export function ruleInfo(id) {
  return RULES.find((r) => r.id === id) ?? null;
}
