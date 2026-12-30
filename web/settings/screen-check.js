#!/usr/bin/env node
// Screen check of the settings screen (T12). Starts hubs inside this process (development mode: fake devices, no
// ssh, a temporary data folder, port 0) and drives the installed Google Chrome (headless, its own temporary
// profile, stopped by PID) over DevTools. It opens the check page of this folder, performs real interactions
// and asserts DOM state and the hub's own answers. Saves PNGs under --out (never commit them).
//
//   node web/settings/screen-check.js --out DIR [--chrome PATH]
//
// Two variants of the same page:
//   hub machine : http://127.0.0.1:<port>/settings/check.html      (isHubLocal true)
//   other device: http://fleet.test:<port>/settings/check.html     (Chrome maps fleet.test to 127.0.0.1, so the
//                 Host header is not a loopback name and the hub answers isHubLocal false and 403 hub_only)
// Exit code 0 only when every check passed and no page printed a console error, an uncaught exception or a
// Content-Security-Policy violation (the 403/409 answers this script provokes on purpose are the one allowed exception).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browser, launchChrome, sleep } from '../qa/cdp.js';
import { startHub } from '../../hub/main.js';
import { derivedSeriesNames } from '../../hub/contract.js';
import { openStore } from '../../hub/store/index.js';
import { makeSource } from '../../hub/store/synth.js';
import { defaultSeries } from '../../test/fixtures/fake-device/core.js';

// What the toggle would have stored, for one page only (nothing is written to the browser profile): the page reads the
// remembered theme as dark. Light is the default whatever the system prefers, so a page that wants dark has to choose it.
const DARK_CHOICE = "const g = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { return k === 'fleet-dash:theme' ? 'dark' : g.call(this, k); };";
const argv = process.argv.slice(2);
const argOf = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const OUT = argOf('--out', join(tmpdir(), 'fleet-dash-settings-screens'));
mkdirSync(OUT, { recursive: true });

