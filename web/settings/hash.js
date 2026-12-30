// The settings screen is reachable by a URL hash key: `#settings` or `#settings=1`, alone or together with the
// screen selection of web/app/selection.js (`#dev=all&chips=cpu,gpu&mode=by-device&range=live&settings=1`).
// The selection code ignores keys it does not know, and this code keeps the selection keys it does not own.
// Pure: strings in, strings out.

export const KEY = 'settings';

/** @param {string} hash @returns {URLSearchParams} */
function parse(hash) {
  return new URLSearchParams(typeof hash === 'string' ? hash.replace(/^#/, '') : '');
}

/** @param {URLSearchParams} p @returns {string} */
function stringify(p) {
  const text = p.toString().replace(/%2C/g, ',');
  return text ? `#${text}` : '';
}

/** Does the hash ask for the settings screen? @param {string} hash */
export function hasSettingsKey(hash) {
  return parse(hash).has(KEY);
}

/** The hash with the settings key added; everything else stays. @param {string} hash */
export function addSettingsKey(hash) {
  const p = parse(hash);
  p.set(KEY, '1');
  return stringify(p);
}

/** The hash without the settings key (`''` when nothing else is left). @param {string} hash */
export function removeSettingsKey(hash) {
  const p = parse(hash);
  p.delete(KEY);
  return stringify(p);
}
