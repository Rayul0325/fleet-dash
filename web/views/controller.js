// The saved-view controller: everything about saved views that is not drawing. It sits between the
// store (the screen), the api (the hub) and the two interface modules (the views menu, the edit
// mode). No DOM here, so it is tested in Node with a fake api.
//
//  - open / save / save as / rename / delete  (the hub stores views; they are the same on every browser)
//  - which view is open and whether the screen has unsaved changes (`status()`)
//  - following changes made on another screen (`views` live event -> store.views): see model.reconcileRemote
//  - the remembered open view at page start (`start()`)
//
// The open view id is `state.selection.viewId`, which the skeleton already remembers per browser:
// this module changes it only through the store's actions.

import { actions } from '../app/store.js';
import {
  definitionOf, isDirty, reconcileRemote, screenToViewBody, startupDecision, viewToScreen,
} from './model.js';

/**
 * @typedef {import('../app/store.js').SavedView} SavedView
 * @typedef {{open:SavedView|null, dirty:boolean, remoteChanged:boolean, detached:boolean, writing:boolean, locked:string|null}} ViewStatus
 */

/** A problem the interface should show in words. `code` is a hub code or one of ours. */
export class ViewError extends Error {
  /** @param {string} code @param {string} message plain Korean */
  constructor(code, message) {
    super(message);
    this.name = 'ViewError';
    this.code = code;
  }
}

/**
 * @param {{store:ReturnType<typeof import('../app/store.js').createStore>,
 *   api:{request(method:string, path:string, body?:any):Promise<any>, views():Promise<SavedView[]>},
 *   notify?:(text:string)=>void}} deps
 */