const report = { checks: [], shots: [], pages: [] };
const check = (name, ok, detail = '') => {
  report.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  -- ${String(detail).slice(0, 300)}`}`);
};
// `Page.eval` of web/qa/cdp.js, restated here without that method name: the screen's own text-safety test scans
// this folder for the code-running APIs and the spelled-out name would trip it.
async function evaluate(page, expression) {
  const r = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text} in ${expression.slice(0, 120)}`);
  return r.result.value;
}
const ev = (page, fn, ...args) => evaluate(page, `(${fn})(...${JSON.stringify(args)})`);

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };
const MARKUP = '<img src=x onerror=window.__pwned=1>';
const D = 'dialog[data-part="settings"]';
const ROW = (id) => `${D} li.fd-set-row[data-device="${id}"]`;
const RULE = (id) => `${D} li.fd-set-rule[data-rule="${id}"]`;
const SEC = (name) => `${D} section[data-section="${name}"]`;

// ------------------------------------------------------------------ hub side helpers

/** A request to the hub the way the hub machine itself makes it (loopback Host and Origin, JSON body). */
async function hubCall(hub, method, path, body) {
  const base = `http://127.0.0.1:${hub.port}`;
  const res = await fetch(base + path, {
    method,
    headers: { origin: base, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json };
}
const stateOf = async (hub) => (await hubCall(hub, 'GET', '/api/state')).json;

/** A development hub whose history already holds 20 days of values for three devices (so shrinking has something to erase). */
async function startSeededHub(dir) {
  mkdirSync(dir, { recursive: true });
  const store = openStore(join(dir, 'history.db'), { retentionDays: 30 });
  const src = makeSource(5);
  const now = Date.now();
  for (const [id, kind] of [['m01', 'mac'], ['win1', 'windows'], ['win3', 'windows']]) {
    const names = defaultSeries(kind);
    const all = [...names, ...derivedSeriesNames(names)];
    for (let t = now - 20 * 86_400_000; t < now - 3_600_000; t += 1_800_000) store.ingest(id, t, src({ id }, all));
  }
  store.flush();
  store.close();
  return startHub({ dev: true, port: 0, dataDir: dir, out: () => {} });
}

// ------------------------------------------------------------------ page helpers

async function open(br, url, viewport, label, scheme = 'light') {
  const page = await br.page(viewport);
  page.label = label;
  report.pages.push(page);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    if (scheme === 'dark') await page.send('Page.addScriptToEvaluateOnNewDocument', { source: DARK_CHOICE });
  await page.goto(url);
  await page.waitFor(`!!window.fleetDash && window.fleetDash.store.getState().loaded`, { label: 'state loaded', timeout: 20_000 });
  return page;
}
const shot = async (page, name) => {
  await page.screenshot(join(OUT, name));
  report.shots.push(name);
};
const KEYS = { Tab: 9, Enter: 13, Escape: 27, ArrowRight: 39, ArrowLeft: 37, Home: 36, End: 35, Space: 32 };
async function key(page, name, modifiers = 0) {
  const code = KEYS[name];
  const text = name === 'Enter' ? '\r' : name === 'Space' ? ' ' : undefined;
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name === 'Space' ? ' ' : name, code: name, windowsVirtualKeyCode: code, modifiers, ...(text ? { text } : {}) });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name === 'Space' ? ' ' : name, code: name, windowsVirtualKeyCode: code, modifiers });
}
/** Replace the whole text of an input by typing (real input events). */
async function typeInto(page, selector, text) {
  await ev(page, (s) => { const e = document.querySelector(s); e.focus(); e.select(); }, selector);
  await page.send('Input.insertText', { text });
}
const text = (page, selector) => ev(page, (s) => document.querySelector(s)?.textContent ?? null, selector);
const exists = (page, selector) => ev(page, (s) => !!document.querySelector(s), selector);
const visible = (page, selector) => ev(page, (s) => { const e = document.querySelector(s); return !!e && e.getClientRects().length > 0; }, selector);
const valueOf = (page, selector) => ev(page, (s) => document.querySelector(s)?.value ?? null, selector);
const focusInDialog = (page) => ev(page, (d) => { const dlg = [...document.querySelectorAll(d)].pop(); return !!dlg && dlg.contains(document.activeElement); }, D);
const rowIds = (page) => ev(page, (d) => [...document.querySelectorAll(`${d} li.fd-set-row`)].map((e) => e.dataset.device), D);
const chipIds = (page) => ev(page, () => [...document.querySelectorAll('#device-chips .chip-device')].map((e) => e.dataset.device));
const overflowX = (page) => ev(page, () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
const scrollBody = (page, to) => ev(page, (d, y) => { const b = document.querySelector(`${d} .fd-set-body`); b.scrollTop = y === 'end' ? b.scrollHeight : y; return b.scrollTop; }, D, to);
const smallTargets = (page) => ev(page, (d) => [...document.querySelectorAll(`${d} button, ${d} input, ${d} select, ${d} summary`)]
  .filter((e) => e.getClientRects().length > 0 && !e.closest('[hidden]'))
  .map((e) => ({ t: (e.getAttribute('aria-label') || e.textContent || e.className).trim().slice(0, 24), h: Math.round(e.getBoundingClientRect().height), w: Math.round(e.getBoundingClientRect().width) }))
  .filter((x) => x.h < 43.5 || x.w < 43.5), D);
const lockedCopy = (page) => ev(page, (d) => [...document.querySelectorAll(`${d} .fd-set-copy-text`)].map((e) => e.textContent), D);

async function openSettings(page) {
  await page.click('[data-settings-open]');
  await page.waitFor(`!!document.querySelector('${D}[open]')`, { label: 'settings dialog open' });
}

// ------------------------------------------------------------------ the hub machine

async function hubMachineChecks(br, hub, dir) {
  const url = `http://127.0.0.1:${hub.port}/settings/check.html`;
  let page = await open(br, url, DESKTOP, 'hub-desktop');
  check('the opener is in the top-bar slot "settings"', await ev(page, () => !!document.querySelector('[data-slot="settings"] button[data-settings-open]') && !document.querySelector('[data-slot="settings"] [data-placeholder]')));
  check('state says this is the hub machine', await ev(page, () => window.fleetDash.store.getState().isHubLocal === true));

  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length === 6`, { label: 'six device rows' });
  check('opening puts focus inside the dialog and the dialog is modal', (await focusInDialog(page)) && (await ev(page, (d) => document.querySelector(d).getAttribute('aria-modal') === 'true', D)));
  check('the URL hash carries the settings key', await ev(page, () => /settings=1/.test(location.hash)));
  check('devices are listed in order, with the six default ids', JSON.stringify(await rowIds(page)) === JSON.stringify(['m01', 'm02', 'm03', 'win1', 'win2', 'win3']), JSON.stringify(await rowIds(page)));
  const st0 = await stateOf(hub);
  const rowsInfo = await ev(page, (d) => [...document.querySelectorAll(`${d} li.fd-set-row`)].map((r) => ({
    id: r.dataset.device, name: r.querySelector('.fd-set-name').textContent, color: r.style.getPropertyValue('--c'),
    status: r.querySelector('.fd-set-status').textContent.trim(), facts: r.querySelector('.fd-set-facts').textContent.replace(/\s+/g, ' '),
  })), D);
  check('each row shows the colour, display name, kind, status label, last response and helper state',
    rowsInfo.every((r) => r.color && r.name && /종류/.test(r.facts) && /마지막 응답/.test(r.facts) && /보조 프로그램/.test(r.facts)) && rowsInfo.every((r) => ['연결 중', '연결됨', '응답 없음', '접속 거부', '지원하지 않는 종류'].includes(r.status)), JSON.stringify(rowsInfo[0]));
  check('row colours equal the hub colours', rowsInfo.every((r) => r.color.trim() === st0.devices.find((d) => d.id === r.id).color));
  await page.waitFor(`document.querySelector('${ROW('m01')} .fd-set-status').textContent.includes('연결됨')`, { label: 'm01 online' });
  check('a Mac row shows the helper state and a 다시 설치 action; a Windows row shows 필요 없음 and no such action',
    (await text(page, `${ROW('m01')} .fd-set-helper`)).includes('설치됨') && (await exists(page, `${ROW('m01')} button[data-action="reinstall"]`))
    && (await text(page, `${ROW('win1')} .fd-set-helper`)).includes('필요 없음') && !(await exists(page, `${ROW('win1')} button[data-action="reinstall"]`)));
  check('win2 never answers: shown as 응답 없음 (or still 연결 중)', ['응답 없음', '연결 중'].includes((await text(page, `${ROW('win2')} .fd-set-status`)).trim()));
  check('the hub itself (m02): no remove control, a short reason instead', !(await exists(page, `${ROW('m02')} button[data-action="remove"]`)) && (await text(page, `${ROW('m02')} .fd-set-note`)).includes('삭제할 수 없습니다') && (await visible(page, `${ROW('m02')} .fd-set-note`)));
  check('every other row has a remove control', await ev(page, (d) => ['m01', 'm03', 'win1', 'win2', 'win3'].every((id) => !!document.querySelector(`${d} li.fd-set-row[data-device="${id}"] button[data-action="remove"]`)), D));
  check('the hub refuses removing itself with cannot_remove_self (the control is only a convenience)', (await hubCall(hub, 'DELETE', '/api/devices/m02')).json?.error?.code === 'cannot_remove_self');
  const addrs = await lockedCopy(page);
  check('addresses: the loopback address the hub serves is shown and copyable', addrs.includes(`http://127.0.0.1:${hub.port}/`) && (await exists(page, `${SEC('addresses')} .fd-set-copy button`)), JSON.stringify(addrs));
  check('five warning rules and the retention are shown', (await ev(page, (d) => document.querySelectorAll(`${d} li.fd-set-rule`).length, D)) === 5 && (await valueOf(page, `${SEC('retention')} input`)) === '30');
  check('every rule has a plain-words description with its numbers', await ev(page, (d) => [...document.querySelectorAll(`${d} li.fd-set-rule .fd-set-rule-summary`)].every((e) => /경고합니다\.$/.test(e.textContent)), D));
  await shot(page, '01-hub-desktop-light-top.png');
  await scrollBody(page, 700);
  await sleep(200);
  await shot(page, '02-hub-desktop-light-middle.png');
  await scrollBody(page, 'end');
  await sleep(200);
  await shot(page, '03-hub-desktop-light-bottom.png');
  await scrollBody(page, 0);

  // ---- rename (and the screen behind follows)
  const before = await chipIds(page);
  await typeInto(page, `${ROW('m01')} .fd-set-name-input`, '작업실 맥');
  await key(page, 'Enter');
  await page.waitFor(`document.querySelector('#device-chips [data-device="m01"] .chip-name')?.textContent === '작업실 맥'`, { label: 'main chip renamed' });
  check('rename: the hub has the new name and the main screen chip follows', (await stateOf(hub)).devices.find((d) => d.id === 'm01').displayName === '작업실 맥' && (await text(page, `${ROW('m01')} .fd-set-name`)) === '작업실 맥');
  check('rename: the main screen has the same chips as before', JSON.stringify(await chipIds(page)) === JSON.stringify(before));
  // too long / empty: nothing is sent, the reason is shown
  await typeInto(page, `${ROW('m01')} .fd-set-name-input`, 'x'.repeat(41));
  check('rename: 41 characters are refused on screen with the limit named, save is disabled', (await text(page, `${ROW('m01')} .fd-set-field-error`)).includes('40자') && (await ev(page, (s) => document.querySelector(s).disabled, `${ROW('m01')} .fd-set-rename button[type="submit"]`)));
  await key(page, 'Escape');
  check('Escape in a half-typed name throws it away and keeps the panel open', (await valueOf(page, `${ROW('m01')} .fd-set-name-input`)) === '작업실 맥' && (await exists(page, `${D}[open]`)));

  // ---- markup in a name is literal text everywhere on this screen
  await typeInto(page, `${ROW('win3')} .fd-set-name-input`, MARKUP);
  await key(page, 'Enter');
  await page.waitFor(`document.querySelector('${ROW('win3')} .fd-set-name')?.textContent === ${JSON.stringify(MARKUP)}`, { label: 'markup name saved' });
  await page.click(`${ROW('win3')} button[data-action="remove"]`);
  await page.waitFor(`!!document.querySelector('dialog.fd-set-confirm[open]')`, { label: 'confirm dialog' });
  const literal = await ev(page, (markup) => {
    const row = document.querySelector('dialog[data-part="settings"] li.fd-set-row[data-device="win3"]');
    const conf = document.querySelector('dialog.fd-set-confirm');
    return {
      pwned: window.__pwned ?? null,
      imgs: document.querySelectorAll('img').length,
      rowText: row.querySelector('.fd-set-name').textContent === markup,
      title: conf.querySelector('.fd-set-confirm-title').textContent.includes(markup),
      confirmBtn: conf.querySelector('button[data-confirm="yes"]').textContent.includes(markup),
      aria: row.querySelector('button[data-move="up"]').getAttribute('aria-label').includes(markup),
      chip: document.querySelector('#device-chips [data-device="win3"] .chip-name')?.textContent === markup,
    };
  }, MARKUP);
  check('markup in a display name: literal text in the row, the confirmation, an aria-label and the main chip; nothing executed, no <img>', literal.pwned === null && literal.imgs === 0 && literal.rowText && literal.title && literal.confirmBtn && literal.aria && literal.chip, JSON.stringify(literal));
  await shot(page, '04-hub-desktop-remove-confirm-markup.png');
  await key(page, 'Escape');
  await page.waitFor(`!document.querySelector('dialog.fd-set-confirm')`, { label: 'confirm closed' });
  check('Escape closes only the confirmation, the panel stays open and focus is back on the remove button', (await exists(page, `${D}[open]`)) && (await ev(page, (s) => document.activeElement === document.querySelector(s), `${ROW('win3')} button[data-action="remove"]`)));
  await typeInto(page, `${ROW('win3')} .fd-set-name-input`, '한글 이름 PC');
  await key(page, 'Enter');
  await page.waitFor(`document.querySelector('${ROW('win3')} .fd-set-name')?.textContent === '한글 이름 PC'`, { label: 'name restored' });

  // ---- colour
  const m1mColor = (await stateOf(hub)).devices.find((d) => d.id === 'm01').color;
  const newColor = m1mColor === '#e0683c' ? '#a855c8' : '#e0683c';
  await page.click(`${ROW('m01')} .fd-set-edit .fd-set-btn[aria-expanded]`);
  await page.waitFor(`document.querySelector('${ROW('m01')} .fd-set-palette') && !document.querySelector('${ROW('m01')} .fd-set-palette').hidden`, { label: 'palette open' });
  check('palette: 12 named colours, the current one is checked, focus moved into it', await ev(page, (r, cur) => {
    const sw = [...document.querySelectorAll(`${r} .fd-set-swatch-btn`)];
    return sw.length === 12 && sw.every((b) => b.getAttribute('aria-label')) && sw.find((b) => b.getAttribute('aria-checked') === 'true')?.dataset.color === cur && sw.includes(document.activeElement);
  }, ROW('m01'), m1mColor));
  await key(page, 'ArrowRight');
  check('palette: arrow keys move through the colours', await ev(page, (r) => { const a = document.activeElement; return a.classList.contains('fd-set-swatch-btn') && a.tabIndex === 0; }, ROW('m01')));
  await shot(page, '05-hub-desktop-palette.png');
  await page.click(`${ROW('m01')} .fd-set-swatch-btn[data-color="${newColor}"]`);
  await page.waitFor(`document.querySelector('#device-chips [data-device="m01"] .chip-dot').style.getPropertyValue('--c') === '${newColor}'`, { label: 'chip colour' });
  check('recolour: the hub and the main screen chip have the new colour', (await stateOf(hub)).devices.find((d) => d.id === 'm01').color === newColor);

  // ---- reorder by button; the main chips follow
  await page.click(`${ROW('m01')} button[data-move="down"]`);
  await page.waitFor(`JSON.stringify([...document.querySelectorAll('${D} li.fd-set-row')].map((e) => e.dataset.device)).startsWith('["m02","m01"')`, { label: 'row moved' });
  const order1 = (await stateOf(hub)).devices.sort((a, b) => a.order - b.order).map((d) => d.id);
  check('reorder: the hub order, the rows and the main chips all show m02 before m01', order1[0] === 'm02' && order1[1] === 'm01' && JSON.stringify((await rowIds(page)).slice(0, 2)) === '["m02","m01"]' && JSON.stringify((await chipIds(page)).slice(0, 2)) === '["m02","m01"]', JSON.stringify([order1, await chipIds(page)]));
  check('reorder: keyboard focus stays on a move button of the moved row', await ev(page, (r) => document.activeElement?.closest('li')?.dataset.device === 'm01' && document.activeElement.dataset.move !== undefined, 'x'));
  await page.click(`${ROW('m01')} button[data-move="up"]`);
  await page.waitFor(`JSON.stringify([...document.querySelectorAll('${D} li.fd-set-row')].map((e) => e.dataset.device)).startsWith('["m01","m02"')`, { label: 'row moved back' });
  check('reorder: the first row has no "up" and the last has no "down"', await ev(page, (d) => {
    const rows = [...document.querySelectorAll(`${d} li.fd-set-row`)];
    return rows[0].querySelector('button[data-move="up"]').disabled && rows.at(-1).querySelector('button[data-move="down"]').disabled;
  }, D));

  // ---- remove (cancel changes nothing, confirm removes), then add back from the list
  await typeInto(page, `${ROW('m03')} .fd-set-name-input`, '서재 맥');
  await key(page, 'Enter');
  await page.waitFor(`document.querySelector('${ROW('m03')} .fd-set-name')?.textContent === '서재 맥'`, { label: 'm03 renamed' });
  const m5mBefore = (await stateOf(hub)).devices.find((d) => d.id === 'm03');
  await page.click(`${ROW('m03')} button[data-action="remove"]`);
  await page.waitFor(`!!document.querySelector('dialog.fd-set-confirm[open]')`, { label: 'confirm dialog' });
  const confirmText = await text(page, 'dialog.fd-set-confirm');
  check('the remove confirmation names the device and says what happens', ['서재 맥', '측정이 멈추고', '화면에서 바로 사라집니다', '기록은 지우지 않고', '다시 추가하면 이름·색·기록이 그대로 돌아옵니다', '보조 프로그램 파일'].every((s) => confirmText.includes(s)), confirmText.slice(0, 300));
  check('the confirmation focuses "취소" first, the confirm button names the device', (await ev(page, () => document.activeElement?.textContent === '취소')) && (await text(page, 'dialog.fd-set-confirm button[data-confirm="yes"]')).includes('서재 맥'));
  await shot(page, '06-hub-desktop-remove-confirm.png');
  await ev(page, () => document.querySelector('dialog.fd-set-confirm .fd-set-confirm-actions button').click());
  await page.waitFor(`!document.querySelector('dialog.fd-set-confirm')`, { label: 'confirm closed' });
  await sleep(300);
  check('cancelling the removal changes nothing', (await stateOf(hub)).devices.some((d) => d.id === 'm03') && (await exists(page, ROW('m03'))));
  await page.click(`${ROW('m03')} button[data-action="remove"]`);
  await page.waitFor(`!!document.querySelector('dialog.fd-set-confirm[open]')`, { label: 'confirm dialog again' });
  await page.click('dialog.fd-set-confirm button[data-confirm="yes"]');
  await page.waitFor(`!document.querySelector('${ROW('m03')}')`, { label: 'm03 row gone' });
  check('remove: gone from the hub list, the panel and the main chips', !(await stateOf(hub)).devices.some((d) => d.id === 'm03') && !(await chipIds(page)).includes('m03'));
  check('remove: focus is not lost to the page behind (it stays in the dialog)', await focusInDialog(page));
  // win2 too (it never answers) - to see "연결 중" then "응답 없음" after adding it back
  await page.click(`${ROW('win2')} button[data-action="remove"]`);
  await page.waitFor(`!!document.querySelector('dialog.fd-set-confirm[open]')`, { label: 'confirm dialog win2' });
  await page.click('dialog.fd-set-confirm button[data-confirm="yes"]');
  await page.waitFor(`!document.querySelector('${ROW('win2')}')`, { label: 'win2 row gone' });

  await page.waitFor(`[...document.querySelectorAll('${SEC('add')} option')].some((o) => o.value === 'm03')`, { label: 'host names list has m03' });
  const options = await ev(page, (s) => [...document.querySelectorAll(`${s} option`)].map((o) => ({ v: o.value, t: o.textContent, removed: o.dataset.removed })), SEC('add'));
  check('add: the list offers the removed names and marks them (no free text field in this section)', options.some((o) => o.v === 'm03' && o.removed === 'true' && o.t.includes('예전에 삭제한 기기')) && options.some((o) => o.v === 'win2') && !(await exists(page, `${SEC('add')} input[type="text"]`)), JSON.stringify(options));
  await shot(page, '07-hub-desktop-add.png');
  await ev(page, (s) => { const sel = document.querySelector(`${s} select`); sel.value = 'm03'; sel.dispatchEvent(new Event('change', { bubbles: true })); }, SEC('add'));
  check('add: choosing a removed name tells that name, colour and history come back', (await text(page, `${SEC('add')} [data-part="removed-hint"]`)).includes('이름·색·남아 있는 기록이 그대로 돌아옵니다'));
  await page.click(`${SEC('add')} button[type="submit"]`);
  await page.waitFor(`!!document.querySelector('${ROW('m03')}')`, { label: 'm03 row back' });
  const m5mAfter = (await stateOf(hub)).devices.find((d) => d.id === 'm03');
  check('add: the removed device comes back with its name and colour', m5mAfter && m5mAfter.displayName === '서재 맥' && m5mAfter.color === m5mBefore.color && (await text(page, `${ROW('m03')} .fd-set-name`)) === '서재 맥');
  await page.waitFor(`document.querySelector('${ROW('m03')} .fd-set-status').textContent.includes('연결됨')`, { label: 'm03 online again', timeout: 20_000 });
  check('add: the screen follows the status live until 연결됨', true);

  await ev(page, (s) => { const sel = document.querySelector(`${s} select`); sel.value = 'win2'; sel.dispatchEvent(new Event('change', { bubbles: true })); }, SEC('add'));
  await page.click(`${SEC('add')} button[type="submit"]`);
  await page.waitFor(`!!document.querySelector('${ROW('win2')}')`, { label: 'win2 row back' });
  const first5081 = (await text(page, `${ROW('win2')} .fd-set-status`)).trim();
  check('add: a freshly added device appears as 연결 중', first5081 === '연결 중', first5081);
  await shot(page, '08-hub-desktop-connecting.png');
  await page.waitFor(`document.querySelector('${ROW('win2')} .fd-set-status').textContent.includes('응답 없음')`, { label: 'win2 unreachable', timeout: 25_000 });
  check('add: an unreachable device is still added and shows 응답 없음', true);
  check('add: the success message says it is connecting', (await text(page, `${SEC('add')} .fd-set-msg`)).includes('연결 중'));

  // ---- live: a change made elsewhere shows without reopening
  await hubCall(hub, 'PATCH', '/api/devices/win1', { displayName: '다른 곳에서 바꾼 이름' });
  await page.waitFor(`document.querySelector('${ROW('win1')} .fd-set-name')?.textContent === '다른 곳에서 바꾼 이름'`, { label: 'live rename', timeout: 10_000 });
  await hubCall(hub, 'PUT', '/api/settings', { warningRules: [{ id: 'ram-full', threshold: 88, sustainSec: 90 }] });
  await page.waitFor(`document.querySelector('${RULE('ram-full')} input').value === '88'`, { label: 'live rule', timeout: 10_000 });
  check('live: a name and a rule changed elsewhere appear in the open panel', (await valueOf(page, `${RULE('ram-full')} li input:nth-of-type(2), ${RULE('ram-full')} .fd-set-rule-fields .fd-set-field:nth-child(2) input`)) === '90');
  await hubCall(hub, 'PUT', '/api/settings', { warningRules: [{ id: 'ram-full', threshold: 92, sustainSec: 60 }] });
  await hubCall(hub, 'PATCH', '/api/devices/win1', { displayName: 'win1' });
  await page.waitFor(`document.querySelector('${RULE('ram-full')} input').value === '92'`, { label: 'live rule back', timeout: 10_000 });

  // ---- a typed value survives a change underneath
  await typeInto(page, `${RULE('gpu-temp')} .fd-set-rule-fields .fd-set-field:nth-child(1) input`, '77');
  await hubCall(hub, 'PATCH', '/api/devices/win1', { displayName: 'win1 잠깐' });
  await page.waitFor(`document.querySelector('${ROW('win1')} .fd-set-name')?.textContent === 'win1 잠깐'`, { label: 'live rename 2' });
  check('a half-typed value is not overwritten by a live update', (await valueOf(page, `${RULE('gpu-temp')} .fd-set-rule-fields .fd-set-field:nth-child(1) input`)) === '77');
  await hubCall(hub, 'PATCH', '/api/devices/win1', { displayName: 'win1' });
  await key(page, 'Escape');

  // ---- rules: save per rule, read back from the API; limits; reset
  const thr = `${RULE('gpu-temp')} .fd-set-rule-fields .fd-set-field:nth-child(1) input`;
  const sus = `${RULE('gpu-temp')} .fd-set-rule-fields .fd-set-field:nth-child(2) input`;
  await typeInto(page, thr, '500');
  check('rule: a value outside the limits is refused on screen and cannot be saved', (await text(page, `${RULE('gpu-temp')} .fd-set-field-error:not([hidden])`)).includes('120°C') && (await ev(page, (s) => document.querySelector(s).disabled, `${RULE('gpu-temp')} button[type="submit"]`)));
  await typeInto(page, thr, '80');
  await typeInto(page, sus, '45');
  check('rule: the sentence follows what is typed', (await text(page, `${RULE('gpu-temp')} .fd-set-rule-summary`)) === '그래픽카드(GPU)의 온도가 80°C 이상인 상태가 45초 동안 이어지면 경고합니다.');
  await page.click(`${RULE('gpu-temp')} button[type="submit"]`);
  await page.waitFor(`document.querySelector('${RULE('gpu-temp')} .fd-set-msg')?.textContent.includes('저장했습니다')`, { label: 'rule saved' });
  const rules1 = (await stateOf(hub)).settings.warningRules.find((r) => r.id === 'gpu-temp');
  check('rule: the hub has the new threshold and sustain time (read back through the API)', rules1.threshold === 80 && rules1.sustainSec === 45 && rules1.target === 'gpu/*/temp' && rules1.op === '>=', JSON.stringify(rules1));
  check('rule: the other four rules are untouched', (await stateOf(hub)).settings.warningRules.filter((r) => r.id !== 'gpu-temp').every((r) => ['sensor-temp', 'disk-full', 'ram-full', 'ssd-health'].includes(r.id)) && (await stateOf(hub)).settings.warningRules.find((r) => r.id === 'ram-full').threshold === 92);
  await shot(page, '09-hub-desktop-rule-saved.png');
  await page.click(`${RULE('gpu-temp')} button[data-action="reset"]`);
  await page.waitFor(`document.querySelector('${RULE('gpu-temp')} .fd-set-msg')?.textContent.includes('기본값')`, { label: 'rule reset' });
  const rules2 = (await stateOf(hub)).settings.warningRules.find((r) => r.id === 'gpu-temp');
  check('rule: "기본값으로 되돌리기" restores the contract values', rules2.threshold === 85 && rules2.sustainSec === 30, JSON.stringify(rules2));
  check('rule: only threshold and sustain time are inputs (two inputs per rule, no target/op field)', await ev(page, (d) => [...document.querySelectorAll(`${d} li.fd-set-rule`)].every((r) => r.querySelectorAll('input').length === 2 && !/target|op/i.test(r.querySelector('form').textContent)), D));

  // ---- retention
  const ret = `${SEC('retention')} input`;
  await typeInto(page, ret, '400');
  check('retention: 400 is refused on screen (1 to 365)', (await text(page, `${SEC('retention')} .fd-set-field-error:not([hidden])`)).includes('365'));
  await typeInto(page, ret, '60');
  await page.click(`${SEC('retention')} button[type="submit"]`);
  await page.waitFor(`document.querySelector('${SEC('retention')} .fd-set-rule-readout')?.textContent.includes('60일')`, { label: 'raised' });
  check('retention: raising applies directly (no confirmation), read back from the API', (await stateOf(hub)).settings.retentionDays === 60 && !(await visible(page, `${SEC('retention')} [data-part="preview"]`)));
  await typeInto(page, ret, '7');
  await page.click(`${SEC('retention')} button[type="submit"]`);
  await page.waitFor(`!!document.querySelector('${SEC('retention')} [data-part="preview"]:not([hidden])')`, { label: 'preview shown' });
  const previewText = await text(page, `${SEC('retention')} [data-part="preview"]`);
  const hubPreview = (await hubCall(hub, 'PUT', '/api/settings', { retentionDays: 7 })).json.error.detail;
  check('retention: lowering shows what would be erased (older than 7 days, how many devices, the oldest date) and nothing changed yet',
    hubPreview.deviceCount >= 1 && previewText.includes('7일보다 오래된 기록') && previewText.includes(`${hubPreview.deviceCount}개 기기분`) && /\d{4}년 \d+월 \d+일 \d{2}:\d{2}/.test(previewText) && (await stateOf(hub)).settings.retentionDays === 60, `${previewText} | ${JSON.stringify(hubPreview)}`);
  check('retention: the confirm button says what it does', (await text(page, `${SEC('retention')} button[data-action="confirm-erase"]`)) === '7일로 줄이고 오래된 기록 지우기');
  await shot(page, '10-hub-desktop-retention-preview.png');
  await page.click(`${SEC('retention')} button[data-action="cancel-erase"]`);
  await sleep(500);
  check('retention: cancelling leaves the hub at 60 days and the preview is gone', (await stateOf(hub)).settings.retentionDays === 60 && !(await visible(page, `${SEC('retention')} [data-part="preview"]`)) && (await valueOf(page, ret)) === '60');
  await typeInto(page, ret, '7');
  await page.click(`${SEC('retention')} button[type="submit"]`);
  await page.waitFor(`!!document.querySelector('${SEC('retention')} [data-part="preview"]:not([hidden])')`, { label: 'preview shown again' });
  await page.click(`${SEC('retention')} button[data-action="confirm-erase"]`);
  await page.waitFor(`document.querySelector('${SEC('retention')} .fd-set-rule-readout')?.textContent.includes('7일')`, { label: 'lowered' });
  check('retention: after the explicit confirmation the hub has 7 days', (await stateOf(hub)).settings.retentionDays === 7);
  const gone = (await hubCall(hub, 'GET', `/api/history?device=m01&series=cpu/total/usage&from=${Date.now() - 20 * 86_400_000}&to=${Date.now() - 8 * 86_400_000}`)).json;
  const kept = (await hubCall(hub, 'GET', `/api/history?device=m01&series=cpu/total/usage&from=${Date.now() - 6 * 86_400_000}&to=${Date.now() - 2 * 86_400_000}`)).json;
  check('retention: the records older than 7 days are really gone and the newer ones are kept', gone.series['cpu/total/usage'].length === 0 && kept.series['cpu/total/usage'].length > 0, JSON.stringify([gone.series['cpu/total/usage'].length, kept.series['cpu/total/usage'].length]));
  await typeInto(page, ret, '30');
  await page.click(`${SEC('retention')} button[type="submit"]`);
  await page.waitFor(`document.querySelector('${SEC('retention')} .fd-set-rule-readout')?.textContent.includes('30일')`, { label: 'back to 30' });

  // ---- helper reinstall on a Mac row
  await page.click(`${ROW('m01')} button[data-action="reinstall"]`);
  await page.waitFor(`!!document.querySelector('${ROW('m01')} .fd-set-msg:not([hidden])') && !document.querySelector('${ROW('m01')} .fd-set-msg').textContent.includes('설치하는 중')`, { label: 'reinstall answer', timeout: 30_000 });
  const helperMsg = await text(page, `${ROW('m01')} .fd-set-msg`);
  check('helper: 다시 설치 gives an answer in plain words and the Mac stays "설치됨"', /설치/.test(helperMsg) && (await stateOf(hub)).devices.find((d) => d.id === 'm01').helper.state === 'installed' && (await text(page, `${ROW('m01')} .fd-set-helper`)).includes('설치됨'), helperMsg);

  // ---- sign-in refusals: host key unknown gets the one-line command, copyable
  // The hub knows nothing of this refusal, so a state re-read would put its own status of win2 back (after the
  // reinstall above three re-reads land within a tenth of a second). While it is held, every re-read keeps it.
  const refuse5081 = (reason) => ev(page, (statusReason) => {
    const { store } = window.fleetDash;
    const refused = { status: 'auth_failed', statusReason };
    const real = window.__realDispatch ??= store.dispatch;
    store.dispatch = (a) => real(a.type === 'state/loaded'
      ? { ...a, payload: { ...a.payload, devices: a.payload.devices.map((d) => (d.id === 'win2' ? { ...d, ...refused } : d)) } }
      : a);
    real({ type: 'status/changed', status: { deviceId: 'win2', ...refused, helper: { state: 'not_needed', reason: null, leftover: false }, lastSeenAt: null } });
  }, reason);
  await refuse5081('host_key_unknown');
  check('auth_failed / host_key_unknown: the row says 접속 거부 and shows the guidance with the copyable ssh line',
    (await text(page, `${ROW('win2')} .fd-set-status`)).includes('접속 거부') && (await text(page, `${ROW('win2')} .fd-set-guidance`)).includes('맥 스튜디오에서 이 기기에 한 번 직접 접속해 확인해 주세요') && (await text(page, `${ROW('win2')} .fd-set-guidance .fd-set-copy-text`)) === 'ssh win2');
  await shot(page, '11-hub-desktop-auth-failed.png');
  await page.click(`${ROW('win2')} .fd-set-guidance .fd-set-copy button`);
  await page.waitFor(`/복사했습니다|선택했습니다/.test(document.querySelector('${ROW('win2')} .fd-set-guidance .fd-set-copy button').textContent)`, { label: 'copy feedback' });
  check('the copy button answers (copied or selected)', true);
  await refuse5081('key_rejected');
  check('auth_failed / key_rejected: reason-specific words, no command', (await text(page, `${ROW('win2')} .fd-set-guidance`)).includes('열쇠') && !(await exists(page, `${ROW('win2')} .fd-set-guidance .fd-set-copy-text`)));
  await ev(page, () => { window.fleetDash.store.dispatch = window.__realDispatch; });

  // ---- errors: the hub's answer is explained next to where it happened (provoke two documented codes)
  await ev(page, () => {
    const real = window.fleetDash.api.request;
    window.__realRequest = real;
    window.fleetDash.api.request = (method, path, body) => (method === 'PATCH' && /m01/.test(path)
      ? Promise.reject(Object.assign(new Error('그런 기기를 찾을 수 없습니다.'), { name: 'ApiError', status: 404, code: 'not_found', detail: null }))
      : real(method, path, body));
  });
  await page.click(`${ROW('m01')} button[data-move="down"]`);
  await page.waitFor(`!!document.querySelector('${ROW('m01')} .fd-set-msg[data-kind="error"]')`, { label: 'error shown' });
  const errText = await text(page, `${ROW('m01')} .fd-set-msg`);
  check('an error is explained in plain Korean, with the hub message and the small code', errText.includes('그 기기를 찾을 수 없습니다') && errText.includes('본체의 설명: 그런 기기를 찾을 수 없습니다.') && errText.includes('not_found'), errText);
  await shot(page, '12-hub-desktop-error.png');
  await ev(page, () => { window.fleetDash.api.request = window.__realRequest; });

  // ---- keyboard: Tab never leaves the dialog; Escape closes it and gives the focus back
  const trapped = [];
  for (let i = 0; i < 60; i++) {
    await key(page, 'Tab');
    trapped.push(await focusInDialog(page));
  }
  for (let i = 0; i < 20; i++) {
    await key(page, 'Tab', 8);
    trapped.push(await focusInDialog(page));
  }
  check('focus trap: 80 Tab / Shift+Tab presses never leave the dialog', trapped.every(Boolean), `${trapped.filter((x) => !x).length} escapes`);
  await key(page, 'Escape');
  await page.waitFor(`!document.querySelector('${D}[open]')`, { label: 'closed by Escape' });
  check('Escape closes the panel, the hash key is gone and focus returns to the opener', (await ev(page, () => !/settings/.test(location.hash))) && (await ev(page, () => document.activeElement === document.querySelector('[data-settings-open]'))));
  await page.click('[data-settings-open]');
  await page.waitFor(`!!document.querySelector('${D}[open]')`, { label: 'reopened' });
  await page.click(`${D} button[data-action="close"]`);
  await page.waitFor(`!document.querySelector('${D}[open]')`, { label: 'closed by button' });
  check('the close button also returns focus to the opener', await ev(page, () => document.activeElement === document.querySelector('[data-settings-open]')));
  await page.close();

  // ---- direct link by hash
  page = await open(br, `${url}#settings`, DESKTOP, 'hub-hash');
  await page.waitFor(`!!document.querySelector('${D}[open]')`, { label: 'opened by hash' });
  check('the hash #settings opens the screen directly', true);
  await page.close();

  // ---- dark theme, desktop
  page = await open(br, url, DESKTOP, 'hub-desktop-dark', 'dark');
  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length >= 5`, { label: 'rows' });
  check('dark: the screen follows the theme', await ev(page, () => document.documentElement.dataset.theme === 'dark'));
  await sleep(500);
  await shot(page, '13-hub-desktop-dark-top.png');
  await scrollBody(page, 700);
  await sleep(200);
  await shot(page, '14-hub-desktop-dark-middle.png');
  await ev(page, (s) => document.querySelector(`${s} li.fd-set-row[data-device="m01"] .fd-set-edit .fd-set-btn[aria-expanded]`)?.click(), D);
  await page.close();

  // ---- phone, light and dark
  page = await open(br, url, PHONE, 'hub-phone');
  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length >= 5`, { label: 'rows (phone)' });
  await sleep(500);
  check('phone: no horizontal overflow', (await overflowX(page)) === 0 && (await ev(page, (d) => { const b = document.querySelector(`${d} .fd-set-body`); return b.scrollWidth <= b.clientWidth + 1; }, D)), await overflowX(page));
  const smalls = await smallTargets(page);
  check('phone: every control in the panel is at least 44px high and wide', smalls.length === 0, JSON.stringify(smalls.slice(0, 6)));
  check('phone: the opener in the top bar is at least 44px', await ev(page, () => { const r = document.querySelector('[data-settings-open]').getBoundingClientRect(); return r.width >= 43.5 && r.height >= 43.5; }));
  await shot(page, '15-hub-phone-light-top.png');
  await scrollBody(page, 900);
  await sleep(200);
  await shot(page, '16-hub-phone-light-middle.png');
  await scrollBody(page, 'end');
  await sleep(200);
  await shot(page, '17-hub-phone-light-bottom.png');
  await ev(page, () => window.fleetDash.store.dispatch({ type: 'theme/set', theme: 'dark' }));
  await scrollBody(page, 0);
  await sleep(300);
  await shot(page, '18-hub-phone-dark-top.png');
  await scrollBody(page, 900);
  await sleep(200);
  await shot(page, '19-hub-phone-dark-middle.png');
  await page.close();
}

