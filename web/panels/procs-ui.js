// The top-process tile (spec 7.4): registered for the `procs` chip.
//
// Live range: the current top list of each device from the `procs` live event, in CPU, memory or GPU
// order. Other ranges: the list of the moment the owner points at on a history chart on the same
// screen (`onTimeSelect`), asked from `/api/procs` (the snapshot nearest that time, kept once a minute).
// Process NAMES only. Every name goes in with textContent; the full name is the tooltip.

import { formatClock } from '../app/format.js';
import { h, setChildren, setText, toggleClass } from '../app/dom.js';
import { getTileRenderer, onTimeSelect, registerTileRenderer } from '../app/extensions.js';
import {
  activeMoment, columnFor, COLUMN_LABELS, CHOOSE_MOMENT_HINT, cpuText, effectiveSort, GPU_UNAVAILABLE, gpuText, hasGpu, normalizeSnapshot,
  orderedRows, ramText, reduceMoment, releasePin, SORT_LABELS, sortChoices,
} from './procs-model.js';

const CACHE_LIMIT = 200;
const FETCH_DEVICE_OK = (d) => d.series != null && d.status !== 'unsupported';

/**
 * @param {{store:any, api:any, bus:any}} fd
 * @returns {{destroy():void}}
 */
export function installProcs(fd) {
  const { store, api, bus } = fd;

  /** @type {Map<string, import('./procs-model.js').Snapshot>} */
  const live = new Map();
  /** @type {import('./procs-model.js').Moment|null} */
  let moment = null;
  /** @type {import('./procs-model.js').SortKey} */
  let sortPref = 'cpu';
  /** @type {Set<Instance>} */
  const instances = new Set();
  /** @type {Map<string, import('./procs-model.js').Snapshot|null>} */
  const cache = new Map();
  /** @type {Map<string, Promise<import('./procs-model.js').Snapshot|null>>} */
  const inflight = new Map();

  /** The nearest recorded snapshot of a device at a time, `null` when the hub has none within two minutes. */
  function request(deviceId, at) {
    const k = `${deviceId}|${at}`;
    if (cache.has(k)) return Promise.resolve(cache.get(k) ?? null);
    const running = inflight.get(k);
    if (running) return running;
    const p = api.procs({ device: deviceId, at }).then((raw) => {
      const snap = raw ? normalizeSnapshot(raw) : null;
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
      cache.set(k, snap);
      return snap;
    }).finally(() => inflight.delete(k));
    inflight.set(k, p);
    return p;
  }

  const renderAll = () => { for (const i of [...instances]) i.render(); };

  class Instance {
    /** @param {HTMLElement} body @param {any} ctx */
    constructor(body, ctx) {
      this.ctx = ctx;
      /** @type {Map<string, {status:'loading'|'done'|'error', at:number, snapshot?:any, code?:string}>} */
      this.fetches = new Map();
      /** @type {Map<string, ReturnType<typeof makeColumn>>} */
      this.columns = new Map();
      this.destroyed = false;
      this.choiceSig = '';

      this.seg = h('div', { class: 'seg pn-seg', attrs: { role: 'radiogroup', 'aria-label': '프로그램 정렬 기준' } });
      this.moment = h('span', { class: 'pn-moment' });
      this.release = h('button', { class: 'pn-btn', attrs: { type: 'button' }, text: '고정 풀기', title: '그래프 위를 가리키면 다시 따라 움직입니다' });
      this.release.addEventListener('click', () => {
        moment = releasePin(moment);
        renderAll();
      });
      this.bar = h('div', { class: 'pn-procs-bar' }, this.seg, this.moment, this.release);
      this.note = h('p', { class: 'pn-note' });
      this.cols = h('div', { class: 'pn-cols' });
      this.el = h('div', { class: 'pn-procs' }, this.bar, this.note, this.cols);
      setChildren(body, this.el);
    }

    /** @param {import('../app/classify.js').Device[]} devices */
    needFetch(devices, mom) {
      for (const d of devices) {
        if (!FETCH_DEVICE_OK(d)) continue;
        const cur = this.fetches.get(d.id);
        if (cur && cur.at === mom.ts) continue;
        const at = mom.ts;
        this.fetches.set(d.id, { status: 'loading', at });
        request(d.id, at).then(
          (snapshot) => {
            if (this.destroyed || this.fetches.get(d.id)?.at !== at) return;
            this.fetches.set(d.id, { status: 'done', at, snapshot });
            this.render();
          },
          (err) => {
            if (this.destroyed || this.fetches.get(d.id)?.at !== at) return;
            this.fetches.set(d.id, { status: 'error', at, code: err?.code ?? 'network' });
            this.render();
          },
        );
      }
    }

    render() {
      if (this.destroyed) return;
      const ctx = this.ctx;
      const devices = ctx.device ? [ctx.device] : ctx.devices;
      const now = ctx.now;
      const mom = ctx.range === 'live' ? null : activeMoment(moment, ctx.range);
      if (mom && ctx.visible) this.needFetch(devices, mom);

      const cols = devices.map((device) => ({
        device,
        col: columnFor({ device, range: ctx.range, now, live: live.get(device.id), moment: mom, fetch: this.fetches.get(device.id) }),
      }));
      const snaps = cols.flatMap((c) => (c.col.kind === 'rows' ? [c.col.snapshot] : []));
      const choices = sortChoices(snaps);
      const key = effectiveSort(sortPref, choices);

      // ---- bar: the order switch (only when there is a list to order), the chosen moment
      const showSeg = snaps.length > 0;
      this.seg.hidden = !showSeg;
      const sig = choices.join();
      if (sig !== this.choiceSig) {
        this.choiceSig = sig;
        setChildren(this.seg, ...choices.map((k) => {
          const b = h('button', { class: 'seg-btn', attrs: { type: 'button', role: 'radio', 'aria-checked': 'false' }, data: { sort: k }, text: SORT_LABELS[k] });
          b.addEventListener('click', () => {
            sortPref = k;
            renderAll();
          });
          return b;
        }));
      }
      for (const b of this.seg.children) b.setAttribute('aria-checked', String(/** @type {HTMLElement} */ (b).dataset.sort === key));
      if (mom) {
        setText(this.moment, `고른 시각 ${formatClock(mom.ts, { withDate: true, seconds: true })}${mom.pinned ? ' · 고정됨' : ''}`);
        this.release.hidden = !mom.pinned;
      } else {
        setText(this.moment, '');
        this.release.hidden = true;
      }
      this.moment.hidden = !mom;

      // ---- one line of explanation at the top
      const allHint = cols.length > 0 && cols.every((c) => c.col.kind === 'hint');
      let note = '';
      if (allHint) note = CHOOSE_MOMENT_HINT;
      else if (snaps.length > 0 && !choices.includes('gpu')) note = GPU_UNAVAILABLE;
      setText(this.note, note);
      this.note.hidden = !note;

      // ---- columns
      const multi = devices.length > 1;
      this.cols.hidden = allHint;
      toggleClass(this.cols, 'is-multi', multi);
      const wanted = new Set(devices.map((d) => d.id));
      for (const [id, c] of [...this.columns]) {
        if (!wanted.has(id)) {
          c.el.remove();
          this.columns.delete(id);
        }
      }
      cols.forEach(({ device, col }, i) => {
        let c = this.columns.get(device.id);
        if (!c) {
          c = makeColumn();
          this.columns.set(device.id, c);
        }
        c.update(device, col, key, multi);
        if (this.cols.children[i] !== c.el) this.cols.insertBefore(c.el, this.cols.children[i] ?? null);
      });
    }

    destroy() {
      this.destroyed = true;
      this.el.remove();
    }
  }

  const previous = getTileRenderer('procs');
  registerTileRenderer('procs', (body, ctx) => {
    const inst = new Instance(body, ctx);
    instances.add(inst);
    inst.render();
    return {
      update(c) {
        inst.ctx = c;
        inst.render();
      },
      destroy() {
        instances.delete(inst);
        inst.destroy();
      },
    };
  });

  const offProcs = bus.on('procs', (data) => {
    const snap = normalizeSnapshot(data);
    if (!snap || typeof data?.deviceId !== 'string') return;
    live.set(data.deviceId, snap);
    for (const i of [...instances]) {
      const c = i.ctx;
      if ((c.device ? [c.device] : c.devices).some((d) => d.id === data.deviceId)) i.render();
    }
  });
  const offTime = onTimeSelect((e) => {
    const next = reduceMoment(moment, e);
    if (next !== moment) {
      moment = next;
      renderAll();
    }
  });
  const offStore = store.subscribe((state, prev) => {
    if (state.selection.range !== prev.selection.range) moment = null;
  });

  return {
    destroy() {
      offProcs();
      offTime();
      offStore();
      for (const i of [...instances]) i.destroy();
      instances.clear();
      if (previous) registerTileRenderer('procs', previous);
    },
  };
}

