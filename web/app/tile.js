// One tile of the screen: frame (title, "모두 보기", form switch), the state of its content
// (측정 불가 / 아직 연결된 적 없음 / values) and one body per form. The three value states are
// drawn differently here and in the bodies; nothing is ever drawn as zero because it is missing.

import { CHIPS, FORMS, VALUE_LABELS } from './contract.js';
import { actions } from './store.js';
import { h, setChildren, setText, toggleClass, icon } from './dom.js';
import { allowedForms, compareLines, describeChip } from './metrics.js';
import { UNSUPPORTED_KIND_TEXT, awayNotice, classifyValue, deviceNotice } from './classify.js';
import { extraValue, failingNames, lineValue } from './tile-model.js';
import { deviceInk, variantColor } from './color.js';
import { getStorageHealthProvider, getTileMark, getTileRenderer } from './extensions.js';
import { CoresBody, ExtrasList, MeterBody, NumberBody } from './bodies.js';
import { LineBody } from './chart-body.js';
import { selectedDevices } from './selection.js';

const SUB_LABEL = { rx: '받기', tx: '보내기' };

export class TileView {
  /**
   * @param {any} env shared services
   * @param {import('./layout.js').LayoutTile & {titleMode?:string}} desc
   */
  constructor(env, desc) {
    this.env = env;
    this.desc = desc;
    this.visible = false;
    this.destroyed = false;
    this.bodyKind = '';
    this.bodySig = '';
    this.body = null;
    this.extras = null;
    this.footer = null;

    this.title = h('h3', { class: 'tile-title' });
    this.titleText = h('span', { class: 'tt-text' });
    this.dot = h('span', { class: 'tt-dot' });
    this.marks = h('span', { class: 'tile-marks' });
    this.title.append(this.dot, this.titleText, this.marks);
    this.more = h('button', { class: 'tile-more', attrs: { type: 'button' }, on: { click: () => this.env.store.dispatch(actions.toggleTileExpanded(this.desc.key)) } });
    this.select = h('select', { class: 'form-select', attrs: { 'aria-label': '표시 형태' }, on: { change: (e) => this.env.store.dispatch(actions.setTileForm(this.desc.key, e.target.value)) } });
    this.selectWrap = h('span', { class: 'form-select-wrap' }, this.select, icon('chevron', 12));
    this.tools = h('div', { class: 'tile-tools' }, this.more, this.selectWrap);
    this.notice = h('div', { class: 'tile-notice' });
    this.content = h('div', { class: 'tile-content' });
    this.el = h('article', { class: 'tile', data: { key: desc.key, chip: desc.chip } },
      h('header', { class: 'tile-head' }, this.title, this.tools), this.notice, this.content);
    this.formOptionsSig = '';
  }

  /** @param {import('./layout.js').LayoutTile & {titleMode?:string}} desc */
  setDescriptor(desc) {
    this.desc = desc;
    this.el.dataset.key = desc.key;
  }

  /** Show the mark a module registered for this tile (`setTileMark`), or none. */
  applyMark() {
    const mark = getTileMark(this.desc.key);
    const node = mark?.node ?? null;
    if (node) {
      if (this.marks.firstChild !== node || this.marks.childNodes.length !== 1) setChildren(this.marks, node);
      this.el.dataset.mark = mark?.shape ?? '';
    } else {
      if (this.marks.firstChild) setChildren(this.marks);
      delete this.el.dataset.mark;
    }
  }

  /** Is this tile showing the data of the device? (so a sample of another device can skip it) @param {string} deviceId */
  concerns(deviceId) {
    return this.desc.deviceId === null || this.desc.deviceId === deviceId;
  }

  /** @param {boolean} v */
  setVisible(v) {
    const was = this.visible;
    this.visible = v;
    if (v && !was) this.update();
    this.body?.setVisible?.(v);
    if (this.procs) this.procs.update(this.ctx());
  }

  /** @private */
  ctx() {
    const state = this.env.store.getState();
    const d = this.desc;
    return {
      key: d.key, chip: d.chip, sub: d.sub, mode: state.selection.mode, range: state.selection.range,
      device: d.deviceId ? state.devices.find((x) => x.id === d.deviceId) ?? null : null,
      devices: d.deviceId === null ? selectedDevices(state.selection, state.devices) : [],
      state, now: this.env.clock.now(), visible: this.visible,
    };
  }