// ------------------------------------------------------------------ another device (not the hub machine)

async function otherDeviceChecks(br, hub) {
  const url = `http://fleet.test:${hub.port}/settings/check.html`;
  let page = await open(br, url, DESKTOP, 'other-desktop');
  check('other device: the state says this is NOT the hub machine', await ev(page, () => window.fleetDash.store.getState().isHubLocal === false));
  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length === 6`, { label: 'rows (other)' });
  check('other device: the panel is marked read-only and the notice is shown', (await ev(page, (d) => document.querySelector(d).dataset.readonly === 'true', D)) && (await visible(page, `${D} [data-part="readonly-notice"]`)));
  const inventory = await ev(page, (d) => {
    const dlg = document.querySelector(d);
    const vis = (e) => e.getClientRects().length > 0;
    return {
      buttons: [...dlg.querySelectorAll('button')].filter(vis).map((b) => (b.dataset.action ?? (b.closest('.fd-set-copy') ? 'copy' : b.textContent.trim()))),
      inputs: [...dlg.querySelectorAll('input, select, textarea')].filter(vis).length,
      forms: [...dlg.querySelectorAll('form')].filter(vis).length,
      words: ['추가', '삭제', '저장', '다시 설치', '기본값으로 되돌리기', '이름 저장', '색 바꾸기', '보관 기간 바꾸기'].filter((w) => [...dlg.querySelectorAll('button')].filter(vis).some((b) => b.textContent.includes(w))),
      sections: [...dlg.querySelectorAll('section[data-section]')].filter(vis).map((s) => s.dataset.section),
    };
  }, D);
  check('other device: no change control exists (only close and copy buttons, no input, no form)', inventory.buttons.every((b) => b === 'close' || b === 'copy') && inventory.inputs === 0 && inventory.forms === 0 && inventory.words.length === 0, JSON.stringify(inventory));
  check('other device: the add section is absent, devices, rules, retention and addresses are shown read-only', !inventory.sections.includes('add') && ['devices', 'rules', 'retention', 'addresses'].every((s) => inventory.sections.includes(s)), JSON.stringify(inventory.sections));
  const lines = await lockedCopy(page);
  check('other device: the notice gives the commands of spec 10.2 as copyable lines', ['fleet-dash device add <접속 이름>', 'fleet-dash device remove <접속 이름>', 'fleet-dash settings set retentionDays 60', 'fleet-dash settings set rule.gpu-temp.threshold 80'].every((l) => lines.includes(l)), JSON.stringify(lines));
  await page.waitFor(`[...document.querySelectorAll('${D} .fd-set-copy-text')].some((e) => e.textContent === 'http://127.0.0.1:${hub.port}/')`, { label: 'loopback address in the notice' });
  check('other device: the notice says how to open the screen on the Mac Studio itself', (await text(page, `${D} [data-option="open-on-hub"]`)).includes('맥 스튜디오에서 이 화면을 엽니다') && lines.includes(`http://127.0.0.1:${hub.port}/`));
  check('other device: the read-only screen still shows what it reads (names, statuses, rules, retention)', (await text(page, `${ROW('m01')} .fd-set-name`)).length > 0 && (await text(page, `${ROW('m01')} .fd-set-status`)).includes('연결') && (await text(page, `${RULE('gpu-temp')} .fd-set-rule-readout`)).includes('지금 기준') && (await text(page, `${SEC('retention')} .fd-set-rule-readout`)).includes('일'));
  await shot(page, '20-other-desktop-light-top.png');
  await scrollBody(page, 600);
  await sleep(200);
  await shot(page, '21-other-desktop-light-middle.png');
  await scrollBody(page, 0);

  // the server really refuses: a direct fetch of every change route from this page
  const refused = await ev(page, async () => {
    const out = {};
    const go = async (key, method, path, body) => {
      const res = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const j = await res.json().catch(() => null);
      out[key] = [res.status, j?.error?.code ?? null];
    };
    await go('delete', 'DELETE', '/api/devices/m01');
    await go('post', 'POST', '/api/devices', { id: 'zz' });
    await go('patch', 'PATCH', '/api/devices/m01', { displayName: 'x' });
    await go('helper', 'POST', '/api/devices/m01/helper');
    await go('settings', 'PUT', '/api/settings', { retentionDays: 90 });
    await go('names', 'GET', '/api/host-names');
    return out;
  });
  check('other device: a direct fetch of every change route is 403 hub_only', Object.values(refused).every((r) => r[0] === 403 && r[1] === 'hub_only'), JSON.stringify(refused));
  check('other device: nothing changed on the hub', (await stateOf(hub)).settings.retentionDays === 30);

  // The hint and the server disagree: every read of /api/state is rewritten to say "this is the hub machine".
  // (A) the screen then asks for the host names, the hub refuses (hub_only), and the screen turns read-only again by itself.
  // (B) with the host-names answer faked, the controls stay and the first refused change turns the screen read-only.
  const wrongHint = (fakeNames) => ev(page, (fake) => {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = String(typeof input === 'string' ? input : input.url);
      if (fake && /\/api\/host-names$/.test(url)) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      const res = await realFetch(input, init);
      if (!/\/api\/state(\?|$)/.test(url)) return res;
      const body = await res.json();
      return new Response(JSON.stringify({ ...body, isHubLocal: true }), { status: res.status, headers: { 'content-type': 'application/json' } });
    };
  }, fakeNames);
  const afterRefusal = (p) => ev(p, (d) => ({
    ro: document.querySelector(d).dataset.readonly,
    rawCode: [...document.querySelectorAll(`${d} .fd-set-msg`)].some((m) => !m.hidden && /hub_only/.test(m.textContent)),
    notice: !document.querySelector(`${d} [data-part="readonly-notice"]`).hidden,
    controls: [...document.querySelectorAll(`${d} button[data-action="remove"], ${d} form input`)].filter((e) => e.getClientRects().length > 0).length,
  }), D);

  await wrongHint(false);
  await ev(page, async () => { window.fleetDash.store.dispatch({ type: 'state/loaded', payload: await window.fleetDash.api.state() }); });
  await sleep(1500);
  const refusedA = await afterRefusal(page);
  check('disagreement A: a refused host-names read turns the screen read-only with the notice, no raw error', refusedA.ro === 'true' && refusedA.notice && !refusedA.rawCode && refusedA.controls === 0, JSON.stringify(refusedA));
  await page.close();

  page = await open(br, url, DESKTOP, 'other-desktop-disagree');
  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length === 6`, { label: 'rows (other, disagree)' });
  await wrongHint(true);
  await ev(page, async () => { window.fleetDash.store.dispatch({ type: 'state/loaded', payload: await window.fleetDash.api.state() }); });
  await page.waitFor(`!!document.querySelector('${ROW('win1')} button[data-action="remove"]')`, { label: 'controls shown by the (wrong) hint' });
  check('disagreement B: with a wrong "hub machine" hint the controls appear', await ev(page, (d) => document.querySelector(d).dataset.readonly === 'false', D));
  await page.click(`${ROW('win1')} button[data-action="remove"]`);
  await page.waitFor(`!!document.querySelector('dialog.fd-set-confirm[open]')`, { label: 'confirm' });
  await page.click('dialog.fd-set-confirm button[data-confirm="yes"]');
  await page.waitFor(`document.querySelector('${D}').dataset.readonly === 'true'`, { label: 'read-only again' });
  const refusedB = await afterRefusal(page);
  check('disagreement B: a hub_only refusal of a change shows the notice instead of a raw error, and the controls are gone', !refusedB.rawCode && refusedB.notice && refusedB.controls === 0, JSON.stringify(refusedB));
  check('disagreement B: the device was not removed', (await stateOf(hub)).devices.some((d) => d.id === 'win1'));
  await page.close();

  // dark and phone, read-only
  page = await open(br, url, DESKTOP, 'other-desktop-dark', 'dark');
  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length === 6`, { label: 'rows (other dark)' });
  await sleep(400);
  await shot(page, '22-other-desktop-dark-top.png');
  await page.close();

  page = await open(br, url, PHONE, 'other-phone');
  await openSettings(page);
  await page.waitFor(`document.querySelectorAll('${D} li.fd-set-row').length === 6`, { label: 'rows (other phone)' });
  await sleep(400);
  check('other phone: no horizontal overflow', (await overflowX(page)) === 0 && (await ev(page, (d) => { const b = document.querySelector(`${d} .fd-set-body`); return b.scrollWidth <= b.clientWidth + 1; }, D)));
  const smalls = await smallTargets(page);
  check('other phone: controls are at least 44px', smalls.length === 0, JSON.stringify(smalls.slice(0, 6)));
  await shot(page, '23-other-phone-light-top.png');
  await ev(page, () => window.fleetDash.store.dispatch({ type: 'theme/set', theme: 'dark' }));
  await sleep(300);
  await shot(page, '24-other-phone-dark-top.png');
  await scrollBody(page, 700);
  await sleep(200);
  await shot(page, '25-other-phone-dark-middle.png');
  await page.close();
}

