// The requests the settings screen makes (spec 10.1), one function each. Every function answers
// `{ok:true, data}` or `{ok:false, error}` (error = `explainError` of the hub's answer) or
// `{ok:false, invalid}` when what was typed is wrong and nothing was sent. Nothing here touches the DOM.
// `request(method, path, body)` is `api.request` of web/app/api.js.

import { explainError, explainHelperResult } from './errors.js';
import { DEVICE_PALETTE, RULES, ruleInfo } from './constants.js';
import { planMove } from './reorder.js';
import { validateDisplayName, validateSustain, validateThreshold } from './validate.js';

/**
 * @typedef {{ok:true, data:any}|{ok:false, error:import('./errors.js').Explained}|{ok:false, invalid:string}} Outcome
 */

/**
 * @param {{request: (method:string, path:string, body?:any) => Promise<any>, onHubOnly?: (e: import('./errors.js').Explained) => void}} deps
 */
export function createOps({ request, onHubOnly }) {
  /**
   * @param {import('./errors.js').ErrorContext} context @param {() => Promise<any>} fn
   * @returns {Promise<Outcome>}
   */
  async function run(context, fn) {
    try {
      return { ok: true, data: await fn() };
    } catch (err) {
      const error = explainError(err, context);
      if (error.hubOnly) onHubOnly?.(error);
      return { ok: false, error };
    }
  }
  const dev = (/** @type {string} */ id) => `/api/devices/${encodeURIComponent(id)}`;

  return {
    /** The connection names the hub offers (spec 10.1 `GET /api/host-names`). */
    async hostNames() {
      const r = await run('add', async () => {
        const list = await request('GET', '/api/host-names');
        if (!Array.isArray(list)) throw Object.assign(new Error('이름 목록의 모양이 다릅니다'), { code: 'bad_request', status: 200 });
        return list.filter((x) => x && typeof x.name === 'string').map((x) => ({ name: x.name, removed: x.removed === true }));
      });
      return r;
    },

    /** Add (or bring back) a device: only the connection name is sent. @param {string} id */
    addDevice: (id) => run('add', () => request('POST', '/api/devices', { id })),

    /** @param {string} id @param {string} raw */
    async renameDevice(id, raw) {
      const v = validateDisplayName(raw);
      if (!v.ok) return /** @type {Outcome} */ ({ ok: false, invalid: v.message });
      return run('rename', () => request('PATCH', dev(id), { displayName: v.value }));
    },

    /** @param {string} id @param {string} color one of the palette */
    async setColor(id, color) {
      if (!DEVICE_PALETTE.includes(color)) return /** @type {Outcome} */ ({ ok: false, invalid: '목록에 있는 색 중에서 골라 주세요.' });
      return run('color', () => request('PATCH', dev(id), { color }));
    },

    /**
     * Move a device by one place. Several small changes are sent one after the other; the first refusal stops the rest.
     * @param {Array<{id:string, order:number}>} devices @param {string} id @param {number} delta
     */
    async moveDevice(devices, id, delta) {
      const patches = planMove(devices, id, delta);
      if (patches.length === 0) return /** @type {Outcome} */ ({ ok: true, data: { moved: false } });
      return run('order', async () => {
        for (const p of patches) await request('PATCH', dev(p.id), { order: p.order });
        return { moved: true, patches };
      });
    },

    /** @param {string} id */
    removeDevice: (id) => run('remove', () => request('DELETE', dev(id))),

    /**
     * Reinstall the macOS helper. A refusal of the helper itself (not reachable, ...) is a 200 with `ok:false`.
     * @param {string} id
     */
    async reinstallHelper(id) {
      const r = await run('helper', () => request('POST', `${dev(id)}/helper`));
      if (!r.ok) return r;
      return { ok: true, data: explainHelperResult(r.data) };
    },

    /**
     * Save the threshold and the sustain time of one rule (nothing else about a rule is ever sent).
     * @param {string} ruleId @param {unknown} rawThreshold @param {unknown} rawSustain
     */
    async saveRule(ruleId, rawThreshold, rawSustain) {
      if (!ruleInfo(ruleId)) return /** @type {Outcome} */ ({ ok: false, invalid: '알 수 없는 경고 규칙입니다.' });
      const t = validateThreshold(ruleId, rawThreshold);
      if (!t.ok) return /** @type {Outcome} */ ({ ok: false, invalid: t.message });
      const s = validateSustain(rawSustain);
      if (!s.ok) return /** @type {Outcome} */ ({ ok: false, invalid: s.message });
      return run('rule', () => request('PUT', '/api/settings', { warningRules: [{ id: ruleId, threshold: t.value, sustainSec: s.value }] }));
    },

    /** Back to the contract's values for one rule. @param {string} ruleId */
    async resetRule(ruleId) {
      const meta = RULES.find((r) => r.id === ruleId);
      if (!meta) return /** @type {Outcome} */ ({ ok: false, invalid: '알 수 없는 경고 규칙입니다.' });
      return run('rule', () => request('PUT', '/api/settings', { warningRules: [{ id: meta.id, threshold: meta.threshold, sustainSec: meta.sustainSec }] }));
    },

    /** The retention request for the flow of retention-flow.js (errors are handled there). @param {{retentionDays:number, confirmErase?:true}} body */
    putRetention: (body) => request('PUT', '/api/settings', body),
  };
}
