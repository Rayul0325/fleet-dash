// The read-only notice (what to do instead of changing here) and the list of addresses (browser).

import { h, setChildren } from '../app/dom.js';
import { copyLine, uid } from './ui.js';

/**
 * @param {import('./commands.js').GuidanceOption} option
 * @param {(message: string) => void} say
 */
function optionBody(option, say) {
  return [
    h('ol', { class: 'fd-set-steps' }, ...option.steps.map((s) => h('li', { text: s }))),
    ...option.lines.map((l) => copyLine(l, say)),
    ...option.notes.map((n) => h('p', { class: 'fd-set-note', text: n })),
  ];
}

/** @param {(message: string) => void} say */
export function createNotice(say) {
  const el = h('section', { class: 'fd-set-notice', attrs: { role: 'region', 'aria-labelledby': 'fd-set-notice-title' }, data: { part: 'readonly-notice' } });
  el.hidden = true;
  let key = '';
  return {
    el,
    /** @param {null|{headline:string, reason:string, options: import('./commands.js').GuidanceOption[]}} notice */
    update(notice) {
      if (!notice) {
        key = '';
        el.hidden = true;
        setChildren(el);
        return;
      }
      const k = JSON.stringify(notice);
      el.hidden = false;
      if (k === key) return; // same text: leave the page alone (a copied line stays selected)
      key = k;
      const main = notice.options.filter((o) => o.id !== 'tunnel');
      const tunnel = notice.options.find((o) => o.id === 'tunnel');
      setChildren(el,
        h('strong', { class: 'fd-set-notice-title', attrs: { id: 'fd-set-notice-title' }, text: notice.headline }),
        h('p', { class: 'fd-set-notice-reason', text: notice.reason }),
        h('p', { class: 'fd-set-notice-lead', text: '바꾸려면 아래 두 가지 방법 중 하나를 쓰세요.' }),
        h('div', { class: 'fd-set-notice-options' }, ...main.map((o, i) => h('div', { class: 'fd-set-notice-option', data: { option: o.id } },
          h('h4', { class: 'fd-set-h4', text: `${i + 1}. ${o.title}` }),
          ...optionBody(o, say)))),
        tunnel ? h('details', { class: 'fd-set-notice-tunnel', data: { option: tunnel.id } },
          h('summary', { text: tunnel.title }),
          ...optionBody(tunnel, say)) : null);
    },
  };
}

/** @param {(message: string) => void} say */
export function createAddressesSection(say) {
  const titleId = uid('addrtitle');
  const list = h('ul', { class: 'fd-set-addresses' });
  const note = h('p', { class: 'fd-set-note' });
  const empty = h('p', { class: 'fd-set-empty', text: '주소를 불러오지 못했습니다.' });
  const el = h('section', { class: 'fd-set-section', attrs: { 'aria-labelledby': titleId }, data: { section: 'addresses' } },
    h('h3', { class: 'fd-set-h3', attrs: { id: titleId }, text: '접속 주소' }),
    h('p', { class: 'fd-set-lead', text: '이 대시보드를 여는 주소입니다. 다른 기기의 브라우저에서 열 때는 테일스케일 주소를 복사해서 씁니다.' }),
    list, note, empty);
  let key = '';
  return {
    el,
    /** @param {Array<{url:string, loopback:boolean}>} addresses */
    update(addresses) {
      const k = addresses.map((a) => a.url).join('|');
      empty.hidden = addresses.length > 0;
      note.hidden = !(addresses.length > 0 && addresses.every((a) => a.loopback));
      note.textContent = '테일스케일 주소를 찾지 못해 이 컴퓨터에서만 열립니다.';
      if (k === key) return;
      key = k;
      setChildren(list, ...addresses.map((a) => h('li', { class: 'fd-set-address', data: { loopback: String(a.loopback) } },
        copyLine({ label: a.loopback ? '이 컴퓨터에서만 쓰는 주소' : '다른 기기에서 쓰는 주소', text: a.url }, say))));
    },
  };
}