  /** Recompute everything this tile shows from the store. Cheap when nothing changed. */
  update() {
    if (this.destroyed) return;
    const ctx = this.ctx();
    const { state } = ctx;
    const d = this.desc;
    const colors = this.env.colors();
    const expanded = !!state.tiles.expanded[d.key];
    const isCompare = d.deviceId === null;
    const chipLabel = CHIPS[d.chip]?.label ?? d.chip;
    const subLabel = d.sub ? SUB_LABEL[d.sub] : '';

    // ---- title
    let title;
    if (d.titleMode === 'device' && ctx.device) title = ctx.device.displayName;
    else if (d.titleMode === 'both' && ctx.device) title = `${ctx.device.displayName} · ${chipLabel}`;
    else title = subLabel ? `${chipLabel} · ${subLabel}` : chipLabel;
    setText(this.titleText, title);
    this.title.title = title;
    this.applyMark();
    const showDot = (d.titleMode === 'device' || d.titleMode === 'both') && ctx.device;
    toggleClass(this.dot, 'is-on', !!showDot);
    if (showDot) this.dot.style.setProperty('--c', deviceInk(/** @type {any} */ (ctx.device).color, state.theme));

    // ---- model
    /** @type {any} */
    let model;
    if (d.chip === 'procs') model = { kind: 'procs' };
    else if (isCompare) model = this.compareModel(ctx, colors);
    else model = this.deviceModel(ctx, colors, expanded);

    // ---- frame: tools
    const forms = allowedForms(d.chip, state.selection.mode);
    const formSig = `${forms.join()}|${d.form}`;
    if (formSig !== this.formOptionsSig) {
      this.formOptionsSig = formSig;
      setChildren(this.select, ...forms.map((f) => h('option', { text: FORMS[/** @type {keyof typeof FORMS} */ (f)] ?? f, attrs: { value: f, selected: f === d.form } })));
      this.select.value = d.form;
    }
    toggleClass(this.selectWrap, 'is-hidden', forms.length < 2);
    const hidden = model.hidden ?? 0;
    toggleClass(this.more, 'is-hidden', hidden <= 0 && !expanded);
    setText(this.more, expanded ? '접기' : '모두 보기');
    this.more.setAttribute('aria-pressed', String(expanded));
    this.more.title = expanded ? '주요 항목만 보기' : `나머지 ${hidden}개 더 보기`;

    // ---- notice (device level, for layouts without a card header)
    let noticeText = '';
    if (ctx.device && d.titleMode !== 'none') {
      const n = deviceNotice(ctx.device, ctx.now);
      if (n.kind !== 'online' && n.kind !== 'connecting') noticeText = n.detail ? `${n.text} · ${n.detail}` : n.text;
    }
    setText(this.notice, noticeText);
    toggleClass(this.notice, 'is-on', !!noticeText);
    toggleClass(this.el, 'is-offline', !!ctx.device && deviceNotice(ctx.device, ctx.now).dim);

    // ---- body
    this.el.dataset.form = d.form;
    this.el.dataset.kind = model.kind;
    this.ensureBody(model, ctx);
    this.applyBody(model, ctx);
    this.lastModel = model;
  }

  // ---------------------------------------------------------------- models