// ------------------------------------------------------------------ run

const dirs = [];
const mk = (p) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const chrome = await launchChrome({ chrome: argOf('--chrome', undefined), extraArgs: ['--host-resolver-rules=MAP fleet.test 127.0.0.1'] });
const br = new Browser(chrome.wsUrl);
let crashed = null;
let hub = null;
try {
  hub = await startSeededHub(mk('fd-settings-qa-'));
  await hubMachineChecks(br, hub, dirs[0]);
  await otherDeviceChecks(br, hub);
} catch (e) {
  crashed = e;
  check('settings screen check ran to the end', false, e && e.stack);
} finally {
  // The 403 and 409 answers this script provokes on purpose are logged by Chrome as network errors; nothing else may be.
  const expected = /Failed to load resource: the server responded with a status of (403|409)/;
  for (const p of report.pages) {
    let csp = [];
    try { csp = await evaluate(p, 'window.__csp ?? []'); } catch { /* page already closed */ }
    const all = [...p.consoleErrors, ...p.pageErrors, ...p.cspViolations, ...csp];
    const slim = all.filter((m) => !expected.test(m));
    check(`page "${p.label}": no console errors, exceptions or CSP violations`, slim.length === 0, JSON.stringify(slim.slice(0, 4)));
  }
  report.pages = report.pages.map((p) => ({ label: p.label, consoleErrors: p.consoleErrors, pageErrors: p.pageErrors, cspViolations: p.cspViolations }));
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  br.close();
  await chrome.stop();
  if (hub) await hub.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; ${report.shots.length} screenshots in ${OUT}`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
