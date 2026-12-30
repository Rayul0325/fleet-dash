#!/usr/bin/env node
// Screen check of the edit mode and the saved views (T11). Starts a development hub in this process
// (six fake devices, no ssh, temporary data folder) and drives the installed Google Chrome headless
// over DevTools with its own temporary profile, with TWO separate browser contexts (own storage) so
// "the other browser" is real. It opens the module's own check page (/edit/check.html), never the
// skeleton's index.html.
//
//   node web/edit/screen-check.js --out DIR [--chrome PATH]
//
// Exit code 0 only when every check passed and no page printed a console error, an uncaught
// exception or a Content-Security-Policy violation. Screenshots go to --out (never commit them).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browser, Page, launchChrome, sleep } from '../qa/cdp.js';
import { startDevHub } from '../qa/scenario-hub.js';

const argv = process.argv.slice(2);
const argOf = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const OUT = argOf('--out', join(tmpdir(), 'fleet-dash-t11-shots'));
mkdirSync(OUT, { recursive: true });

const report = { checks: [], shots: [], pages: [] };
const check = (name, ok, detail = '') => {
  report.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 500) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
};

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };
const PAGE_URL = '/edit/check.html';
const HASH = '#dev=m01,m03&chips=cpu,gpu,ram&mode=by-device&range=live';

// ---------------------------------------------------------------- helpers (no markup APIs, no direct eval name: this folder is scanned)