  /** @private */
  deviceModel(ctx, colors, expanded) {
    const { device, state } = ctx;
    const d = this.desc;
    if (!device) return { kind: 'unsupported', hidden: 0 };
    const entry = state.latest[device.id];
    if (device.series == null) return { kind: device.status === 'unsupported' ? 'kind-unsupported' : 'never', hidden: 0 };
    const spec = describeChip(d.chip, device, { expanded });
    const form = d.form;
    const mkItem = (line, band) => ({
      id: line.id, deviceId: device.id, names: line.names, agg: line.agg, label: line.label, unit: line.unit, variant: line.variant,
      color: variantColor(device.color, line.variant, colors.surface), band, deviceName: device.displayName,
      value: lineValue(line, device, entry), failing: failingNames(line, device, entry),
    });
    const items = spec.lines.map((l) => mkItem(l, spec.lines.length <= 2));
    const rows = (spec.meterRows ?? spec.lines).map((l) => ({ ...mkItem(l, false), detail: this.detailFor(spec, l, device, entry) }));
    const extras = spec.extras.map((e) => ({ id: e.id, label: e.label, ...extraValue(e, device, entry) }));
    const coreItems = spec.coreNames.map((n, i) => ({ id: n, label: `코어 ${i}`, value: lineValue({ id: n, label: '', names: [n], agg: 'single', unit: '%', variant: 0 }, device, entry) }));
    const hasAnything = items.length > 0 || (d.chip === 'disk' && rows.length > 0);
    if (form === 'cores') {
      if (coreItems.length === 0) return { kind: 'unsupported', hidden: 0 };
      return { kind: 'cores', hidden: 0, cores: coreItems, color: deviceInk(device.color, state.theme), extras, spec, device, items };
    }
    if (!hasAnything) return { kind: 'unsupported', hidden: 0 };
    return { kind: form, hidden: spec.hidden, items, rows, extras, spec, device, unit: spec.unit, color: deviceInk(device.color, state.theme) };
  }

  /** Size text next to a volume row ("245 GB / 494 GB"). @private */
  detailFor(spec, line, device, entry) {
    if (spec.chip !== 'disk') return undefined;
    const ex = spec.extras.find((e) => e.id === `${line.id}-size`);
    return ex ? extraValue(ex, device, entry).text : undefined;
  }

  /** @private */
  compareModel(ctx, colors) {
    const { devices, state } = ctx;
    const d = this.desc;
    const items = [];
    const quiet = [];
    for (const dev of devices) {
      const lines = compareLines(d.chip, d.sub, dev);
      const entry = state.latest[dev.id];
      if (lines.length === 0) {
        quiet.push({ id: `quiet:${dev.id}`, label: dev.displayName, color: deviceInk(dev.color, state.theme), unit: '', deviceName: dev.displayName,
          value: { state: dev.series != null ? 'unsupported' : dev.status === 'unsupported' ? 'kind' : 'never', value: null, lastGoodAt: null } });
        continue;
      }
      for (const line of lines) {
        const label = lines.length > 1 ? `${dev.displayName} · ${line.label}` : dev.displayName;
        items.push({
          id: `${dev.id}:${line.id}`, deviceId: dev.id, names: line.names, agg: line.agg, label, unit: line.unit, variant: line.variant,
          color: variantColor(dev.color, line.variant, colors.surface), band: false, deviceName: dev.displayName,
          value: lineValue(line, dev, entry), failing: failingNames(line, dev, entry),
          // a compare tile has no device of its own, so a device that is not online is marked on its row
          away: awayNotice(dev, ctx.now),
        });
      }
    }
    const unit = items[0]?.unit ?? (d.chip === 'net' || d.chip === 'disk' ? 'B/s' : '%');
    if (devices.length === 0) return { kind: 'unsupported', hidden: 0 };
    const form = d.form === 'meter' ? 'meter' : 'line';
    return { kind: form, hidden: 0, items, quiet, rows: [...items, ...quiet].map((i) => ({ ...i, detail: undefined })), extras: [], unit };
  }

  // ---------------------------------------------------------------- body lifecycle