// ---------------------------------------------------------------- one device column

/** The rows of one device with its own header, message and caption. */
function makeColumn() {
  const dot = h('span', { class: 'pn-dot' });
  const name = h('span', { class: 'pn-col-name' });
  const title = h('h4', { class: 'pn-col-title' }, dot, name);
  const msg = h('p', { class: 'pn-col-msg' });
  const heads = {
    name: h('th', { class: 'pn-c-name', attrs: { scope: 'col' }, text: COLUMN_LABELS.name }),
    cpu: h('th', { class: 'pn-c-num pn-c-cpu', attrs: { scope: 'col' }, text: COLUMN_LABELS.cpu }),
    ram: h('th', { class: 'pn-c-num pn-c-ram', attrs: { scope: 'col' }, text: COLUMN_LABELS.ram }),
    gpu: h('th', { class: 'pn-c-num pn-c-gpu', attrs: { scope: 'col' }, text: COLUMN_LABELS.gpu }),
  };
  const tbody = h('tbody');
  const table = h('table', { class: 'pn-table' }, h('thead', null, h('tr', null, heads.name, heads.cpu, heads.ram, heads.gpu)), tbody);
  const caption = h('p', { class: 'pn-caption' });
  const caption2 = h('p', { class: 'pn-caption' });
  const el = h('section', { class: 'pn-col' }, title, msg, table, caption, caption2);

  /** @type {HTMLElement[][]} */
  const cells = [];
  const ensure = (n) => {
    while (cells.length < n) {
      const c = [h('td', { class: 'pn-c-name' }), h('td', { class: 'pn-c-num pn-c-cpu' }), h('td', { class: 'pn-c-num pn-c-ram' }), h('td', { class: 'pn-c-num pn-c-gpu' })];
      cells.push(c);
      tbody.appendChild(h('tr', null, ...c));
    }
    while (cells.length > n) {
      cells.pop();
      tbody.lastElementChild?.remove();
    }
  };

  return {
    el,
    /**
     * @param {import('../app/classify.js').Device} device @param {import('./procs-model.js').Column} col
     * @param {import('./procs-model.js').SortKey} key @param {boolean} showTitle
     */
    update(device, col, key, showTitle) {
      el.dataset.device = device.id;
      el.dataset.kind = col.kind;
      title.hidden = !showTitle;
      dot.style.setProperty('--c', device.color);
      setText(name, device.displayName);
      name.title = device.displayName;

      let message = '';
      let tone = 'plain';
      let rows = null;
      let snap = null;
      if (col.kind === 'rows') {
        snap = col.snapshot;
        rows = orderedRows(snap, key);
        if (rows === null) {
          message = GPU_UNAVAILABLE;
          tone = 'dim';
        } else if (rows.length === 0) {
          message = key === 'gpu' ? '지금 GPU를 쓰는 프로그램이 없습니다.' : '이 순서로 보여 줄 프로그램이 없습니다.';
        }
      } else if (col.kind === 'message') {
        message = col.text;
        tone = col.tone;
      } else if (col.kind === 'loading') {
        message = '불러오는 중…';
        tone = 'dim';
      } else if (col.kind === 'hint') {
        message = CHOOSE_MOMENT_HINT;
        tone = 'dim';
      }
      setText(msg, message);
      msg.hidden = message === '';
      msg.dataset.tone = tone;

      const show = rows !== null && rows.length > 0;
      table.hidden = !show;
      if (show) {
        const withGpu = hasGpu(snap);
        table.dataset.sort = key;
        toggleClass(table, 'no-gpu', !withGpu);
        ensure(rows.length);
        rows.forEach((r, i) => {
          const c = cells[i];
          setText(c[0], r.name);
          c[0].title = r.name;
          setText(c[1], cpuText(r.cpu));
          setText(c[2], ramText(r.ram));
          setText(c[3], gpuText(r.gpu));
        });
      }
      const cap = col.kind === 'rows' && show ? col.caption : '';
      setText(caption, cap);
      caption.hidden = cap === '';
      const cap2 = col.kind === 'rows' && show ? col.note ?? '' : '';
      setText(caption2, cap2);
      caption2.hidden = cap2 === '';
    },
  };
}
