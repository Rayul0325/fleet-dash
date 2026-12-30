// The settings screen (spec 9, 3.1-3.4, 4.3, 6.1, 8, 10.1, 10.2). `install(fleetDash)` puts a "설정" button into the
// top-bar slot `settings`; the button (or the URL hash `#settings` / `...&settings=1`) opens a modal panel:
//   devices (name, colour, order, helper, remove) · add a device · warning thresholds · retention · addresses
// Everything is drawn from the store and follows it live. Not on the hub machine (`isHubLocal` false) the whole
// panel is read-only and says how to change things instead.
//
//   import { install } from '/settings/index.js';  const uninstall = install(window.fleetDash);
//
// Stylesheet to link: /settings/settings.css (after tokens.css and shell.css).

import { actions } from '../app/store.js';
import { getSlot } from '../app/extensions.js';
import { h } from '../app/dom.js';
import { showModal } from './dialog.js';
import { addSettingsKey, hasSettingsKey, removeSettingsKey } from './hash.js';
import { setIcon } from './icons.js';
import { buildSettingsModel } from './model.js';
import { createOps } from './ops.js';
import { createPanel } from './panel.js';

const TICK_MS = 15_000;

/**
 * @param {{store: any, api: any, bus: any, clock?: any}} fleetDash the object `window.fleetDash` of web/app/main.js
 * @returns {() => void} uninstall
 */
export function install(fleetDash) {
  const { store, api, bus } = fleetDash;
  const slot = getSlot('settings');
  const previous = slot ? [...slot.childNodes] : [];

  // ---- state of this module
  /** @type {null|ReturnType<typeof createPanel>} */
  let panel = null;
  let closeModal = () => {};
  let isOpen = false;
  let forcedReadOnly = false;
  let hostNames = /** @type {{status:'idle'|'loading'|'ready'|'error', names:Array<{name:string, removed:boolean}>}} */ ({ status: 'idle', names: [] });
  let namesKey = '';
  let namesToken = 0;
  let tick = 0;
  let disposed = false;

  const ops = createOps({
    request: (method, path, body) => api.request(method, path, body),
    onHubOnly: () => {
      // the hint and the server disagree: the server wins, the screen turns read-only and shows the notice
      forcedReadOnly = true;
      render();
    },
  });

  const now = () => (typeof fleetDash.clock?.now === 'function' ? fleetDash.clock.now() : Date.now());
  const model = () => buildSettingsModel(store.getState(), { now: now(), hostNames, urls: store.getState().urls, forcedReadOnly });

  // ---- the opener in the top bar
  const opener = h('button', {
    class: 'fd-set-open', attrs: { type: 'button', 'aria-haspopup': 'dialog', 'aria-label': '설정' }, data: { settingsOpen: 'true' },
  }, setIcon('sliders', 16), h('span', { class: 'fd-set-open-text', text: '설정' }));
  opener.addEventListener('click', () => open());
  if (slot) slot.replaceChildren(opener);

  function syncOpener() {
    const ro = model().readOnly;
    opener.title = ro ? '설정 (이 화면에서는 보기만 할 수 있습니다)' : '설정';
    opener.dataset.readonly = String(ro);
  }

  // ---- data the panel needs besides the store
  async function refresh() {
    try {
      const body = await api.state();
      if (disposed) return;
      if (typeof fleetDash.clock?.sync === 'function' && Number.isFinite(body?.now)) fleetDash.clock.sync(body.now);
      store.dispatch(actions.stateLoaded(body));
    } catch {
      // the stream keeps the screen current; a failed read changes nothing here
    }
    render();
  }

  async function loadHostNames() {
    if (!isOpen || model().readOnly) return;
    const token = ++namesToken;
    hostNames = { status: 'loading', names: hostNames.names };
    render();
    const r = await ops.hostNames();
    if (token !== namesToken || disposed) return;
    hostNames = r.ok ? { status: 'ready', names: r.data } : { status: 'error', names: [] };
    namesKey = deviceKey();
    render();
  }

  const deviceKey = () => store.getState().devices.map((d) => d.id).join('|');

  // ---- drawing
  function render() {
    syncOpener();
    if (!isOpen || !panel) return;
    const m = model();
    panel.update(m);
    // the list of names depends on which devices are listed: read it again when they change
    if (!m.readOnly && m.loaded && hostNames.status !== 'loading' && (hostNames.status === 'idle' || namesKey !== deviceKey())) loadHostNames();
  }

  // ---- open and close
  function open() {
    if (isOpen || disposed) return;
    isOpen = true;
    forcedReadOnly = false;
    hostNames = { status: 'idle', names: [] };
    namesKey = '';
    panel = createPanel({ ops, refresh, reloadNames: loadHostNames, getModel: model, requestClose: close });
    panel.dialog.addEventListener('cancel', (e) => {
      // Escape: close through our own path so the URL hash follows
      e.preventDefault();
      close();
    });
    document.documentElement.classList.add('fd-set-lock');
    closeModal = showModal(panel.dialog, { opener, initialFocus: panel.title, onClosed: onClosed });
    if (!hasSettingsKey(location.hash)) history.pushState(null, '', addSettingsKey(location.hash));
    render();
    tick = window.setInterval(render, TICK_MS);
    refresh();
  }

  function close() {
    if (hasSettingsKey(location.hash)) {
      const next = removeSettingsKey(location.hash);
      history.replaceState(null, '', `${location.pathname}${location.search}${next}`);
    }
    closeModal();
  }

  function onClosed() {
    clearInterval(tick);
    panel?.destroy();
    panel = null;
    isOpen = false;
    namesToken += 1;
    document.documentElement.classList.remove('fd-set-lock');
    syncOpener();
  }

  // ---- follow the store, the stream and the URL
  const unsubscribe = store.subscribe((state, prev) => {
    if (isOpen && !hasSettingsKey(location.hash)) {
      // the screen rewrote the hash from its selection: keep ours in it
      history.replaceState(null, '', `${location.pathname}${location.search}${addSettingsKey(location.hash)}`);
    }
    if (state.devices !== prev.devices || state.settings !== prev.settings || state.isHubLocal !== prev.isHubLocal || state.loaded !== prev.loaded || state.urls !== prev.urls) render();
  });
  const offDevices = bus?.on?.('devices', () => { if (isOpen) setTimeout(() => { if (isOpen) refresh(); }, 150); });
  function onHash() {
    if (hasSettingsKey(location.hash)) open();
    else if (isOpen) closeModal();
  }
  window.addEventListener('hashchange', onHash);

  syncOpener();
  if (hasSettingsKey(location.hash)) open();

  return function uninstall() {
    disposed = true;
    window.removeEventListener('hashchange', onHash);
    unsubscribe();
    offDevices?.();
    if (isOpen) closeModal();
    clearInterval(tick);
    if (slot) slot.replaceChildren(...previous);
    document.documentElement.classList.remove('fd-set-lock');
  };
}