  /** @private */
  ensureBody(model, ctx) {
    const sig = `${model.kind}|${this.env.colors().surface}`;
    if (sig === this.bodySig) return;
    this.destroyBody();
    this.bodySig = sig;
    this.bodyKind = model.kind;
    const content = this.content;
    const d = this.desc;
    switch (model.kind) {
      case 'procs': {
        const host = h('div', { class: 'procs-host' });
        const factory = getTileRenderer('procs');
        if (factory) {
          this.procs = factory(host, ctx);
        } else {
          setChildren(host, h('div', { class: 'tile-note', text: '프로그램 목록을 표시할 수 없습니다' }));
        }
        setChildren(content, host);
        this.body = null;
        break;
      }
      case 'unsupported':
      case 'kind-unsupported':
      case 'never': {
        const never = model.kind === 'never';
        const text = never ? VALUE_LABELS.neverConnected : model.kind === 'kind-unsupported' ? UNSUPPORTED_KIND_TEXT : VALUE_LABELS.unsupported;
        setChildren(content, h('div', { class: `state-body is-${model.kind}` },
          icon(never ? 'dots' : 'dash', 16), h('span', { text })));
        this.body = null;
        break;
      }
      case 'line': {
        this.body = new LineBody(this.env, { tileKey: d.key, chip: d.chip, deviceId: d.deviceId, onMax: () => this.env.onChartMax(this) });
        // Auxiliary rows under the chart: volume usage (storage) or the devices that cannot show this (compare).
        this.aux = (d.chip === 'disk' && d.deviceId) || d.deviceId === null ? new MeterBody() : null;
        this.footer = d.deviceId ? this.makeFooter(d.chip) : null;
        this.extras = d.chip === 'disk' || d.deviceId === null ? null : new ExtrasList();
        setChildren(content, this.body.el, this.aux?.el, this.extras?.el, this.footer);
        this.body.setVisible(this.visible);
        break;
      }
      case 'meter': {
        this.body = new MeterBody();
        this.extras = d.chip === 'disk' || d.deviceId === null ? null : new ExtrasList();
        this.footer = d.deviceId ? this.makeFooter(d.chip) : null;
        setChildren(content, this.body.el, this.extras?.el, this.footer);
        break;
      }
      case 'number': {
        this.body = new NumberBody(this.env, { tileKey: d.key });
        this.extras = d.chip === 'disk' ? null : new ExtrasList();
        this.footer = this.makeFooter(d.chip);
        setChildren(content, this.body.el, this.extras?.el, this.footer);
        this.body.setVisible(this.visible);
        break;
      }
      case 'cores': {
        this.body = new CoresBody();
        this.extras = new ExtrasList();
        setChildren(content, this.body.el, this.extras.el);
        break;
      }
      default:
        break;
    }
  }

  /** Storage health rows come from a module (`setStorageHealthProvider`); without one the footer stays empty. @private */
  makeFooter(chip) {
    if (chip !== 'disk') return null;
    return h('div', { class: 'tile-footer' });
  }

  /** @private */
  applyBody(model, ctx) {
    const d = this.desc;
    const now = ctx.now;
    switch (model.kind) {
      case 'procs':
        this.procs?.update(ctx);
        break;
      case 'line':
        this.body.update({ items: model.items, range: ctx.range, unit: model.unit, sharedMax: undefined });
        this.aux?.update({ rows: d.deviceId === null ? model.quiet : model.rows.filter((r) => r.id.startsWith('vol-')), now });
        this.extras?.update(model.extras);
        break;
      case 'meter':
        this.body.update({ rows: model.rows, now });
        this.extras?.update(model.extras);
        break;
      case 'number': {
        const [primary, ...rest] = model.items.length ? model.items : [model.rows[0]];
        if (primary) this.body.update({ primary, others: rest.map((r) => ({ ...r, detail: undefined })), range: ctx.range, now });
        this.extras?.update(model.extras);
        break;
      }
      case 'cores':
        this.body.update({ cores: model.cores, color: model.color, now });
        this.extras?.update(model.extras);
        break;
      default:
        break;
    }
    if (this.footer) {
      const provider = getStorageHealthProvider();
      const node = provider && model.device ? provider(model.device, ctx.state) : null;
      if (node) {
        if (this.footer.firstChild !== node) setChildren(this.footer, node);
      } else if (this.footer.firstChild) {
        setChildren(this.footer);
      }
    }
    void d;
  }

  /** @private */
  destroyBody() {
    this.body?.destroy?.();
    this.body = null;
    this.aux?.destroy?.();
    this.aux = null;
    this.procs?.destroy();
    this.procs = null;
    this.extras = null;
    this.footer = null;
    this.bodySig = '';
  }

  /** Periodic refresh: relative times, the moving x range of live charts. */
  tick() {
    if (!this.visible) return;
    this.update();
  }

  /** @returns {number|null} */
  currentMax() {
    return this.bodyKind === 'line' ? this.body?.currentMax?.() ?? null : null;
  }

  /** @param {number|null} max */
  setSharedMax(max) {
    if (this.bodyKind === 'line') this.body?.setSharedMax(max);
  }

  destroy() {
    this.destroyed = true;
    this.destroyBody();
    this.el.remove();
  }
}

// `classifyValue` is re-exported for the screen check that inspects tile states in the page.
export { classifyValue };
