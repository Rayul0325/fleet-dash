// The spec card (spec 6.3, 7.3): opened from a card header's spec summary or from a device chip
// (hover / long press), through `setSpecCardOpener`. Focus moves into the card and stays there, Escape
// closes it and gives the focus back to what opened it. Unknown fields say 알 수 없음; the battery
// section exists only for devices that have a battery. Every device string goes in as text.

import { h, icon, setChildren } from '../app/dom.js';
import { getSpecCardOpener, setSpecCardOpener } from '../app/extensions.js';
import { closeIcon } from './icons.js';
import { openLayer, placeNear } from './modal.js';
import { specCardModel } from './spec-model.js';

const REFRESH_MS = 1000;

/** The value of a measured line with its state mark. @param {import('./spec-model.js').ValueLine} line @param {boolean} stale */
function lineNode(line, stale) {
  const kids = [];
  if (line.text) kids.push(h('span', { class: `pn-val${line.dim ? ' is-dim' : ''}`, text: line.text }));
  if (line.flag) kids.push(h('span', { class: 'pn-flag', title: line.flag.title ?? '' }, line.flag.icon ? icon(line.flag.icon, 12) : null, line.flag.text));
  else if (!line.text) kids.push(h('span', { class: 'pn-flag', text: '알 수 없음' }));
  if (stale && line.text) kids.push(h('span', { class: 'pn-stale', text: '마지막으로 받은 값' }));
  return h('span', { class: 'pn-line', data: { state: line.state } }, ...kids);
}

/** @param {string} label @param {Node} value @param {string} key */
const item = (label, value, key) => h('div', { class: 'pn-spec-item', data: { key } }, h('dt', { text: label }), h('dd', null, value));

/** @param {import('./spec-model.js').SpecCardModel} m @returns {HTMLElement[]} */
function sections(m) {
  const out = [];
  if (m.notice) out.push(h('p', { class: 'pn-spec-notice', text: m.notice }));

  const list = h('dl', { class: 'pn-spec-list' });
  for (const r of m.rows) {
    let value;
    if (r.items) value = h('ul', { class: 'pn-spec-gpus' }, ...r.items.map((g) => h('li', { class: g.unknown ? 'is-unknown' : '', text: g.text })));
    else value = h('span', { class: r.unknown ? 'pn-unknown' : 'pn-val', text: r.text ?? '' });
    list.appendChild(item(r.label, value, r.key));
  }
  list.appendChild(item('저장장치', m.storage.length === 0
    ? h('span', { class: 'pn-unknown', text: '알 수 없음' })
    : h('ul', { class: 'pn-spec-gpus' }, ...m.storage.map((s) => h('li', null, h('span', { class: 'pn-vol', text: s.name, title: s.name }), lineNode(s.line, m.stale)))), 'storage'));
  out.push(list);

  out.push(h('h3', { class: 'pn-spec-sub', text: '지금 상태' }));
  out.push(h('dl', { class: 'pn-spec-list' }, item(m.uptime.label, lineNode(m.uptime.line, m.stale), 'uptime')));

  if (m.battery) {
    out.push(h('h3', { class: 'pn-spec-sub', text: '배터리' }));
    out.push(h('dl', { class: 'pn-spec-list', data: { section: 'battery' } }, ...m.battery.map((b) => item(b.label, lineNode(b.line, m.stale), `battery-${b.key}`))));
  }
  return out;
}

/**
 * @param {{store:any, clock:{now():number}}} fd
 * @returns {{destroy():void, close():void}}
 */
export function installSpecCard(fd) {
  const { store, clock } = fd;
  /** the opener that was installed before this module's own: put back on uninstall */
  const previousOpener = getSpecCardOpener();
  /** @type {null|{deviceId:string, layer:{close:(o?:{restoreFocus?:boolean})=>void, el:HTMLElement}, body:HTMLElement, dot:HTMLElement, title:HTMLElement, timer:any, off:()=>void}} */
  let open = null;

  function fill() {
    if (!open) return;
    const state = store.getState();
    const dev = state.devices.find((d) => d.id === open?.deviceId);
    if (!dev) {
      open.layer.close({ restoreFocus: false });
      return;
    }
    const m = specCardModel(dev, state.latest[dev.id], clock.now());
    open.dot.style.setProperty('--c', m.color);
    open.title.textContent = m.title;
    open.title.title = m.title;
    const scroll = open.body.scrollTop;
    setChildren(open.body, ...sections(m));
    open.body.scrollTop = scroll;
  }

  function close() {
    open?.layer.close({ restoreFocus: true });
  }

  setSpecCardOpener((deviceId, anchor) => {
    if (open && open.deviceId === deviceId) {
      close();
      return;
    }
    const dev = store.getState().devices.find((d) => d.id === deviceId);
    if (!dev) return;
    const dot = h('span', { class: 'pn-dot' });
    const title = h('h2', { class: 'pn-panel-title pn-spec-title' });
    const closeBtn = h('button', { class: 'icon-btn pn-close', attrs: { type: 'button', 'aria-label': '사양 카드 닫기' }, title: '닫기 (Esc)' }, closeIcon(14));
    const body = h('div', { class: 'pn-panel-body pn-spec-body' });
    const el = h('section', { class: 'pn-panel pn-spec', data: { device: deviceId } }, h('header', { class: 'pn-panel-head' }, dot, title, closeBtn), body);
    closeBtn.addEventListener('click', close);
    const layer = openLayer({
      el, opener: anchor, label: `${dev.displayName} 사양`, ignoreOutside: [anchor], initialFocus: closeBtn,
      onClose: () => {
        if (open) {
          clearInterval(open.timer);
          open.off();
          open = null;
        }
      },
    });
    const off = store.subscribe((s, p) => {
      if (s.devices !== p.devices) fill();
    });
    open = { deviceId, layer, body, dot, title, timer: setInterval(fill, REFRESH_MS), off };
    fill();
    placeNear(el, anchor, { align: 'left' });
  });

  return {
    close,
    destroy() {
      open?.layer.close({ restoreFocus: false });
      setSpecCardOpener(previousOpener);
    },
  };
}
