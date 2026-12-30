// The app state as a small observable store: devices, latest values, settings, warnings, saved
// views, the selection, whether this browser is the hub machine. State changes only through typed
// actions (`actions.*`) handled by the pure `reduce`. No DOM, no network, no clock in here.

import { clampRange, defaultSelection, normalizeSelection, rangeAllowed, selectAllDevices, setMode, setRange, toggleChip, toggleDevice } from './selection.js';
import { mergeSample, startsNewSession } from './latest.js';

/**
 * @typedef {import('./classify.js').Device} Device
 * @typedef {import('./selection.js').Selection} Selection
 * @typedef {import('./latest.js').LatestEntry} LatestEntry
 * @typedef {{id:number|string, deviceId:string, ruleId:string, series:string, state:string, startedAt:number, endedAt:number|null, peak:number}} Warning
 * @typedef {{id:string, name:string, deviceIds:'all'|string[], chips:string[], mode:string, range:string,
 *   forms:Record<string,string>, layout?:Record<string,{x:number,y:number,w:number,h:number}>, updatedAt:number}} SavedView
 * @typedef {{forms:Record<string,string>, layout:Record<string,{x:number,y:number,w:number,h:number}>|null, expanded:Record<string,boolean>}} TileState
 * @typedef {{
 *   loaded:boolean, devices:Device[], latest:Record<string,LatestEntry>,
 *   settings:{warningRules:any[], retentionDays:number}, warnings:Warning[], views:SavedView[],
 *   selection:Selection, tiles:TileState, isHubLocal:boolean, urls:string[], hubNow:number|null,
 *   connection:'connecting'|'connected'|'disconnected', theme:'light'|'dark'
 * }} AppState
 */

/** @returns {AppState} */
export function initialState(overrides = {}) {
  return {
    loaded: false,
    devices: [],
    latest: {},
    settings: { warningRules: [], retentionDays: 30 },
    warnings: [],
    views: [],
    selection: defaultSelection(),
    tiles: { forms: {}, layout: null, expanded: {} },
    isHubLocal: false,
    urls: [],
    hubNow: null,
    connection: 'connecting',
    theme: 'light',
    ...overrides,
  };
}

/** Typed action creators. Every action is a plain object with a `type`. */
export const actions = {
  /** @param {any} payload the body of GET /api/state */
  stateLoaded: (payload) => ({ type: 'state/loaded', payload }),
  /** @param {{deviceId:string, ts:number, v:Record<string,number>, f:string[]}} sample */
  sampleReceived: (sample) => ({ type: 'sample/received', sample }),
  /** @param {{deviceId:string, status:string, statusReason:string|null, helper:any, lastSeenAt:number|null}} status */
  statusChanged: (status) => ({ type: 'status/changed', status }),
  /** @param {Warning} warning */
  warningReceived: (warning) => ({ type: 'warning/received', warning }),
  /** @param {SavedView[]} views */
  viewsReplaced: (views) => ({ type: 'views/replaced', views }),
  /** @param {'connecting'|'connected'|'disconnected'} connection */
  connectionChanged: (connection) => ({ type: 'connection/changed', connection }),
  /** @param {Selection} selection */
  selectionSet: (selection) => ({ type: 'selection/set', selection }),
  /** @param {string} id */
  toggleDevice: (id) => ({ type: 'selection/toggleDevice', id }),
  selectAllDevices: () => ({ type: 'selection/selectAllDevices' }),
  /** @param {string} chip */
  toggleChip: (chip) => ({ type: 'selection/toggleChip', chip }),
  /** @param {string} mode */
  setMode: (mode) => ({ type: 'selection/setMode', mode }),
  /** @param {string} range */
  setRange: (range) => ({ type: 'selection/setRange', range }),
  /** @param {string|null} viewId */
  setViewId: (viewId) => ({ type: 'selection/setViewId', viewId }),
  /** @param {string} key @param {string} form */
  setTileForm: (key, form) => ({ type: 'tile/setForm', key, form }),
  /** Replace all per-tile forms (e.g. when a saved view is opened). @param {Record<string,string>} forms */
  setTileForms: (forms) => ({ type: 'tile/setForms', forms }),
  /** @param {string} key */
  toggleTileExpanded: (key) => ({ type: 'tile/toggleExpanded', key }),
  /** `null` = automatic layout. @param {Record<string,{x:number,y:number,w:number,h:number}>|null} layout */
  setLayout: (layout) => ({ type: 'tile/setLayout', layout }),
  /** @param {'light'|'dark'} theme */
  setTheme: (theme) => ({ type: 'theme/set', theme }),
};

/**
 * @param {AppState} state @param {{type:string, [k:string]:any}} action
 * @returns {AppState} the same object when nothing changed
 */