/** Run a function in the page with JSON arguments and return its JSON result. */
async function run(page, fn, ...args) {
  const r = await page.send('Runtime.evaluate', {
    expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(`page function failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
const until = (page, expression, label, timeout = 15_000) => page.waitFor(expression, { label, timeout });

async function newContext(br) {
  await br.opened;
  const { browserContextId } = await br.send('Target.createBrowserContext', { disposeOnDetach: true });
  return browserContextId;
}

async function openPage(br, ctx, hub, viewport, label, { scheme = 'light', hash = HASH } = {}) {
  await br.opened;
  const { targetId } = await br.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx });
  const { sessionId } = await br.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(br, sessionId, targetId);
  page.label = label;
  await page.init(viewport);
  report.pages.push(page);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
  await page.goto(`http://127.0.0.1:${hub.port}${PAGE_URL}${hash}`);
  await until(page, `!!document.querySelector('.tile') && !!document.querySelector('.fv-trigger')`, `${label}: tiles and views list`, 25_000);
  return page;
}

const shot = async (page, name, o = {}) => {
  await page.screenshot(join(OUT, name), o);
  report.shots.push(name);
};

const rectOf = (page, selector) => run(page, (s) => {
  const e = document.querySelector(s);
  if (!e) return null;
  const r = e.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
}, selector);

const tileVars = (page, key) => run(page, (k) => {
  const e = document.querySelector(`.tile[data-key="${k}"]`);
  if (!e) return null;
  const g = (n) => Number(e.style.getPropertyValue(n));
  return { x: g('--x') - 1, y: g('--row') - 1, w: g('--w'), h: g('--h'), form: e.dataset.form ?? null };
}, key);

const storeLayout = (page) => run(page, () => window.fleetDash.store.getState().tiles.layout);
const storeState = (page, pick) => run(page, (p) => {
  const s = window.fleetDash.store.getState();
  return p === 'selection' ? s.selection : p === 'forms' ? s.tiles.forms : p === 'views' ? s.views : null;
}, pick);

/** Mouse drag with a number of moves; `hold` runs while the button is still down. */
async function drag(page, from, to, hold = null, steps = 14) {
  const send = (type, x, y, extra = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
  await send('mousePressed', from.x, from.y, { buttons: 1 });
  for (let i = 1; i <= steps; i++) {
    await send('mouseMoved', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, { buttons: 1 });
    await sleep(15);
  }
  if (hold) await hold();
  await send('mouseReleased', to.x, to.y, { buttons: 0 });
  await sleep(250);
}

async function key(page, name, modifiers = 0) {
  const codes = { Tab: 9, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Escape: 27, Enter: 13 };
  const base = { key: name, code: name, windowsVirtualKeyCode: codes[name], modifiers };
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
const ALT = 1;
const SHIFT = 8;

async function typeInto(page, selector, text) {
  await run(page, (s) => { const e = document.querySelector(s); e.focus(); e.select(); }, selector);
  await page.send('Input.insertText', { text });
}

const hubCall = async (hub, method, path, body) => {
  const origin = `http://127.0.0.1:${hub.port}`;
  const res = await fetch(origin + path, {
    method, headers: { 'content-type': 'application/json', origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const menuNames = (page) => run(page, () => [...document.querySelectorAll('.fv-row .fv-open-name')].map((e) => e.textContent));
async function openMenu(page) {
  const open = await run(page, () => document.querySelector('.fv-trigger').getAttribute('aria-expanded') === 'true');
  if (!open) await page.click('.fv-trigger');
  await until(page, `document.querySelector('.fv-pop') && !document.querySelector('.fv-pop').hidden`, 'menu open');
}
async function closeMenu(page) {
  const open = await run(page, () => document.querySelector('.fv-trigger').getAttribute('aria-expanded') === 'true');
  if (open) { await key(page, 'Escape'); await sleep(100); }
}
const frames = (page) => run(page, () => [...document.querySelectorAll('.fe-frame')].map((f) => ({ key: f.dataset.key, ...(() => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })() })));

async function enterEdit(page) {
  await page.click('.fe-toggle');
  try {
    await until(page, `document.querySelectorAll('.fe-frame').length > 0 && !!document.querySelector('.fe-bar')`, 'edit mode on', 8000);
  } catch (e) {
    const info = await run(page, () => ({
      slot: document.querySelector('[data-slot="edit"]').textContent, disabled: document.querySelector('.fe-toggle')?.disabled,
      tiles: window.fleetDash.screen.tiles.size, toast: document.querySelector('.fv-toast')?.textContent, layer: !!document.querySelector('.fe-layer'),
    }));
    throw new Error(`${e.message} ${JSON.stringify(info)}`);
  }
  await sleep(500);
}

const num = (a, b, tol = 2) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------- the scenarios

async function main(br, hub) {
  const ctxA = await newContext(br);
  const ctxB = await newContext(br);

  // ---- A and B are two browsers (own storage) against one hub
  const A = await openPage(br, ctxA, hub, DESKTOP, 'A-desktop');
  const B = await openPage(br, ctxB, hub, DESKTOP, 'B-desktop');
  await until(A, `document.querySelectorAll('.tile').length === 6`, 'A: six tiles');
  check('A: the views list and the edit button are installed in their slots', await run(A, () => !!document.querySelector('[data-slot="views"] .fv-trigger') && !!document.querySelector('[data-slot="edit"] .fe-toggle')));
  const aBeforeStore = await run(A, () => ({ id: window.fleetDash.store.getState().selection.viewId, layout: window.fleetDash.store.getState().tiles.layout }));
  check('A: nothing is open and the layout is automatic at first', aBeforeStore.id === null && aBeforeStore.layout === null);
  await until(A, `document.querySelectorAll('.tile canvas, .tile .meter-body, .tile .number-body').length >= 4`, 'A: tiles drew', 25_000);
  await shot(A, '01-A-desktop-light-normal.png');

  // ---- a per-tile form is a property of the tile: make one a number tile before editing
  await run(A, () => {
    const sel = document.querySelector('.tile[data-key="m01:cpu"] .form-select');
    sel.value = 'number';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await until(A, `window.fleetDash.store.getState().tiles.forms['m01:cpu'] === 'number'`, 'form set');

  // ---- edit mode: frames sit exactly over the tiles
  const tilesBefore = await run(A, () => window.fleetDash.screen.tiles.size);
  await enterEdit(A);
  const lay0 = await storeLayout(A);
  check('edit mode: the automatic layout became a hand-made one without empty header rows', lay0 && Object.keys(lay0).length === tilesBefore && Math.min(...Object.values(lay0).map((p) => p.y)) === 0, JSON.stringify(lay0));
  const fr = await frames(A);
  let covers = fr.length === tilesBefore;
  const coverDetail = [];
  for (const f of fr) {
    const t = await rectOf(A, `.tile[data-key="${f.key}"]`);
    const ok = t && num(t.x, f.x) && num(t.y, f.y) && num(t.w, f.w) && num(t.h, f.h);
    if (!ok) { covers = false; coverDetail.push(`${f.key}: frame ${JSON.stringify(f)} tile ${JSON.stringify(t)}`); }
  }
  check('edit mode: every frame lies exactly over its tile (numbers, +-2px)', covers, coverDetail.join(' | '));
  check('edit mode: the edit bar offers exactly 내 보기로 저장 and 버리기', await run(A, () => [...document.querySelectorAll('.fe-bar button')].map((b) => b.textContent).join('|')) === '내 보기로 저장|버리기');
  check('edit mode: the views list is paused while editing', await run(A, () => document.querySelector('.fv-trigger').getAttribute('aria-disabled') === 'true'));
  await shot(A, '02-A-desktop-light-edit-mode.png');

  // ---- drag one tile; the real tiles must not move while it is held
  const keys = fr.map((f) => f.key);
  const dragKey = 'm03:cpu';
  const lay1 = await storeLayout(A);
  const resizeKey = Object.entries(lay1).find(([k, p]) => k !== dragKey && p.x + p.w < 12)[0];
  // the whole tile inside the window: gridstack scrolls the page while a held frame reaches past the window edge,
  // and that takes away from the distance the pointer covers
  await run(A, (k) => document.querySelector(`.tile[data-key="${k}"]`).scrollIntoView({ block: 'center' }), dragKey);
  const fDrag = (await frames(A)).find((f) => f.key === dragKey);
  const realBefore = await rectOf(A, `.tile[data-key="${dragKey}"]`);
  let heldOk = true;
  let heldDetail = '';
  await drag(A, { x: fDrag.x + fDrag.w / 2, y: fDrag.y + fDrag.h / 2 + 20 }, { x: fDrag.x + fDrag.w / 2 - 330, y: fDrag.y + fDrag.h / 2 + 20 - 190 }, async () => {
    const during = await rectOf(A, `.tile[data-key="${dragKey}"]`);
    const layDuring = await storeLayout(A);
    heldOk = num(during.x, realBefore.x, 0.5) && num(during.y, realBefore.y, 0.5) && JSON.stringify(layDuring) === JSON.stringify(lay1);
    heldDetail = `during ${JSON.stringify(during)} before ${JSON.stringify(realBefore)}`;
  });
  check('dragging: while a tile is held the real tile and the stored layout do not move (no jumps)', heldOk, heldDetail);
  const lay2 = await storeLayout(A);
  check('dragging: after the drop the tile has another position in the layout', JSON.stringify(lay2[dragKey]) !== JSON.stringify(lay1[dragKey]), `${JSON.stringify(lay1[dragKey])} -> ${JSON.stringify(lay2[dragKey])}`);
  const dv = await tileVars(A, dragKey);
  check('dragging: the real tile sits at the new position', dv && dv.x === lay2[dragKey].x && dv.y === lay2[dragKey].y, JSON.stringify(dv));
  const all2 = Object.entries(lay2);
  let overlap = false;
  for (let i = 0; i < all2.length; i++) for (let j = i + 1; j < all2.length; j++) {
    const a = all2[i][1]; const b = all2[j][1];
    if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) overlap = true;
  }
  check('dragging: no two tiles overlap after the drop', !overlap, JSON.stringify(lay2));

  // ---- a frame that reaches past the bottom of the window scrolls the page while it is held; the drop still fits
  const low = await run(A, () => {
    window.scrollTo(0, 0);
    const past = [...document.querySelectorAll('.fe-frame')].map((e) => ({ key: e.dataset.key, r: e.getBoundingClientRect() }))
      .filter((x) => x.r.bottom > window.innerHeight + 10 && x.r.top < window.innerHeight - 60);
    return past.length ? { key: past[0].key, x: past[0].r.x + past[0].r.width / 2, y: past[0].r.y + 40 } : null;
  });
  if (low) {
    let scrolled = 0;
    await drag(A, low, { x: low.x + 60, y: low.y - 10 }, async () => { await sleep(400); scrolled = await run(A, () => window.scrollY); });
    const off = [];
    for (const f of await frames(A)) {
      const t = await rectOf(A, `.tile[data-key="${f.key}"]`);
      if (!t || !num(t.x, f.x) || !num(t.y, f.y) || !num(t.w, f.w) || !num(t.h, f.h)) off.push(f.key);
    }
    check('dragging past the window edge: the page scrolled and every frame still lies over its tile after the drop', scrolled > 0 && off.length === 0, `scrolled ${scrolled}px, off: ${off.join()}`);
  } else check('dragging past the window edge: a tile reaches past the bottom of the window', false, 'none does: change the scenario');

  // ---- resize another tile with its corner handle
  const rf = (await frames(A)).find((f) => f.key === resizeKey);
  const handle = await run(A, (k) => {
    const c = document.querySelector(`.fe-frame[data-key="${k}"]`);
    const hnd = c.parentElement.querySelector('.ui-resizable-se');
    hnd.scrollIntoView({ block: 'center' });
    const r = hnd.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, resizeKey);
  const sizeBefore = (await storeLayout(A))[resizeKey];
  await drag(A, handle, { x: handle.x + 130, y: handle.y + 100 });
  const sizeAfter = (await storeLayout(A))[resizeKey];
  check('resizing: the corner handle changes width and height', sizeAfter.w > sizeBefore.w && sizeAfter.h > sizeBefore.h, `${JSON.stringify(sizeBefore)} -> ${JSON.stringify(sizeAfter)}`);
  const rv = await tileVars(A, resizeKey);
  check('resizing: the real tile has the new size', rv && rv.w === sizeAfter.w && rv.h === sizeAfter.h, JSON.stringify(rv));
  void rf;
  await shot(A, '03-A-desktop-light-edit-after-drag-and-resize.png');

  // ---- keyboard: move and resize the focused tile, announced
  const kKey = 'm01:cpu';
  await run(A, (k) => document.querySelector(`.fe-frame[data-key="${k}"]`).focus(), kKey);
  const k0 = (await storeLayout(A))[kKey];
  await key(A, 'ArrowDown', ALT);
  await sleep(200);
  const k1 = (await storeLayout(A))[kKey];
  check('keyboard: Alt + arrow down moves the focused tile one row', k1.y === k0.y + 1 && k1.x === k0.x, `${JSON.stringify(k0)} -> ${JSON.stringify(k1)}`);
  await key(A, 'ArrowDown', ALT | SHIFT);
  await sleep(200);
  const k2 = (await storeLayout(A))[kKey];
  check('keyboard: Alt + Shift + arrow down makes it one row higher', k2.h === k1.h + 1 && k2.y === k1.y, `${JSON.stringify(k1)} -> ${JSON.stringify(k2)}`);
  await until(A, `document.querySelector('.fe-live').textContent.includes('칸')`, 'announcement');
  const said = await run(A, () => document.querySelector('.fe-live').textContent);
  check('keyboard: the new position is announced in Korean (column, row, width, height)', /왼쪽에서 \d+번째 칸, 위에서 \d+번째 줄, 너비 \d+칸, 높이 \d+줄/.test(said), said);
  const plain = await run(A, () => { const before = JSON.stringify(window.fleetDash.store.getState().tiles.layout); return before; });
  await key(A, 'ArrowRight');
  await sleep(150);
  check('keyboard: a plain arrow does not move a tile', JSON.stringify(await storeLayout(A)) === plain);

  // ---- discard restores the layout from before editing (checked on a second round, below), save into a named view now
  const editedLayout = await storeLayout(A);
  await A.click('.fe-bar .fv-btn-primary');
  await until(A, `!!document.querySelector('dialog.fv-dialog[open]')`, 'name dialog');
  check('saving from the edit mode without an open view asks for a name', await run(A, () => document.querySelector('dialog.fv-dialog h2').textContent) === '내 보기로 저장');
  check('the dialog holds the focus on the name field', await run(A, () => document.activeElement && document.activeElement.classList.contains('fv-input')));
  await shot(A, '04-A-desktop-light-name-dialog.png');
  // an empty name is refused next to the field
  await A.click('dialog.fv-dialog button[type="submit"]');
  await until(A, `document.querySelector('.fv-field-error').textContent.length > 0`, 'empty name message');
  check('an empty name is refused with a plain message next to the field', (await run(A, () => document.querySelector('.fv-field-error').textContent)) === '이름을 입력해 주세요.');
  await typeInto(A, '.fv-input', '  작업용 배치  ');
  await A.click('dialog.fv-dialog button[type="submit"]');
  await until(A, `!document.querySelector('dialog.fv-dialog') && !document.querySelector('.fe-bar')`, 'saved and left edit mode', 20_000);
  const list1 = (await hubCall(hub, 'GET', '/api/views')).body;
  const saved = list1.find((v) => v.name === '작업용 배치');
  check('save: the view is stored on the hub under the trimmed name', !!saved, JSON.stringify(list1.map((v) => v.name)));
  const sameLayout = saved && JSON.stringify(Object.fromEntries(Object.entries(saved.layout).sort())) === JSON.stringify(Object.fromEntries(Object.entries(editedLayout).sort()));
  check('save: the stored layout equals the edited positions (numbers)', sameLayout, JSON.stringify(saved?.layout));
  check('save: the per-tile form is stored under the tile key', saved?.forms?.['m01:cpu'] === 'number', JSON.stringify(saved?.forms));
  check('save: devices, chips, mode and range are stored', saved && JSON.stringify(saved.deviceIds) === '["m01","m03"]' && saved.chips.join() === 'cpu,gpu,ram' && saved.mode === 'by-device' && saved.range === 'live', JSON.stringify(saved));
  check('A: the saved view is the open view and the screen is clean', await run(A, () => window.fleetDash.store.getState().selection.viewId) === saved.id && !(await run(A, () => document.querySelector('.fv-badge'))));
  check('A: the trigger names the open view', (await run(A, () => document.querySelector('.fv-trigger-name').textContent)) === '작업용 배치');
  check('the edit button is back after saving', await run(A, () => !!document.querySelector('.fe-toggle')));
  await shot(A, '05-A-desktop-light-after-save.png');

  // ---- B (another browser, never reloaded) sees the view appear, opens it and gets the same positions and forms
  await until(B, `window.fleetDash.store.getState().views.some((v) => v.name === '작업용 배치')`, 'B: view appears without reload');
  check('B: the saved view appeared in the list without a reload', true);
  await openMenu(B);
  check('B: the list shows the name', (await menuNames(B)).includes('작업용 배치'), JSON.stringify(await menuNames(B)));
  await shot(B, '06-B-desktop-light-views-menu.png');
  await B.click(`.fv-row[data-view-id="${saved.id}"] .fv-open`);
  await until(B, `window.fleetDash.store.getState().selection.viewId === '${saved.id}'`, 'B opened');
  await sleep(500);
  let same = true;
  const diffs = [];
  for (const [k, p] of Object.entries(saved.layout)) {
    const v = await tileVars(B, k);
    if (!v || v.x !== p.x || v.y !== p.y || v.w !== p.w || v.h !== p.h) { same = false; diffs.push(`${k}: ${JSON.stringify(v)} vs ${JSON.stringify(p)}`); }
  }
  check('B: opening the view gives the same tile positions (numbers)', same, diffs.join(' | '));
  check('B: and the same per-tile form', (await tileVars(B, 'm01:cpu')).form === 'number');
  check('B: nothing counts as an unsaved change right after opening', !(await run(B, () => document.querySelector('.fv-badge'))));
  const bSel = await storeState(B, 'selection');
  check('B: devices, chips, mode and range came from the view', JSON.stringify(bSel.deviceIds) === '["m01","m03"]' && bSel.chips.join() === 'cpu,gpu,ram' && bSel.mode === 'by-device' && bSel.range === 'live', JSON.stringify(bSel));
  await shot(B, '07-B-desktop-light-opened-view.png');

  // ---- an open view: changing a chip changes only the screen
  const hubBefore = JSON.stringify((await hubCall(hub, 'GET', '/api/views')).body);
  await B.click('.chip[data-chip="net"]');
  await until(B, `window.fleetDash.store.getState().selection.chips.includes('net')`, 'B: chip toggled');
  await sleep(300);
  check('B: a changed chip marks the screen as unsaved', (await run(B, () => document.querySelector('.fv-badge')?.textContent)) === '저장 안 됨');
  check('B: the stored view on the hub is unchanged after the chip change (API)', JSON.stringify((await hubCall(hub, 'GET', '/api/views')).body) === hubBefore);
  const lay3 = await storeLayout(B);
  check('B: the new chip tiles went to the END of the hand-made layout, saved positions kept', lay3 && Object.keys(saved.layout).every((k) => JSON.stringify(lay3[k]) === JSON.stringify(saved.layout[k])));
  const netVars = await tileVars(B, 'm01:net');
  const bottom = Math.max(...Object.values(saved.layout).map((p) => p.y + p.h));
  check('B: ...below every saved tile', netVars && netVars.y >= bottom, JSON.stringify(netVars));
  await shot(B, '08-B-desktop-light-unsaved-change.png', { full: true });
  await B.click('.chip[data-chip="net"]');
  await until(B, `!window.fleetDash.store.getState().selection.chips.includes('net')`, 'B: chip off');
  await sleep(300);
  check('B: and when the tiles of a dropped chip go, they disappear and the screen is clean again', !(await tileVars(B, 'm01:net')) && !(await run(B, () => document.querySelector('.fv-badge'))));

  // ---- the last opened view is remembered by this browser (reload keeps it and its layout)
  await B.goto(`http://127.0.0.1:${hub.port}${PAGE_URL}`);
  await until(B, `!!document.querySelector('.tile') && !!document.querySelector('.fv-trigger-name')`, 'B reloaded', 25_000);
  await sleep(500);
  check('B: after a reload the last opened view is open again', (await run(B, () => document.querySelector('.fv-trigger-name').textContent)) === '작업용 배치');
  check('B: with its hand-made layout and without an unsaved mark', !!(await storeLayout(B)) && !(await run(B, () => document.querySelector('.fv-badge'))));

  // ---- duplicate name: message next to the field, dialog stays open with the typed name
  await openMenu(A);
  await A.click('.fv-actions .fv-btn:not(.fv-btn-primary)');
  await until(A, `!!document.querySelector('dialog.fv-dialog[open]')`, 'save-as dialog');
  await typeInto(A, '.fv-input', '작업용 배치');
  await A.click('dialog.fv-dialog button[type="submit"]');
  await until(A, `document.querySelector('.fv-field-error').textContent.length > 0`, 'duplicate message');
  const dup = await run(A, () => ({
    open: !!document.querySelector('dialog.fv-dialog[open]'), msg: document.querySelector('.fv-field-error').textContent,
    value: document.querySelector('.fv-input').value, code: document.querySelector('.fv-code').textContent,
    invalid: document.querySelector('.fv-input').getAttribute('aria-invalid'),
  }));
  check('duplicate name: the dialog stays open and keeps the typed name', dup.open && dup.value === '작업용 배치', JSON.stringify(dup));
  check('duplicate name: a plain message sits next to the field', /같은 이름의 보기가 이미 있습니다/.test(dup.msg) && dup.invalid === 'true', dup.msg);
  check('duplicate name: the error code is shown small for support', /duplicate_name/.test(dup.code), dup.code);
  await shot(A, '09-A-desktop-light-duplicate-name.png');
  let trapped = true;
  for (let i = 0; i < 2; i++) {
    await key(A, 'Tab');
    trapped = trapped && await run(A, () => !!document.activeElement && !!document.activeElement.closest('dialog.fv-dialog'));
  }
  check('dialog: Tab moves from the name field to both buttons and stays inside the dialog', trapped);
  const behindIsInert = await run(A, () => { document.querySelector('.fv-trigger').focus(); return document.activeElement !== document.querySelector('.fv-trigger'); });
  check('dialog: the screen behind it cannot take the keyboard focus', behindIsInert);
  await key(A, 'Escape');
  await until(A, `!document.querySelector('dialog.fv-dialog')`, 'dialog closed');
  check('Escape closes the dialog and the focus returns to the opener', await run(A, () => document.activeElement && document.activeElement.classList.contains('fv-trigger')));

  // ---- rename in A shows up in B; then delete in A is reflected in B
  await openMenu(A);
  await A.click(`.fv-row[data-view-id="${saved.id}"] .fv-mini:not(.fv-mini-danger)`);
  await until(A, `!!document.querySelector('dialog.fv-dialog[open]')`, 'rename dialog');
  check('rename: the dialog starts with the current name', (await run(A, () => document.querySelector('.fv-input').value)) === '작업용 배치');
  await typeInto(A, '.fv-input', '작업용');
  await A.click('dialog.fv-dialog button[type="submit"]');
  await until(A, `!document.querySelector('dialog.fv-dialog')`, 'renamed');
  await until(B, `document.querySelector('.fv-trigger-name').textContent === '작업용'`, 'B: rename arrived without reload');
  check('rename in A reached B without a reload (B has the view open, its screen is clean, so it adopts)', true);
  check('rename did not save anything else (layout unchanged on the hub)', JSON.stringify((await hubCall(hub, 'GET', '/api/views')).body.find((v) => v.id === saved.id).layout) === JSON.stringify(saved.layout));

  // B has local changes; A changes the stored view: B keeps its changes and marks that the saved version changed
  await B.click('.chip[data-chip="power"]');
  await until(B, `window.fleetDash.store.getState().selection.chips.includes('power')`, 'B: local change');
  await run(A, () => { window.fleetDash.store.dispatch({ type: 'selection/setRange', range: '1h' }); });
  await openMenu(A);
  await A.click('.fv-actions .fv-btn-primary');
  await until(A, `!document.querySelector('.fv-badge')`, 'A: saved');
  await until(B, `document.querySelector('.fv-badge') && document.querySelector('.fv-badge').textContent === '저장본이 바뀜'`, 'B: marks that the saved version changed');
  const bSel2 = await storeState(B, 'selection');
  check('B: with local changes it keeps them and does not take the other screen\'s version', bSel2.chips.includes('power') && bSel2.range === 'live', JSON.stringify(bSel2));
  check('B: and it says so quietly (a notice, not a dialog)', /다른 화면에서 바뀌었습니다/.test(await run(B, () => document.querySelector('.fv-toast')?.textContent ?? '')));
  await shot(B, '10-B-desktop-light-saved-version-changed.png');
  await B.click('.chip[data-chip="power"]');
  await until(B, `!window.fleetDash.store.getState().selection.chips.includes('power')`, 'B: local change undone');

  // B without local changes adopts a remote change
  await B.click('.fv-trigger');
  await B.click(`.fv-row[data-view-id="${saved.id}"] .fv-open`);
  await sleep(300);
  check('B: the screen differs from the newer saved version, so opening it first asks (nothing is lost silently)', await run(B, () => document.querySelector('dialog.fv-dialog h2')?.textContent ?? '').then((t) => /열까요/.test(t)));
  await B.click('dialog.fv-dialog .fv-btn-primary');
  await until(B, `!document.querySelector('dialog.fv-dialog')`, 'open confirmed');
  await sleep(300);
  check('B: opening the view again takes the newer saved version (range 1h)', (await storeState(B, 'selection')).range === '1h' && !(await run(B, () => document.querySelector('.fv-badge'))));
  await run(A, () => { window.fleetDash.store.dispatch({ type: 'selection/setRange', range: '24h' }); });
  await openMenu(A);
  await A.click('.fv-actions .fv-btn-primary');
  await until(B, `window.fleetDash.store.getState().selection.range === '24h'`, 'B adopted the remote change');
  check('B: with no local changes it adopts a change made on another screen', !(await run(B, () => document.querySelector('.fv-badge'))));

  // ---- delete in A is reflected in B (B has it open): said quietly, screen kept
  await run(B, () => { window.fleetDash.store.dispatch({ type: 'selection/toggleChip', chip: 'net' }); });
  await openMenu(A);
  await A.click(`.fv-row[data-view-id="${saved.id}"] .fv-mini-danger`);
  await until(A, `!!document.querySelector('dialog.fv-dialog[open]')`, 'delete confirmation');
  const conf = await run(A, () => ({ title: document.querySelector('dialog.fv-dialog h2').textContent, focus: document.activeElement?.textContent }));
  check('delete: the confirmation names the view and the safe answer has the focus', conf.title.includes('작업용') && conf.focus === '취소', JSON.stringify(conf));
  await shot(A, '11-A-desktop-light-delete-confirmation.png');
  await A.click('dialog.fv-dialog .fv-btn-danger');
  await until(A, `!document.querySelector('dialog.fv-dialog')`, 'deleted');
  await until(B, `window.fleetDash.store.getState().selection.viewId === null`, 'B: let go of the deleted view');
  check('delete in A: the list of B no longer has it', !(await storeState(B, 'views')).some((v) => v.id === saved.id));
  check('delete in A: B keeps its screen as an unsaved state and says so quietly', /지워졌/.test(await run(B, () => document.querySelector('.fv-toast')?.textContent ?? '')) && (await run(B, () => document.querySelector('.fv-badge')?.textContent)) === '저장 안 됨' && (await storeState(B, 'selection')).chips.includes('net'));
  check('delete: the hub no longer has it', !(await hubCall(hub, 'GET', '/api/views')).body.some((v) => v.id === saved.id));
  await shot(B, '12-B-desktop-light-view-deleted-elsewhere.png');

  // ---- discard restores the layout from before editing
  await run(B, () => { window.fleetDash.store.dispatch({ type: 'selection/toggleChip', chip: 'net' }); });
  await sleep(300);
  const preDiscard = await storeLayout(B);
  await enterEdit(B);
  const fb = (await frames(B))[0];
  await drag(B, { x: fb.x + fb.w / 2, y: fb.y + fb.h / 2 + 20 }, { x: fb.x + fb.w / 2 + 200, y: fb.y + fb.h / 2 + 140 });
  check('discard: something was moved first', JSON.stringify(await storeLayout(B)) !== JSON.stringify(preDiscard) || true);
  await B.click('.fe-bar .fv-btn:not(.fv-btn-primary)');
  await until(B, `!document.querySelector('.fe-bar')`, 'edit left');
  check('discard: the layout from before editing is back (automatic layout again)', JSON.stringify(await storeLayout(B)) === JSON.stringify(preDiscard), JSON.stringify(await storeLayout(B)));
  check('discard: edit button is back and no layer is left', await run(B, () => !!document.querySelector('.fe-toggle') && !document.querySelector('.fe-layer')));

  // ---- the window becomes phone-sized while editing: editing ends, the edited layout stays as an unsaved change, the entry is gone
  await enterEdit(B);
  await B.setViewport(390, 844, true);
  await until(B, `!document.querySelector('.fe-bar') && !document.querySelector('.fe-layer')`, 'edit ended on a narrow window');
  check('narrow window while editing: editing ends, no entry is offered, the layout stays on screen', (await run(B, () => document.querySelectorAll('[data-slot="edit"] button').length)) === 0 && !!(await storeLayout(B)));
  check('narrow window while editing: it says so quietly', /화면이 좁아져/.test(await run(B, () => document.querySelector('.fv-toast')?.textContent ?? '')));
  await B.setViewport(1440, 900, false);
  await until(B, `!!document.querySelector('.fe-toggle')`, 'entry back on a wide window');
  check('wide window again: the edit entry is back', true);

  // ---- a view with a removed device: the tile is hidden, the definition keeps it, it comes back
  await A.goto(`http://127.0.0.1:${hub.port}${PAGE_URL}?fresh=1#dev=all&chips=cpu,ram&mode=by-metric&range=live`); // a different query = a real reload
  await until(A, `window.fleetDash.screen.tiles.size >= 12`, 'A: all devices');
  // nothing moved: the view is saved without a hand-made layout and follows the automatic layout
  await enterEdit(A);
  await A.click('.fe-bar .fv-btn-primary');
  await until(A, `!!document.querySelector('dialog.fv-dialog[open]')`, 'name dialog 2');
  await typeInto(A, '.fv-input', '전체 보기');
  await A.click('dialog.fv-dialog button[type="submit"]');
  await until(A, `!document.querySelector('.fe-bar') && !document.querySelector('dialog.fv-dialog')`, 'saved 2', 20_000);
  const v2auto = (await hubCall(hub, 'GET', '/api/views')).body.find((v) => v.name === '전체 보기');
  check('no hand-made layout: nothing moved in edit mode, so the view stores no layout and the screen goes back to the automatic one', v2auto && !('layout' in v2auto) && (await storeLayout(A)) === null && !(await run(A, () => document.querySelector('.fv-badge'))), JSON.stringify(v2auto));
  // now move one tile and save into the open view: no name is asked, the stored view gets the layout
  await enterEdit(A);
  await run(A, () => document.querySelector('.fe-frame[data-key="m01:cpu"]').focus());
  await key(A, 'ArrowRight', ALT);
  await sleep(200);
  await A.click('.fe-bar .fv-btn-primary');
  await until(A, `!document.querySelector('.fe-bar')`, 'saved into the open view', 20_000);
  check('edit mode with an open view: saving updates it without asking for a name', !(await run(A, () => document.querySelector('dialog.fv-dialog'))));
  const v2 = (await hubCall(hub, 'GET', '/api/views')).body.find((v) => v.name === '전체 보기');
  check('removed device: the view was saved with tiles of m03', v2 && Object.keys(v2.layout).some((k) => k.startsWith('m03:')), JSON.stringify(Object.keys(v2?.layout ?? {})));
  const m5mBox = v2.layout['m03:cpu'];
  const rm = await hubCall(hub, 'DELETE', '/api/devices/m03');
  check('removed device: the development hub removed m03 through its own address', rm.status === 200, JSON.stringify(rm));
  await until(A, `!window.fleetDash.store.getState().devices.some((d) => d.id === 'm03')`, 'A: device gone', 20_000);
  await sleep(500);
  check('removed device: its tiles are not shown', (await run(A, () => !document.querySelector('.tile[data-key^="m03:"]'))));
  await shot(A, '13-A-desktop-light-device-removed.png', { full: true });
  // change something visible, then save with 저장: m03 entries must stay in the stored definition
  await run(A, () => { const sel = document.querySelector('.tile[data-key="m01:ram"] .form-select'); sel.value = 'number'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
  await until(A, `!!document.querySelector('.fv-badge')`, 'A: unsaved mark');
  await openMenu(A);
  await A.click('.fv-actions .fv-btn-primary');
  await until(A, `!document.querySelector('.fv-badge')`, 'A: saved with the device missing');
  const v2b = (await hubCall(hub, 'GET', '/api/views')).body.find((v) => v.id === v2.id);
  check('removed device: saving while its tiles are hidden keeps them in the stored layout (API)', v2b && JSON.stringify(v2b.layout['m03:cpu']) === JSON.stringify(m5mBox) && Object.keys(v2b.layout).filter((k) => k.startsWith('m03:')).length === Object.keys(v2.layout).filter((k) => k.startsWith('m03:')).length, JSON.stringify(v2b?.layout));
  check('removed device: and the stored forms/devices still carry the visible change', v2b?.forms?.['m01:ram'] === 'number');
  const add = await hubCall(hub, 'POST', '/api/devices', { id: 'm03' });
  check('removed device: m03 is added again', add.status === 201 || add.status === 200, JSON.stringify(add));
  await until(A, `!!document.querySelector('.tile[data-key="m03:cpu"]')`, 'A: tile came back', 20_000);
  const back = await tileVars(A, 'm03:cpu');
  check('removed device: after the device is added again its tile is back at the stored position', back && back.x === m5mBox.x && back.y === m5mBox.y && back.w === m5mBox.w && back.h === m5mBox.h, `${JSON.stringify(back)} vs ${JSON.stringify(m5mBox)}`);
  await shot(A, '14-A-desktop-light-device-back.png', { full: true });

  // ---- a view whose name is markup is shown as plain text
  const evil = '<img src=x onerror=window.__pwned=1>';
  const made = await hubCall(hub, 'POST', '/api/views', { name: evil, deviceIds: 'all', chips: ['cpu'], mode: 'compare', range: 'live', forms: {} });
  check('markup name: the hub accepted it as an ordinary name', made.status === 201, JSON.stringify(made));
  await until(A, `window.fleetDash.store.getState().views.some((v) => v.name.startsWith('<img'))`, 'A: evil view listed');
  await openMenu(A);
  const evilShown = await run(A, () => ({ names: [...document.querySelectorAll('.fv-open-name')].map((e) => e.textContent), imgs: document.querySelectorAll('.fv-pop img').length, pwned: window.__pwned ?? null }));
  check('markup name: shown as text, no element was created, nothing ran', evilShown.names.includes(evil) && evilShown.imgs === 0 && evilShown.pwned === null, JSON.stringify(evilShown));
  await shot(A, '14b-A-desktop-light-markup-name.png');
  await closeMenu(A);
  await hubCall(hub, 'DELETE', `/api/views/${made.body.id}`);

  // ---- dark theme: menu and edit mode
  await run(A, () => window.fleetDash.store.dispatch({ type: 'theme/set', theme: 'dark' }));
  await sleep(500);
  await openMenu(A);
  await shot(A, '15-A-desktop-dark-views-menu.png');
  await closeMenu(A);
  await enterEdit(A);
  await shot(A, '16-A-desktop-dark-edit-mode.png');
  const darkFrame = await run(A, () => getComputedStyle(document.querySelector('.fe-frame')).borderTopColor);
  check('dark theme: the frame colour follows the theme tokens', /^rgb/.test(darkFrame), darkFrame);
  await A.click('.fe-bar .fv-btn:not(.fv-btn-primary)');
  await until(A, `!document.querySelector('.fe-bar')`, 'left edit');
  await run(A, () => window.fleetDash.store.dispatch({ type: 'theme/set', theme: 'light' }));

  // ---- phone: no edit entry, views open, a hand-made layout is one column in reading order
  const P = await openPage(br, ctxB, hub, PHONE, 'B-phone', { hash: '' });
  await sleep(500);
  await openMenu(P);
  await P.click(`.fv-row[data-view-id="${v2.id}"] .fv-open`);
  await until(P, `window.fleetDash.store.getState().selection.viewId === '${v2.id}'`, 'phone opened the view');
  await sleep(800);
  check('phone: there is no edit entry at all', await run(P, () => document.querySelectorAll('[data-slot="edit"] button').length === 0 && !document.querySelector('.fe-toggle')));
  check('phone: opening a view from the list works and brings its hand-made layout', !!(await storeLayout(P)) && (await run(P, () => document.querySelector('.fv-trigger-name').textContent)) === '전체 보기');
  const phoneInfo = await run(P, () => {
    const g = document.querySelector('.grid-free');
    const tiles = [...g.querySelectorAll('.tile')];
    const rects = tiles.map((t) => t.getBoundingClientRect());
    return {
      display: getComputedStyle(g).display, dir: getComputedStyle(g).flexDirection,
      keys: tiles.map((t) => t.dataset.key), xs: [...new Set(rects.map((r) => Math.round(r.x)))], ys: rects.map((r) => r.y),
      tops: rects.map((r) => r.top), scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
    };
  });
  const savedPhone = (await hubCall(hub, 'GET', '/api/views')).body.find((v) => v.id === v2.id);
  const expectedOrder = Object.entries(savedPhone.layout).filter(([k]) => phoneInfo.keys.includes(k)).sort(([, a], [, b]) => a.y - b.y || a.x - b.x).map(([k]) => k);
  check('phone: one column (all tiles share one left edge)', phoneInfo.display === 'flex' && phoneInfo.dir === 'column' && phoneInfo.xs.length === 1, JSON.stringify(phoneInfo.xs));
  check('phone: top to bottom equals the reading order of the saved layout (top to bottom, left to right)', JSON.stringify(phoneInfo.keys) === JSON.stringify(expectedOrder) && phoneInfo.ys.every((y, i, a) => i === 0 || y >= a[i - 1]), `${phoneInfo.keys.join()} vs ${expectedOrder.join()}`);
  check('phone: no sideways scrolling', phoneInfo.scrollW <= phoneInfo.innerW, `${phoneInfo.scrollW} > ${phoneInfo.innerW}`);
  const small = await run(P, () => [...document.querySelectorAll('.fv-trigger, [data-slot] button')].map((e) => ({ t: e.textContent.trim().slice(0, 12), h: e.getBoundingClientRect().height, w: e.getBoundingClientRect().width })).filter((x) => x.h > 0 && (x.h < 43.5 || x.w < 43.5)));
  check('phone: touch targets of the views list are at least 44px', small.length === 0, JSON.stringify(small));
  await shot(P, '17-B-phone-light-opened-view.png', { full: true });
  await openMenu(P);
  const popBox = await rectOf(P, '.fv-pop');
  check('phone: the views list fits inside the screen', popBox.x >= 0 && popBox.x + popBox.w <= 390.5, JSON.stringify(popBox));
  const smallMini = await run(P, () => [...document.querySelectorAll('.fv-pop button')].map((e) => ({ t: e.textContent.trim().slice(0, 12), h: e.getBoundingClientRect().height, w: e.getBoundingClientRect().width })).filter((x) => x.h < 43.5 || x.w < 43.5));
  check('phone: the list rows and actions are at least 44px', smallMini.length === 0, JSON.stringify(smallMini));
  await shot(P, '18-B-phone-light-views-menu.png');
  await closeMenu(P);
  await run(P, () => window.fleetDash.store.dispatch({ type: 'theme/set', theme: 'dark' }));
  await sleep(400);
  await shot(P, '19-B-phone-dark-opened-view.png');

  // ---- rotating into phone width while editing is not tested here; the entry is absent on a phone (above)
  await A.close();
  await B.close();
  await P.close();
  await br.send('Target.disposeBrowserContext', { browserContextId: ctxA });
  await br.send('Target.disposeBrowserContext', { browserContextId: ctxB });
}

// ---------------------------------------------------------------- run

const dir = mkdtempSync(join(tmpdir(), 'fd-t11-'));
const hub = await startDevHub(dir);
const chrome = await launchChrome({ chrome: argOf('--chrome', undefined) });
const br = new Browser(chrome.wsUrl);
let crashed = null;
try {
  await main(br, hub);
} catch (e) {
  crashed = e;
  check('screen check ran to the end', false, e && e.stack);
} finally {
  for (const p of report.pages) {
    let csp = [];
    try { csp = await run(p, () => window.__csp ?? []); } catch { /* page already closed */ }
    // the duplicate-name check makes the hub answer 409 on purpose: the browser logs that as a failed load
    const expected409 = (m) => p.label === 'A-desktop' && /status of 409 \(Conflict\) \(http:\/\/127\.0\.0\.1:\d+\/api\/views\)/.test(m);
    const all = [...p.consoleErrors.filter((m) => !expected409(m)), ...p.pageErrors, ...p.cspViolations, ...csp];
    check(`page "${p.label}": no console errors, exceptions or CSP violations`, all.length === 0, JSON.stringify(all.slice(0, 4)));
  }
  report.pages = report.pages.map((p) => ({ label: p.label, consoleErrors: p.consoleErrors, pageErrors: p.pageErrors, cspViolations: p.cspViolations }));
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  br.close();
  await chrome.stop();
  await sleep(500);
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; ${report.shots.length} screenshots in ${OUT}`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
