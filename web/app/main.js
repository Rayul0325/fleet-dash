// Entry point of the screen: builds the services, starts the stream and draws.
// Order (hub/server/README.md): read /api/state first and paint at once from `latest`, then follow
// /api/stream; after a reconnect read the state again.

import { actions, createStore, initialState } from './store.js';
import { createApi } from './api.js';
import { connectStream } from './stream.js';
import { bus } from './bus.js';
import { HistoryCache, HubClock, LiveBuffers, hiddenLongEnoughToMissSamples } from './history.js';
import { initialSelection, saveSelection, selectionFromHash, selectionToHash } from './selection.js';
import { coalesce } from './coalesce.js';
import { applyTheme, loadTheme, readChartColors, saveTheme } from './theme.js';
import { Screen } from './screen.js';
import { TopBar } from './topbar.js';
import { setText } from './dom.js';

const FORMS_KEY = 'fleet-dash:forms';

function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return null; // blocked storage: nothing is remembered, everything else works
  }
}

function loadForms(storage) {
  try {
    const raw = JSON.parse(storage?.getItem(FORMS_KEY) ?? '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function main() {
  const storage = safeStorage();
  const api = createApi();
  const clock = new HubClock();
  const live = new LiveBuffers({ api });
  const history = new HistoryCache({ api, now: () => clock.now() });
  const theme = loadTheme(storage);
  const state0 = initialState({ selection: initialSelection(storage, location.hash), theme });
  state0.tiles = { ...state0.tiles, forms: loadForms(storage) };
  const store = createStore(state0);
  applyTheme(theme);

  let colors = null;
  const env = {
    store, api, clock, live, history,
    colors: () => (colors ??= readChartColors()),
    invalidateColors: () => { colors = null; },
    onChartMax: (tile) => screen.onChartMax(tile),
  };

  const q = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const screen = new Screen(env, q('screen'));
  const topbar = new TopBar(env, {
    devices: q('device-chips'), metrics: q('metric-chips'), modes: q('mode-seg'), ranges: q('range-seg'),
    conn: q('conn-indicator'), theme: q('theme-toggle'),
  });
  topbar.start();
  screen.start();

  // ---- remember the screen: URL hash + localStorage (per browser), theme and tile forms too
  store.subscribe((state, prev, action) => {
    if (state.selection !== prev.selection) {
      saveSelection(storage, state.selection);
      const hash = selectionToHash(state.selection);
      if (location.hash !== hash) history_replace(hash);
    }
    if (state.tiles.forms !== prev.tiles.forms) {
      try {
        storage?.setItem(FORMS_KEY, JSON.stringify(state.tiles.forms));
      } catch {
        // not remembered: harmless
      }
    }
    if (state.theme !== prev.theme) {
      applyTheme(state.theme);
      saveTheme(storage, state.theme);
    }
    void action;
  });
  window.addEventListener('hashchange', () => {
    const sel = selectionFromHash(location.hash, store.getState().selection);
    if (sel) store.dispatch(actions.selectionSet(sel));
  });

  // ---- state and stream
  // A request made while a read is in flight (a `devices` event during a read) causes one more read after it,
  // so a device added meanwhile does not wait for the next event.
  const readState = coalesce(async () => {
    try {
      const body = await api.state();
      clock.sync(body.now);
      store.dispatch(actions.stateLoaded(body));
      return true;
    } catch {
      return false;
    }
  });
  async function firstLoad() {
    for (let attempt = 0; ; attempt++) {
      if (await readState()) return;
      store.dispatch(actions.connectionChanged('disconnected'));
      setText(document.querySelector('.screen-message') ?? document.createElement('span'), '본체에서 정보를 받지 못했습니다. 잠시 뒤 다시 시도합니다.');
      await new Promise((r) => setTimeout(r, Math.min(15000, 1500 * (attempt + 1))));
    }
  }

  // The live windows follow the stream; whatever the stream missed (a reconnect, a phone that kept the page
  // in the background) is fetched from the hub again and merged, so only real gaps remain. One at a time.
  const reseedLive = coalesce(async () => {
    try { await live.reseed(); } catch { /* the windows stay as they are */ }
  });

  let devicesTimer = null;
  const stream = connectStream({
    onConnection: (c) => store.dispatch(actions.connectionChanged(c)),
    onReconnect: () => { readState(); reseedLive(); },
    onEvent: (name, data) => {
      bus.emit(name, data);
      switch (name) {
        case 'sample':
          store.dispatch(actions.sampleReceived(data));
          live.apply(data);
          break;
        case 'status':
          store.dispatch(actions.statusChanged(data));
          break;
        case 'warning':
          store.dispatch(actions.warningReceived(data));
          break;
        case 'devices':
          if (devicesTimer) clearTimeout(devicesTimer);
          devicesTimer = setTimeout(readState, 100);
          break;
        case 'views':
          api.views().then((v) => store.dispatch(actions.viewsReplaced(v)), () => {});
          break;
        default:
          break;
      }
    },
  });
  let hiddenAt = null;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt ??= Date.now();
      return;
    }
    const hiddenMs = hiddenAt === null ? NaN : Date.now() - hiddenAt;
    hiddenAt = null;
    stream.reconnectNow();
    readState();
    if (hiddenLongEnoughToMissSamples(hiddenMs, live.step)) reseedLive();
  });

  // A handle for later modules, tests and the screen check. Same objects the modules import.
  window.fleetDash = { store, api, bus, env, screen, clock, live, history };

  // Paint from /api/state first; the stream connects at the same time (nothing historical comes through it).
  firstLoad();
}

function history_replace(hash) {
  window.history.replaceState(null, '', hash);
}

main();