export function reduce(state, action) {
  switch (action.type) {
    case 'state/loaded': {
      const p = action.payload ?? {};
      const settings = {
        warningRules: Array.isArray(p.settings?.warningRules) ? p.settings.warningRules : state.settings.warningRules,
        retentionDays: Number.isFinite(p.settings?.retentionDays) ? p.settings.retentionDays : state.settings.retentionDays,
      };
      const range = clampRange(state.selection.range, settings.retentionDays);
      return {
        ...state,
        loaded: true,
        devices: Array.isArray(p.devices) ? p.devices : [],
        latest: p.latest && typeof p.latest === 'object' ? p.latest : {},
        settings,
        warnings: Array.isArray(p.warnings) ? p.warnings : [],
        views: Array.isArray(p.views) ? p.views : state.views,
        isHubLocal: p.isHubLocal === true,
        urls: Array.isArray(p.urls) ? p.urls.filter((u) => typeof u === 'string') : state.urls,
        hubNow: Number.isFinite(p.now) ? p.now : null,
        selection: range === state.selection.range ? state.selection : { ...state.selection, range: /** @type {any} */ (range) },
      };
    }
    case 'sample/received': {
      const s = action.sample;
      if (!s || typeof s.deviceId !== 'string') return state;
      return { ...state, latest: { ...state.latest, [s.deviceId]: mergeSample(state.latest[s.deviceId], s) } };
    }
    case 'status/changed': {
      const s = action.status;
      const prev = state.devices.find((d) => d.id === s.deviceId);
      if (!prev) return state;
      const devices = state.devices.map((d) => (d.id === s.deviceId
        ? { ...d, status: s.status, statusReason: s.statusReason ?? null, helper: s.helper ?? d.helper, lastSeenAt: s.lastSeenAt ?? d.lastSeenAt }
        : d));
      let latest = state.latest;
      if (startsNewSession(prev.status, s.status) && latest[s.deviceId]) {
        latest = { ...latest };
        delete latest[s.deviceId];
      }
      return { ...state, devices, latest };
    }
    case 'warning/received': {
      const w = action.warning;
      if (!w || !validWarningId(w.id)) return state;
      const rest = state.warnings.filter((x) => x.id !== w.id);
      return { ...state, warnings: w.state === 'cleared' ? rest : [...rest, w] };
    }
    case 'views/replaced':
      return { ...state, views: Array.isArray(action.views) ? action.views : state.views };
    case 'connection/changed':
      return state.connection === action.connection ? state : { ...state, connection: action.connection };
    case 'selection/set':
      return withSelection(state, normalizeSelection(action.selection));
    case 'selection/toggleDevice':
      return withSelection(state, toggleDevice(state.selection, action.id));
    case 'selection/selectAllDevices':
      return withSelection(state, selectAllDevices(state.selection));
    case 'selection/toggleChip':
      return withSelection(state, toggleChip(state.selection, action.chip));
    case 'selection/setMode':
      return withSelection(state, setMode(state.selection, action.mode));
    case 'selection/setRange':
      return rangeAllowed(action.range, state.settings.retentionDays)
        ? withSelection(state, setRange(state.selection, action.range))
        : state;
    case 'selection/setViewId':
      return withSelection(state, { ...state.selection, viewId: action.viewId ?? null });
    case 'tile/setForm':
      return { ...state, tiles: { ...state.tiles, forms: { ...state.tiles.forms, [action.key]: action.form } } };
    case 'tile/setForms':
      return { ...state, tiles: { ...state.tiles, forms: { ...(action.forms ?? {}) } } };
    case 'tile/toggleExpanded': {
      const expanded = { ...state.tiles.expanded };
      if (expanded[action.key]) delete expanded[action.key];
      else expanded[action.key] = true;
      return { ...state, tiles: { ...state.tiles, expanded } };
    }
    case 'tile/setLayout':
      return { ...state, tiles: { ...state.tiles, layout: action.layout ?? null } };
    case 'theme/set':
      return action.theme === 'dark' || action.theme === 'light' ? (state.theme === action.theme ? state : { ...state, theme: action.theme }) : state;
    default:
      return state;
  }
}

/**
 * The hub numbers its warnings (a log row id); a string id is accepted too. Ids are compared as text.
 * @param {unknown} id
 */
export function validWarningId(id) {
  return (typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id !== '');
}

/** @param {AppState} state @param {Selection} sel */
function withSelection(state, sel) {
  const same = sel.deviceIds === state.selection.deviceIds
    && sel.mode === state.selection.mode && sel.range === state.selection.range && sel.viewId === state.selection.viewId
    && sel.chips.join() === state.selection.chips.join();
  if (same) return state;
  const next = { ...state, selection: sel };
  // Changing the device or metric choice never touches the open view's saved definition (spec 7.5):
  // this store only holds the screen. Hand-made positions stay until an edit module replaces them.
  return next;
}

/**
 * @param {AppState} [initial]
 * @returns {{getState():AppState, dispatch(action:{type:string,[k:string]:any}):AppState,
 *   subscribe(listener:(state:AppState, prev:AppState, action:{type:string,[k:string]:any})=>void):()=>void}}
 */
export function createStore(initial = initialState()) {
  let state = initial;
  const listeners = new Set();
  return {
    getState: () => state,
    dispatch(action) {
      const prev = state;
      const next = reduce(prev, action);
      if (next === prev) return state;
      state = next;
      for (const l of [...listeners]) {
        try {
          l(state, prev, action);
        } catch (err) {
          // One broken subscriber must not stop the others (and not the stream).
          console.error('store listener failed', err);
        }
      }
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
