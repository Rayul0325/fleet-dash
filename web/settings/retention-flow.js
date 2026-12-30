// The retention change as a small state machine (spec 6.1):
//
//   idle --submit--> applying --ok--> applied
//                          \--confirm_required--> preview --confirm--> applying --ok--> applied
//                          \--other error--> error             \--cancel--> idle
//
// THE RULE: the confirmation flag (`confirmErase: true`) is sent by `confirm()` and by nothing else, and
// `confirm()` only works from the `preview` phase, i.e. after the hub showed what would be erased and the
// owner pressed the button that says what it does. `submit()` never carries the flag, so a shortening
// without the owner's confirmation is always answered with `confirm_required` (nothing changes). The flow
// does not decide whether a number is a shortening: the hub does. Pure: no DOM; the request function is injected.

import { explainError } from './errors.js';
import { validateRetention } from './validate.js';

/** @typedef {'idle'|'applying'|'preview'|'applied'|'error'} Phase */
/**
 * @typedef {{olderThanDays:number, deviceCount:number, oldestTs:number|null}} Preview
 * @typedef {{phase:Phase, days:number|null, preview:Preview|null, error:import('./errors.js').Explained|null, invalid:string|null, applied:{retentionDays:number}|null}} FlowState
 */

const p2 = (n) => String(n).padStart(2, '0');

/** Local date and time, e.g. `2026년 11월 5일 15:20`. @param {number} ts */
export function formatLocalDateTime(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/**
 * The words of the confirmation: what would be erased, and a button that says what it does.
 * @param {Preview} preview @param {number} days
 */
export function previewText(preview, days) {
  const older = Number.isFinite(preview.olderThanDays) ? preview.olderThanDays : days;
  const count = Number.isFinite(preview.deviceCount) ? preview.deviceCount : 0;
  /** @type {string[]} */
  const lines = [];
  if (count > 0) {
    lines.push(`${older}일보다 오래된 기록 ${count}개 기기분이 지워집니다.`);
    if (Number.isFinite(preview.oldestTs)) lines.push(`가장 오래된 기록은 ${formatLocalDateTime(/** @type {number} */ (preview.oldestTs))}의 것입니다.`);
    lines.push('지운 기록은 되돌릴 수 없습니다.');
  } else {
    lines.push(`${older}일보다 오래된 기록이 없어서 지워지는 기록은 없습니다. 보관 기간만 ${days}일로 줄어듭니다.`);
  }
  return {
    headline: `보관 기간을 ${days}일로 줄입니다`,
    lines,
    confirmLabel: count > 0 ? `${days}일로 줄이고 오래된 기록 지우기` : `보관 기간을 ${days}일로 줄이기`,
    cancelLabel: '취소 (바꾸지 않음)',
  };
}

/**
 * @param {{request: (body: {retentionDays:number, confirmErase?:true}) => Promise<any>, onChange?: (s: FlowState) => void}} deps
 */
export function createRetentionFlow({ request, onChange }) {
  /** @type {FlowState} */
  let state = { phase: 'idle', days: null, preview: null, error: null, invalid: null, applied: null };
  const set = (/** @type {Partial<FlowState>} */ patch) => {
    state = { ...state, ...patch };
    onChange?.(state);
    return state;
  };

  return {
    /** @returns {FlowState} */
    get state() {
      return state;
    },

    /**
     * Ask for a new number of days. Never sends the confirmation flag.
     * @param {unknown} raw what was typed
     */
    async submit(raw) {
      if (state.phase === 'applying' || state.phase === 'preview') return state;
      const v = validateRetention(raw);
      if (!v.ok) return set({ phase: 'idle', invalid: v.message, error: null });
      const days = /** @type {number} */ (v.value);
      set({ phase: 'applying', days, preview: null, error: null, invalid: null, applied: null });
      try {
        const data = await request({ retentionDays: days });
        return set({ phase: 'applied', applied: { retentionDays: Number.isFinite(data?.retentionDays) ? data.retentionDays : days } });
      } catch (err) {
        const e = /** @type {any} */ (err);
        if (e?.code === 'confirm_required' && e.detail && typeof e.detail === 'object') {
          return set({ phase: 'preview', preview: { olderThanDays: e.detail.olderThanDays, deviceCount: e.detail.deviceCount, oldestTs: e.detail.oldestTs ?? null } });
        }
        return set({ phase: 'error', error: explainError(err, 'retention') });
      }
    },

    /** The owner pressed the button that says what it does. Only valid from `preview`. */
    async confirm() {
      if (state.phase !== 'preview' || state.days === null) return state;
      const days = state.days;
      set({ phase: 'applying', error: null });
      try {
        const data = await request({ retentionDays: days, confirmErase: true });
        return set({ phase: 'applied', preview: null, applied: { retentionDays: Number.isFinite(data?.retentionDays) ? data.retentionDays : days } });
      } catch (err) {
        return set({ phase: 'error', preview: null, error: explainError(err, 'retention') });
      }
    },

    /** Cancel the preview: nothing was sent, nothing changed. */
    cancel() {
      if (state.phase !== 'preview') return state;
      return set({ phase: 'idle', preview: null, days: null, error: null, invalid: null });
    },

    /** Back to the start (a new value is being typed, or the panel was closed). */
    reset() {
      if (state.phase === 'applying') return state;
      return set({ phase: 'idle', days: null, preview: null, error: null, invalid: null, applied: null });
    },
  };
}