export function createViewController({ store, api, notify = () => {} }) {
  /** What this screen last knew of the open view (set when opened, saved or adopted). @type {SavedView|null} */
  let baseline = null;
  let remoteChanged = false;
  let detached = false;
  let writing = 0;
  /** @type {string|null} why opening and changing views is paused (the edit mode holds it) */
  let lockReason = null;
  let applying = false;
  let started = false;
  let verifying = false;
  let notifiedStamp = 0;
  let disposed = false;
  /** @type {Set<(s:ViewStatus)=>void>} */
  const listeners = new Set();

  const screenOf = (state) => ({ selection: state.selection, forms: state.tiles.forms, layout: state.tiles.layout });
  const openOf = (state) => (state.selection.viewId ? state.views.find((v) => v.id === state.selection.viewId) ?? null : null);

  /** @returns {ViewStatus} */
  function status() {
    const s = store.getState();
    const open = openOf(s);
    return {
      open,
      dirty: open ? isDirty(open, screenOf(s), s.devices) : false,
      remoteChanged: remoteChanged && !!open,
      detached: detached && !open,
      writing: writing > 0,
      locked: lockReason,
    };
  }
  function emit() {
    if (disposed || applying) return;
    const st = status();
    for (const l of [...listeners]) {
      try {
        l(st);
      } catch (err) {
        console.error('view status listener failed', err);
      }
    }
  }

  // ---------------------------------------------------------------- putting a view on the screen

  /** @param {SavedView} view */
  function applyView(view) {
    const s = store.getState();
    const ui = viewToScreen(view, { retentionDays: s.settings.retentionDays });
    applying = true;
    try {
      // forms and layout first, the selection last: the last render is the complete one
      store.dispatch(actions.setTileForms(ui.forms));
      store.dispatch(actions.setLayout(ui.layout));
      store.dispatch(actions.selectionSet(ui.selection));
    } finally {
      applying = false;
    }
  }

  /** @param {SavedView} view */
  function upsert(view) {
    const views = store.getState().views;
    const next = views.some((v) => v.id === view.id) ? views.map((v) => (v.id === view.id ? view : v)) : [...views, view];
    store.dispatch(actions.viewsReplaced(next));
  }

  // ---------------------------------------------------------------- the writes

  /** @template T @param {()=>Promise<T>} fn @returns {Promise<T>} */
  async function write(fn) {
    writing++;
    emit();
    try {
      return await fn();
    } catch (err) {
      throw toViewError(err);
    } finally {
      writing--;
      emit();
      reconcile();
    }
  }

  /** @param {any} err */
  function toViewError(err) {
    if (err instanceof ViewError) return err;
    const e = new ViewError(typeof err?.code === 'string' ? err.code : 'bad_request', typeof err?.message === 'string' && err.message ? err.message : '요청을 처리하지 못했습니다.');
    // `status` and `detail` of the hub's answer are kept for support
    /** @type {any} */ (e).status = err?.status;
    return e;
  }

  /** Open a saved view: its devices, chips, mode, range, forms and hand-made layout become the screen. @param {string} id */
  function open(id) {
    if (lockReason) throw new ViewError('locked', lockReason);
    const view = store.getState().views.find((v) => v.id === id);
    if (!view) throw new ViewError('not_found', '이 보기는 이미 지워졌습니다.');
    applyView(view);
    baseline = view;
    remoteChanged = false;
    detached = false;
    emit();
    return view;
  }

  /**
   * The body that saving the current screen under `name` would send. `opts.layout` replaces the screen's
   * layout (the edit mode uses it to save "no changes made" as the layout from before editing).
   * @param {string} name @param {{layout?:Record<string,import('./model.js').Box>|null}} [opts]
   */
  function currentBody(name, opts = {}) {
    const s = store.getState();
    const screen = screenOf(s);
    if ('layout' in opts) screen.layout = opts.layout ?? null;
    return screenToViewBody({ name, ...screen, devices: s.devices });
  }

  /** `저장`: replace the open view with the current screen (last save wins, spec 7.5). Keeps its name. */
  async function save(opts = {}) {
    const current = openOf(store.getState());
    if (!current) throw new ViewError('no_open_view', '열어 둔 보기가 없습니다. 「다른 이름으로 저장」을 눌러 주세요.');
    const body = currentBody(current.name, opts);
    try {
      return await write(async () => {
        const saved = await api.request('PUT', `/api/views/${encodeURIComponent(current.id)}`, body);
        upsert(saved);
        baseline = saved;
        remoteChanged = false;
        detached = false;
        return saved;
      });
    } catch (err) {
      if (err.code === 'not_found') markDeleted(current.name);
      throw err;
    }
  }

  /** `다른 이름으로 저장`: a new view from the current screen, which then is the open view. @param {string} name */
  async function saveAs(name, opts = {}) {
    const body = currentBody(name, opts);
    return write(async () => {
      const created = await api.request('POST', '/api/views', body);
      upsert(created);
      store.dispatch(actions.setViewId(created.id));
      baseline = created;
      remoteChanged = false;
      detached = false;
      return created;
    });
  }

  /** Change only the name of a stored view (the screen's changes are not saved by this). @param {string} id @param {string} name */
  async function rename(id, name) {
    const current = store.getState().views.find((v) => v.id === id);
    if (!current) throw new ViewError('not_found', '이 보기는 이미 지워졌습니다.');
    const body = { ...definitionOf(current), name };
    return write(async () => {
      const saved = await api.request('PUT', `/api/views/${encodeURIComponent(id)}`, body);
      upsert(saved);
      return saved;
    });
  }

  /** Delete a stored view. If it was the open one the screen stays as it is, now without a saved view. @param {string} id */
  async function remove(id) {
    return write(async () => {
      const gone = await api.request('DELETE', `/api/views/${encodeURIComponent(id)}`);
      store.dispatch(actions.viewsReplaced(store.getState().views.filter((v) => v.id !== id)));
      if (store.getState().selection.viewId === id) {
        store.dispatch(actions.setViewId(null));
        baseline = null;
        remoteChanged = false;
      }
      return gone;
    });
  }

  // ---------------------------------------------------------------- following other screens

  /** @param {string|undefined} name */
  function markDeleted(name) {
    store.dispatch(actions.setViewId(null));
    baseline = null;
    remoteChanged = false;
    detached = true;
    notify(`열어 둔 「${name ?? '내 보기'}」가 다른 화면에서 지워졌습니다. 지금 화면은 저장되지 않은 상태로 그대로 두었습니다.`);
    emit();
  }

  /** The list may be a stale answer: ask the hub once more before believing "deleted". @param {string} id */
  async function verifyDeleted(id) {
    if (verifying) return;
    verifying = true;
    try {
      const fresh = await api.views();
      if (disposed || store.getState().selection.viewId !== id) return;
      if (fresh.some((v) => v.id === id)) {
        store.dispatch(actions.viewsReplaced(fresh));
        return;
      }
      const name = baseline?.name;
      markDeleted(name);
      store.dispatch(actions.viewsReplaced(fresh));
    } catch {
      // the hub cannot be asked right now: leave everything as it is, the next views event asks again
    } finally {
      verifying = false;
    }
  }

  /** The stored views changed (another screen, or our own write). */
  function reconcile() {
    if (disposed || writing > 0 || !started) return;
    const state = store.getState();
    const id = state.selection.viewId;
    if (!id || !state.loaded) return emit();
    const stored = state.views.find((v) => v.id === id);
    if (baseline && stored && baseline.id === stored.id && stored.updatedAt < baseline.updatedAt) {
      // an answer that was read before our own save: put what we saved back into the list
      upsert(baseline);
      return;
    }
    const decision = reconcileRemote({
      baseline, stored, dirty: baseline ? isDirty(baseline, screenOf(state), state.devices) : false,
    });
    switch (decision.action) {
      case 'deleted':
        verifyDeleted(id);
        break;
      case 'refresh':
        baseline = /** @type {SavedView} */ (stored);
        break;
      case 'adopt': {
        const next = /** @type {SavedView} */ (stored);
        if (isDirty(next, screenOf(state), state.devices)) {
          applyView(next);
          notify(`다른 화면에서 바꾼 「${next.name}」 내용을 이 화면에도 반영했습니다.`);
        }
        baseline = next;
        remoteChanged = false;
        break;
      }
      case 'conflict': {
        const next = /** @type {SavedView} */ (stored);
        remoteChanged = true;
        if (notifiedStamp !== next.updatedAt) {
          notifiedStamp = next.updatedAt;
          notify(`「${next.name}」이 다른 화면에서 바뀌었습니다. 이 화면의 바뀐 내용은 그대로 두었고, 저장하면 이 화면의 내용이 남습니다.`);
        }
        break;
      }
      default:
        break;
    }
    emit();
  }

  /** Page start: the remembered open view (the layout is not remembered, so it is read from the view). */
  function startup() {
    const state = store.getState();
    const d = startupDecision({ viewId: state.selection.viewId, views: state.views, selection: state.selection });
    if (d.action === 'clear') {
      store.dispatch(actions.setViewId(null));
      notify('열어 두었던 보기를 찾을 수 없어, 지금 화면만 보여 드립니다.');
    } else if (d.action === 'adopt-all') {
      applyView(d.view);
      baseline = d.view;
    } else if (d.action === 'adopt-layout') {
      applying = true;
      try {
        store.dispatch(actions.setLayout(d.view.layout ? viewToScreen(d.view).layout : null));
      } finally {
        applying = false;
      }
      baseline = d.view;
    }
  }

  /** Start following the store. Safe to call once; waits for the first state if it has not arrived. */
  function start() {
    if (started || disposed) return;
    const begin = () => {
      started = true;
      startup();
      emit();
    };
    const unsubscribe = store.subscribe((state, prev, action) => {
      if (!started) {
        if (state.loaded) begin();
        return;
      }
      switch (action.type) {
        case 'sample/received':
        case 'status/changed':
        case 'warning/received':
        case 'connection/changed':
        case 'theme/set':
          return;
        default:
          break;
      }
      if (state.views !== prev.views || state.loaded !== prev.loaded) reconcile();
      else emit();
    });
    controller.dispose = () => {
      disposed = true;
      unsubscribe();
      listeners.clear();
    };
    if (store.getState().loaded) begin();
  }

  const controller = {
    status,
    /** @param {(s:ViewStatus)=>void} fn @returns {()=>void} */
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    start, open, save, saveAs, rename, remove, currentBody,
    /**
     * Pause opening views while something else (the edit mode) owns the screen. Returns the function that ends the pause.
     * @param {string} reason plain Korean, shown as the reason
     */
    lock(reason) {
      lockReason = reason;
      emit();
      return () => {
        if (lockReason === reason) {
          lockReason = null;
          emit();
        }
      };
    },
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
  return controller;
}
