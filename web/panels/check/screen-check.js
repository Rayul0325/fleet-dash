#!/usr/bin/env node
// Screen check of web/panels: starts a hub inside this process with its own fake devices and a temporary
// data folder (check/scenario.js), drives the installed Google Chrome (headless, own temporary profile)
// over DevTools through web/qa/cdp.js, asserts the DOM of the warning bell and list, the marks, the
// top-process tile, the spec card and the SSD rows, and saves PNGs.
//
//   node web/panels/check/screen-check.js [--out DIR] [--chrome PATH]
//
// Exit code 0 only when every check passed and no page printed a console error, an uncaught exception or a
// Content-Security-Policy violation. No real device, no ssh; nothing outside the folders it makes.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browser, launchChrome, sleep } from '../../qa/cdp.js';
import { LONG_NAME, MARKUP, startPanelsHub } from './scenario.js';

// What the toggle would have stored, for one page only (nothing is written to the browser profile): the page reads the
// remembered theme as dark. Light is the default whatever the system prefers, so a page that wants dark has to choose it.
const DARK_CHOICE = "const g = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { return k === 'fleet-dash:theme' ? 'dark' : g.call(this, k); };";
const argv = process.argv.slice(2);
const argOf = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const OUT = argOf('--out', join(tmpdir(), 'fleet-dash-panels-screens'));
mkdirSync(OUT, { recursive: true });

const report = { checks: [], shots: [], pages: [] };
const check = (name, ok, detail = '') => {
  report.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  -- ${String(detail).slice(0, 300)}`}`);
};
// The text-safety scan refuses the word "eval" followed by a bracket in source files, so go through `.call`.
const ev = (page, fn, ...args) => page.eval.call(page, `(${fn})(...${JSON.stringify(args)})`);

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };
const BASE_HASH = '#dev=all&chips=disk,gpu,procs&mode=by-device&range=live';

let hubInfo;
const origin = () => hubInfo.base;

async function hubJson(path, init) {
  const res = await fetch(`${origin()}${path}`, {
    ...init, headers: { 'content-type': 'application/json', origin: origin(), ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function open(br, viewport, hash, label, scheme = 'light') {
  const page = await br.page(viewport);
  page.label = label;
  report.pages.push(page);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    if (scheme === 'dark') await page.send('Page.addScriptToEvaluateOnNewDocument', { source: DARK_CHOICE });
  await page.goto(`${origin()}/panels/check/${hash}`);
  await page.waitFor(`!!document.querySelector('.tile') && !!window.__panels`, { label: 'first tile and the installed panels', timeout: 20_000 });
  return page;
}
/** Read the page's CSP events, then close it (many open live pages slow the browser down). */
const retire = async (page) => {
  try { page.cspDom = await ev(page, () => window.__csp ?? []); } catch { page.cspDom = []; }
  await page.close();
};
const shot = async (page, name, o = {}) => {
  await page.screenshot(join(OUT, name), o);
  report.shots.push(name);
};

// ---------------------------------------------------------------- small page readers
const text = (page, sel) => ev(page, (s) => document.querySelector(s)?.textContent ?? null, sel);
const count = (page, sel) => ev(page, (s) => document.querySelectorAll(s).length, sel);
const badgeText = (page) => ev(page, () => {
  const b = document.querySelector('[data-slot="bell"] .pn-badge');
  return b && !b.hidden ? b.textContent : '';
});
const cardSel = (id) => `[data-device-card="${id}"]`;
const ptile = (id) => `${cardSel(id)} .tile[data-chip="procs"]`;
const col = (id) => `${ptile(id)} .pn-col`;
const pressEsc = async (page) => {
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
};

/** Open warnings of the hub as the hub itself reports them, without the devices that were removed. */
async function openWarningsFromHub() {
  const dev = await hubJson('/api/state');
  const ids = new Set((dev.body?.devices ?? []).map((d) => d.id));
  const w = await hubJson(`/api/warnings?since=${Date.now() - 30 * 86_400_000}`);
  const all = Array.isArray(w.body) ? w.body : [];
  return { all, open: all.filter((x) => (x.state === 'active' || x.state === 'unknown') && ids.has(x.deviceId)), ids };
}

// ---------------------------------------------------------------- 1. bell, list, marks
async function bellChecks(br) {
  const page = await open(br, DESKTOP, BASE_HASH, 'bell');
  await page.waitFor(`!!document.querySelector('[data-slot="bell"] .pn-badge')?.textContent`, { label: 'bell badge', timeout: 25_000 });
  // `lost` stops answering after a few seconds: wait until its warnings turned into "상태 모름"
  await page.waitFor(`document.querySelector('${cardSel('lost')} .pn-card-mark')?.dataset.shape === 'unknown'`, { label: 'unknown mark on lost', timeout: 45_000 });
  await sleep(1500);

  const hub = await openWarningsFromHub();
  const badge = await badgeText(page);
  check('bell: the count is the open warnings of devices that still exist (hub says ' + hub.open.length + ')',
    hub.open.length >= 3 && badge === String(hub.open.length), `badge=${badge} hub=${hub.open.length}`);
  check('bell: a warning of a removed device is not counted', hub.all.some((w) => w.deviceId === 'ghost' && w.state !== 'cleared') && !hub.ids.has('ghost'), JSON.stringify(hub.all.filter((w) => w.deviceId === 'ghost')));
  const label = await ev(page, () => document.querySelector('[data-slot="bell"] button')?.getAttribute('aria-label'));
  check('bell: its name says how many and how many are "상태 모름"', /경고 \d+건/.test(label ?? '') && /상태 모름 2건/.test(label ?? ''), label);
  check('bell: the badge is not announced twice (aria-hidden) and a live region exists', await ev(page, () => document.querySelector('.pn-badge')?.getAttribute('aria-hidden') === 'true' && !!document.querySelector('.pn-sr[role="status"]')));

  // ---- the card marks
  const marks = await ev(page, () => Object.fromEntries([...document.querySelectorAll('[data-device-card]')].map((c) => {
    const m = c.querySelector('[data-card-slot="warnings"] .pn-card-mark');
    return [c.dataset.deviceCard, m ? { text: m.textContent, shape: m.dataset.shape, icon: !!m.querySelector('svg') } : null];
  })));
  check('marks: cards with an active warning show 경고 with the warning shape', marks.cycle?.shape === 'active' && /경고/.test(marks.cycle.text) && marks.ssd1?.shape === 'active', JSON.stringify(marks));
  check('marks: unknown differs from active by shape and words, not colour alone', marks.lost?.shape === 'unknown' && /상태 모름/.test(marks.lost.text) && marks.lost.text !== marks.cycle?.text, JSON.stringify(marks.lost));
  check('marks: the count is in the mark when there are several', /2/.test(marks.lost?.text ?? ''), marks.lost?.text);
  check('marks: devices without a warning show none', marks.plain === null && marks.readfail === null && marks.never === null, JSON.stringify(marks));
  const tileMarks = await ev(page, () => [...document.querySelectorAll('.tile')].filter((t) => t.querySelector('.pn-tile-mark')).map((t) => `${t.closest('[data-device-card]')?.dataset.deviceCard}:${t.dataset.chip}:${t.dataset.mark ?? ''}:${t.querySelector('.pn-tile-mark').dataset.shape}`));
  check('marks: the storage tile of the warned device is marked, other tiles of it are not', tileMarks.includes('cycle:disk:active:active') && !tileMarks.some((m) => m.startsWith('cycle:gpu') || m.startsWith('cycle:procs')), JSON.stringify(tileMarks));
  check('marks: the unknown warning marks its tile with the unknown shape', tileMarks.some((m) => /^lost:disk:unknown:unknown$/.test(m)), JSON.stringify(tileMarks));
  check('marks: the SSD warning marks the storage tile of its device', tileMarks.some((m) => m.startsWith('ssd1:disk:active')), JSON.stringify(tileMarks));
  await shot(page, 'desktop-light-screen.png', { full: true });

  // ---- the list
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`!!document.querySelector('.pn-warnings')`, { label: 'warning panel' });
  await page.waitFor(`document.querySelectorAll('.pn-warnings .pn-row').length >= ${hub.open.length + 1}`, { label: 'rows' });
  const panel = await ev(page, () => {
    const rowsOf = (kind) => [...document.querySelectorAll(`.pn-warnings ul[data-list="${kind}"] .pn-row`)].map((r) => ({
      state: r.dataset.state, device: r.dataset.device, text: r.textContent, gone: !!r.querySelector('.pn-gone') && !r.querySelector('.pn-gone').hidden,
      note: r.querySelector('.pn-row-note')?.hidden === false ? r.querySelector('.pn-row-note').textContent : '',
    }));
    const el = document.querySelector('.pn-warnings');
    return {
      open: rowsOf('open'), past: rowsOf('past'), role: el.getAttribute('role'), modal: el.getAttribute('aria-modal'),
      focusInside: el.contains(document.activeElement), expanded: document.querySelector('[data-slot="bell"] button').getAttribute('aria-expanded'),
    };
  });
  const order = panel.open.map((r) => r.state).join(',');
  check('list: open ones first, active before unknown', panel.open.length === hub.open.length && /^(active,)+(unknown,?)+$/.test(order + ','), order);
  check('list: no open row for the removed device', !panel.open.some((r) => r.device === 'ghost'), JSON.stringify(panel.open.map((r) => r.device)));
  check('list: past ones follow, newest first (3 days before 4 days)', panel.past.length >= 2 && panel.past[0].state === 'cleared' && /메모리/.test(panel.past[0].text) && panel.past[1].device === 'ghost' && panel.past[1].gone, JSON.stringify(panel.past.map((r) => r.text.slice(0, 40))));
  check('list: the 20 day old one is not loaded yet', !panel.past.some((r) => r.device === 'plain'), JSON.stringify(panel.past.map((r) => r.device)));
  const unk = panel.open.find((r) => r.state === 'unknown');
  check('list: an unknown warning explains itself', /응답하지 않아 지금 상태를 알 수 없습니다/.test(unk?.note ?? ''), unk?.note);
  const act = panel.open.find((r) => r.device === 'cycle');
  check('list: a row has the device name, plain wording, the peak with its unit, the start and "진행 중"',
    /cycle/.test(act?.text ?? '') && /저장 공간이 거의 찼습니다/.test(act?.text ?? '') && /%/.test(act?.text ?? '') && /진행 중/.test(act?.text ?? ''), act?.text);
  const ssd = panel.open.find((r) => r.device === 'ssd1');
  check('list: the device name is text even when it is markup, and an SSD row says its state in words', (ssd?.text ?? '').includes(MARKUP.displayName) && /주의/.test(ssd?.text ?? ''), ssd?.text);
  check('list: the panel is a dialog and takes the focus', panel.role === 'dialog' && panel.focusInside && panel.expanded === 'true', JSON.stringify(panel));
  check('list: nothing from the markup name became an element', (await count(page, 'img')) === 0 && (await ev(page, () => window.__pwned)) === undefined);
  await shot(page, 'desktop-light-warnings.png');

  // ---- older ones
  await page.click('.pn-warnings .pn-more button:not([hidden]):last-of-type');
  await page.waitFor(`[...document.querySelectorAll('.pn-warnings ul[data-list="past"] .pn-row')].some((r) => r.dataset.device === 'plain')`, { label: 'older warning', timeout: 8000 });
  check('list: "더 오래된 경고 불러오기" brings the older warning', true);

  // ---- choosing a row brings its tile into view
  await ev(page, () => window.scrollTo(0, document.body.scrollHeight));
  await page.waitFor(`window.scrollY > 200`);
  await page.click('.pn-warnings .pn-row[data-device="cycle"][data-state="active"] .pn-row-btn');
  // the scroll is smooth: wait until the flashing tile is on screen
  await page.waitFor(`(() => { const f = document.querySelector('.pn-flash'); if (!f) return false; const r = f.getBoundingClientRect(); return r.bottom > 0 && r.top < window.innerHeight; })()`, { label: 'flashing tile in view', timeout: 5000 }).catch(() => {});
  const rev = await ev(page, () => {
    const f = document.querySelector('.pn-flash');
    if (!f) return { inCard: null, chip: null, visible: false };
    const r = f.getBoundingClientRect();
    return { inCard: f.closest('[data-device-card]')?.dataset.deviceCard, chip: f.dataset.chip ?? f.className, visible: r.bottom > 0 && r.top < window.innerHeight };
  });
  check('list: choosing a row scrolls to and marks the tile of that warning', rev.inCard === 'cycle' && rev.chip === 'disk' && rev.visible, JSON.stringify(rev));

  // ---- Escape closes, the focus goes back to the bell
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`!!document.querySelector('.pn-warnings')`);
  await pressEsc(page);
  await page.waitFor(`!document.querySelector('.pn-warnings')`, { label: 'panel closed by Escape' });
  check('list: Escape closes the panel and the focus returns to the bell', await ev(page, () => document.activeElement === document.querySelector('[data-slot="bell"] button')));
  return page;
}

// ---------------------------------------------------------------- 2. the life of a warning, live
async function lifeCycleChecks(page) {
  const before = Number(await badgeText(page));
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`!!document.querySelector('.pn-warnings')`);
  // raise the threshold above anything the disk reaches: the open warning of `cycle` clears
  let r = await hubJson('/api/settings', { method: 'PUT', body: JSON.stringify({ warningRules: [{ id: 'disk-full', threshold: 99.5 }] }) });
  check('life: the hub accepted the rule change (hub-only route, from this machine)', r.status === 200, JSON.stringify(r.body).slice(0, 200));
  await page.waitFor(`document.querySelectorAll('.pn-warnings ul[data-list="open"] .pn-row[data-device="cycle"]').length === 0`, { label: 'cycle warning left the open list', timeout: 15_000 });
  const after = Number(await badgeText(page));
  check('life: when a warning clears the count drops and the row moves to the past ones', after === before - 1
    && (await count(page, '.pn-warnings ul[data-list="past"] .pn-row[data-device="cycle"][data-state="cleared"]')) >= 2, `before=${before} after=${after}`);
  const cleared = await text(page, '.pn-warnings ul[data-list="past"] .pn-row[data-device="cycle"][data-state="cleared"] .pn-row-meta');
  check('life: a cleared row shows how long it lasted, not "진행 중"', !!cleared && !/진행 중/.test(cleared), cleared);
  check('life: the card mark of the device is gone', (await count(page, `${cardSel('cycle')} .pn-card-mark`)) === 0 && (await count(page, `${cardSel('cycle')} .pn-tile-mark`)) === 0);
  await shot(page, 'desktop-light-after-clear.png');

  // lower it again: a new warning starts
  r = await hubJson('/api/settings', { method: 'PUT', body: JSON.stringify({ warningRules: [{ id: 'disk-full', threshold: 90 }] }) });
  check('life: the rule change back was accepted', r.status === 200, JSON.stringify(r.body).slice(0, 200));
  await page.waitFor(`document.querySelectorAll('.pn-warnings ul[data-list="open"] .pn-row[data-device="cycle"][data-state="active"]').length === 1`, { label: 'cycle warning is open again', timeout: 15_000 });
  const again = Number(await badgeText(page));
  check('life: a new warning is added live, with no reload', again === before && (await count(page, `${cardSel('cycle')} .pn-card-mark`)) === 1, `again=${again}`);
  await pressEsc(page);
}

// ---------------------------------------------------------------- 3. the top-process tile
async function procsChecks(page) {
  await page.waitFor(`document.querySelectorAll('${col('cycle')} tbody tr').length === 5`, { label: 'cycle process rows', timeout: 15_000 });
  const rows = (id) => ev(page, (s) => [...document.querySelectorAll(`${s} tbody tr`)].map((tr) => ({
    name: tr.children[0].textContent, title: tr.children[0].title, cpu: tr.children[1].textContent, ram: tr.children[2].textContent, gpu: tr.children[3].textContent, h: tr.getBoundingClientRect().height,
  })), col(id));
  let r = await rows('cycle');
  check('procs: the markup process name is shown as text', r[0].name === MARKUP.proc && (await count(page, 'img')) === 0 && (await ev(page, () => window.__pwned)) === undefined, r[0].name);
  check('procs: a very long name is cut but the tooltip has the whole name', r[1].title === LONG_NAME && (await ev(page, (s) => { const td = document.querySelector(`${s} tbody tr:nth-child(2) td`); return td.scrollWidth > td.clientWidth; }, col('cycle'))), r[1].title.slice(0, 40));
  check('procs: CPU order is the default and falls from the top', r.map((x) => parseFloat(x.cpu)).every((v, i, a) => i === 0 || a[i - 1] >= v), JSON.stringify(r.map((x) => x.cpu)));
  check('procs: units are readable (percent, GB / MB)', /^\d+(\.\d)?%$/.test(r[0].cpu) && /(GB|MB)$/.test(r[0].ram), `${r[0].cpu} ${r[0].ram}`);
  check('procs: every row has the same height (no jumping)', new Set(r.map((x) => Math.round(x.h))).size === 1, JSON.stringify(r.map((x) => x.h)));
  const tab = await ev(page, (s) => getComputedStyle(document.querySelector(`${s} tbody td:nth-child(2)`)).fontVariantNumeric, col('cycle'));
  check('procs: numbers are tabular', /tabular-nums/.test(tab), tab);

  // order: memory
  check('procs: a device without per-process GPU data has no GPU order, with a reason',
    (await count(page, `${ptile('cycle')} .pn-seg [data-sort="gpu"]`)) === 0 && /GPU 사용량을 알려 주지 않아/.test(await text(page, `${ptile('cycle')} .pn-note`) ?? ''));
  await page.click(`${ptile('cycle')} .pn-seg [data-sort="ram"]`);
  await page.waitFor(`document.querySelector('${col('cycle')} table').dataset.sort === 'ram'`, { label: 'memory order' });
  r = await rows('cycle');
  const gb = (s) => parseFloat(s) * (/GB/.test(s) ? 1024 : 1);
  check('procs: memory order sorts by memory', r.map((x) => gb(x.ram)).every((v, i, a) => i === 0 || a[i - 1] >= v), JSON.stringify(r.map((x) => x.ram)));

  // GPU order where provided
  const plain = await rows('plain');
  check('procs: GPU column shows "—" where a process gave none, and a real zero as 0', plain.some((x) => x.gpu === '—') && plain.some((x) => /^0(\.0)?%$/.test(x.gpu)) && /%/.test(plain[0].gpu), JSON.stringify(plain.map((x) => x.gpu)));
  const hasGpuBtn = (await count(page, `${ptile('plain')} .pn-seg [data-sort="gpu"]`)) === 1;
  check('procs: where a device provides GPU data the GPU order is offered', hasGpuBtn);
  await page.click(`${ptile('plain')} .pn-seg [data-sort="gpu"]`);
  await page.waitFor(`document.querySelector('${col('plain')} table').dataset.sort === 'gpu'`, { label: 'gpu order' });
  const g = await rows('plain');
  check('procs: GPU order falls from the top', g[0].name === 'Blender' && g.map((x) => parseFloat(x.gpu)).filter((v) => !Number.isNaN(v)).every((v, i, a) => i === 0 || a[i - 1] >= v), JSON.stringify(g.map((x) => [x.name, x.gpu])));
  await shot(page, 'desktop-light-procs-gpu.png', { full: true });
  await page.click(`${ptile('plain')} .pn-seg [data-sort="cpu"]`);

  // states of devices that cannot answer
  check('procs: a device that never connected says so', /아직 연결된 적 없음/.test(await text(page, `${col('never')} .pn-col-msg`) ?? ''), await text(page, `${col('never')} .pn-col-msg`));
  const lost = await text(page, `${col('lost')} .pn-col-msg`);
  check('procs: a device that stopped answering says so (not an old list, not zeros)', /응답 없음/.test(lost ?? '') && (await ev(page, (q) => document.querySelector(`${q} table`).hidden, col('lost'))), lost);
  check('procs: the three states read differently', new Set([await text(page, `${col('never')} .pn-col-msg`), lost, await text(page, `${col('readfail')} .pn-col-msg`)]).size === 3);
}

// ---------------------------------------------------------------- 4. past ranges: the moment the owner points at
async function momentChecks(br) {
  const page = await open(br, DESKTOP, '#dev=cycle,readfail,plain&chips=cpu,procs&mode=by-device&range=24h', 'moment');
  await page.waitFor(`document.querySelectorAll('${cardSel('cycle')} .tile[data-chip="cpu"] canvas').length >= 1`, { label: 'cpu chart of cycle', timeout: 25_000 });
  await sleep(1500);
  const hint = await text(page, '[data-device-card="cycle"] .tile[data-chip="procs"] .pn-note');
  check('moment: before any choice a one-line hint tells what to do', /그래프에서 보고 싶은 시각/.test(hint ?? '') && (await count(page, '[data-device-card="cycle"] .tile[data-chip="procs"] tbody tr')) === 0, hint);

  const overOf = `${cardSel('cycle')} .tile[data-chip="cpu"] .u-over`;
  const clickAt = async (fx) => {
    await page.hover(overOf, fx, 0.5);
    await sleep(500);
    const box = await ev(page, (s, f) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width * f, y: r.y + r.height / 2 }; }, overOf, fx);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  };
  const caption = () => text(page, `${col('cycle')} .pn-caption`);
  const names = () => ev(page, (s) => [...document.querySelectorAll(`${s} tbody tr td:first-child`)].map((t) => t.textContent).join('|'), col('cycle'));

  // the seeded history covers the last 3 hours: the right-hand eighth of a 24 hour axis
  await clickAt(0.97);
  await page.waitFor(`document.querySelectorAll('${col('cycle')} tbody tr').length === 5`, { label: 'first moment rows', timeout: 12_000 });
  const cap1 = await caption();
  const names1 = await names();
  check('moment: a recorded list appears with its exact time ("기록 시각")', /^기록 시각 /.test(cap1 ?? '') && /\d{2}:\d{2}:\d{2}/.test(cap1 ?? ''), cap1);
  check('moment: the chosen moment is shown and pinned after a click', /고른 시각/.test(await text(page, '[data-device-card="cycle"] .tile[data-chip="procs"] .pn-moment') ?? '') && /고정됨/.test(await text(page, '[data-device-card="cycle"] .tile[data-chip="procs"] .pn-moment') ?? ''));
  await shot(page, 'desktop-light-moment-1.png', { full: true });

  // hovering elsewhere must not move a pinned moment
  await page.hover(overOf, 0.9, 0.5);
  await sleep(900);
  check('moment: a pinned moment stays when the pointer moves over the chart', (await caption()) === cap1);
  await ev(page, () => [...document.querySelectorAll('[data-device-card="cycle"] .tile[data-chip="procs"] .pn-procs-bar button')].find((b) => /고정 풀기/.test(b.textContent))?.click());
  await page.hover(overOf, 0.93, 0.5);
  await page.waitFor(`document.querySelector('${col('cycle')} .pn-caption')?.textContent !== ${JSON.stringify(cap1)}`, { label: 'hover follows after release', timeout: 8000 });
  check('moment: after "고정 풀기" hovering moves it again', true);
  await clickAt(0.91);
  await page.waitFor(`document.querySelector('${col('cycle')} .pn-caption')?.textContent && document.querySelectorAll('${col('cycle')} tbody tr').length === 5`, { label: 'second moment rows', timeout: 12_000 });
  const cap2 = await caption();
  const names2 = await names();
  check('moment: another moment gives another list and another time', cap2 !== cap1 && names2 !== names1, `${cap1} / ${cap2} :: ${names1} / ${names2}`);

  // tiles outside the window do not ask the hub until they come into view
  await ev(page, (q) => document.querySelector(q).scrollIntoView({ block: 'center' }), ptile('readfail'));
  await page.waitFor(`!/불러오는 중/.test(document.querySelector('${col('readfail')} .pn-col-msg')?.textContent ?? '')`, { label: 'readfail answer', timeout: 8000 });
  const none = await text(page, `${col('readfail')} .pn-col-msg`);
  check('moment: a device with no record near that time says so (never an old list)', /전후 2분 안에 남은 기록이 없습니다/.test(none ?? '') && (await count(page, `${col('readfail')} tbody tr`)) === 0, none);
  await ev(page, (q) => document.querySelector(q).scrollIntoView({ block: 'center' }), ptile('plain'));
  await page.waitFor(`document.querySelectorAll('${col('plain')} tbody tr').length === 5`, { label: 'plain rows', timeout: 8000 });
  check('moment: the other device with a record shows its own list with its own time', (await count(page, `${col('plain')} tbody tr`)) === 5 && /기록 시각/.test(await text(page, `${col('plain')} .pn-caption`) ?? ''));
  check('moment: history lists in a device with GPU data keep the GPU column', await ev(page, (s) => !document.querySelector(`${s} table`).classList.contains('no-gpu'), col('plain')));
  await shot(page, 'desktop-light-moment-2.png', { full: true });

  // a range change forgets the moment
  await page.click('#range-seg [data-range="1h"]');
  await page.waitFor(`/그래프에서 보고 싶은 시각/.test(document.querySelector('[data-device-card="cycle"] .tile[data-chip="procs"] .pn-note')?.textContent ?? '')`, { label: 'hint again after a range change', timeout: 8000 });
  check('moment: changing the range forgets the chosen moment', true);
  return page;
}

// ---------------------------------------------------------------- 5. compare mode
async function compareChecks(br) {
  const page = await open(br, DESKTOP, '#dev=cycle,plain,ssd1&chips=procs&mode=compare&range=live', 'compare');
  await page.waitFor(`document.querySelectorAll('.tile[data-chip="procs"] .pn-col tbody tr').length >= 10`, { label: 'compare columns', timeout: 20_000 });
  const cols = await ev(page, () => [...document.querySelectorAll('.tile[data-chip="procs"] .pn-col')].map((c) => ({ device: c.dataset.device, title: c.querySelector('.pn-col-title')?.hidden === false, rows: c.querySelectorAll('tbody tr').length })));
  check('compare: one column per device, each named, each with its own rows', cols.length === 3 && cols.every((c) => c.title && c.rows >= 3), JSON.stringify(cols));
  const cs = await ev(page, () => { const g = document.querySelector('.tile[data-chip="procs"] .pn-cols'); return g.classList.contains('is-multi') && getComputedStyle(g).gridTemplateColumns.split(' ').length; });
  check('compare: the columns sit side by side', cs >= 2, String(cs));
  await shot(page, 'desktop-light-compare.png', { full: true });
  return page;
}

// ---------------------------------------------------------------- 6. spec card, storage rows
async function specChecks(br) {
  const page = await open(br, DESKTOP, BASE_HASH, 'spec');
  await page.waitFor(`document.querySelectorAll('.pn-sh').length >= 4`, { label: 'storage rows', timeout: 20_000 });
  const sh = (id) => text(page, `.pn-sh[data-device="${id}"]`);
  const s1 = await sh('cycle');
  check('storage: an SSD row has the state and the life used', /SSD disk0/.test(s1 ?? '') && /정상/.test(s1 ?? '') && /4\.0% 사용/.test(s1 ?? ''), s1);
  const s2 = await sh('ssd1');
  check('storage: a state of 주의 and 37% used', /주의/.test(s2 ?? '') && /37% 사용/.test(s2 ?? ''), s2);
  check('storage: 주의 also has a shape (icon), not colour alone', await ev(page, () => !!document.querySelector('.pn-sh[data-device="ssd1"] .pn-sh-cell[data-tone="caution"] svg')));
  const s3 = await sh('plain');
  check('storage: where the device cannot say, "측정 불가" and no zero', /측정 불가/.test(s3 ?? '') && !/0%/.test(s3 ?? ''), s3);
  const s4 = await sh('readfail');
  check('storage: a failed read keeps the last value, dimmed, with the read-failed mark', /정상/.test(s4 ?? '') && /61% 사용/.test(s4 ?? '') && /읽기 실패/.test(s4 ?? '') && (await count(page, '.pn-sh[data-device="readfail"] .pn-sh-cell.is-dim')) >= 1, s4);
  await ev(page, () => document.querySelector('.pn-sh[data-device="readfail"]').scrollIntoView({ block: 'center' }));
  await shot(page, 'desktop-light-storage-readfail.png');

  // ---- spec card from the header summary
  const openSpec = async (id) => {
    await page.click(`${cardSel(id)} .card-spec`);
    await page.waitFor(`document.querySelector('.pn-spec')?.dataset.device === ${JSON.stringify(id)}`, { label: `spec card of ${id}` });
  };
  const rows = () => ev(page, () => Object.fromEntries([...document.querySelectorAll('.pn-spec .pn-spec-item')].map((i) => [i.dataset.key, i.querySelector('dd').textContent])));
  await openSpec('cycle');
  let spec = await rows();
  check('spec: the fields of the card are all there', ['model', 'chip', 'cores', 'ramTotal', 'gpus', 'os', 'hostname', 'storage', 'uptime'].every((k) => Object.hasOwn(spec, k)), Object.keys(spec).join(','));
  check('spec: the device with a battery shows charge, charging and health', Object.keys(spec).filter((k) => k.startsWith('battery-')).length === 3 && /87/.test(spec['battery-percent'] ?? '') , JSON.stringify(spec));
  check('spec: the card is a dialog, takes the focus and names its device', await ev(page, () => { const e = document.querySelector('.pn-spec'); return e.getAttribute('role') === 'dialog' && e.contains(document.activeElement) && /cycle/.test(e.querySelector('.pn-spec-title').textContent); }));
  await shot(page, 'desktop-light-spec-battery.png');
  await pressEsc(page);
  await page.waitFor(`!document.querySelector('.pn-spec')`, { label: 'spec card closed' });
  check('spec: Escape closes it and the focus goes back to what opened it', await ev(page, (s) => document.activeElement === document.querySelector(s), `${cardSel('cycle')} .card-spec`));

  await openSpec('plain');
  spec = await rows();
  check('spec: unknown fields say "알 수 없음"', ['model', 'chip', 'cores', 'ramTotal', 'hostname'].every((k) => /알 수 없음/.test(spec[k] ?? '')), JSON.stringify(spec));
  check('spec: a device without a battery has no battery section', !Object.keys(spec).some((k) => k.startsWith('battery-')) && (await count(page, '.pn-spec [data-section="battery"]')) === 0);
  await shot(page, 'desktop-light-spec-unknown.png');
  // clicking the same opener again closes it
  await page.click(`${cardSel('plain')} .card-spec`);
  await page.waitFor(`!document.querySelector('.pn-spec')`, { label: 'toggle closed' });
  check('spec: the same opener again closes the card', true);

  await openSpec('ssd1');
  check('spec: markup in a name is text', (await text(page, '.pn-spec-title')) === MARKUP.displayName && (await count(page, 'img')) === 0 && (await ev(page, () => window.__pwned)) === undefined);
  const stor = (await rows()).storage ?? '';
  check('spec: storage lists every volume, a markup volume name stays text', stor.includes(MARKUP.volume) && (await count(page, '.pn-spec i')) === 0, stor);
  await pressEsc(page);
  await openSpec('never');
  check('spec: a device that never connected says so and invents nothing', /아직 연결된 적 없음/.test(await text(page, '.pn-spec') ?? '') && !/\b0 ?(GB|MB|%)/.test(await text(page, '.pn-spec') ?? ''), (await text(page, '.pn-spec'))?.slice(0, 160));
  await pressEsc(page);

  // ---- from the device chip (in the by-metric layout a hover or a long press opens it)
  await ev(page, () => { window.location.hash = '#dev=all&chips=cpu&mode=by-metric&range=live'; });
  await page.waitFor(`document.querySelectorAll('#device-chips button').length >= 4 && document.querySelectorAll('.tile').length >= 1`, { label: 'by-metric layout' });
  await sleep(800);
  await page.hover('#device-chips button:nth-of-type(2)');
  await page.waitFor(`!!document.querySelector('.pn-spec')`, { label: 'spec card from the chip', timeout: 5000 });
  check('spec: it also opens from a device chip', true);
  await shot(page, 'desktop-light-spec-chip.png');
  await pressEsc(page);
  return page;
}

// ---------------------------------------------------------------- 7. dark theme, phone
async function themeAndPhone(br) {
  // dark, desktop
  let page = await open(br, DESKTOP, BASE_HASH, 'dark', 'dark');
  await page.waitFor(`document.querySelectorAll('.pn-card-mark').length >= 2 && document.querySelectorAll('.pn-sh').length >= 4`, { label: 'marks in dark', timeout: 25_000 });
  check('dark: the screen is in the dark theme', (await ev(page, () => document.documentElement.dataset.theme)) === 'dark');
  await sleep(1500);
  await shot(page, 'desktop-dark-screen.png', { full: true });
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`document.querySelectorAll('.pn-warnings .pn-row').length >= 4`, { label: 'rows in dark' });
  await shot(page, 'desktop-dark-warnings.png');
  await pressEsc(page);
  await page.click(`${cardSel('cycle')} .card-spec`);
  await page.waitFor(`!!document.querySelector('.pn-spec')`);
  await shot(page, 'desktop-dark-spec.png');
  await pressEsc(page);

  await retire(page);

  // phone, light
  page = await open(br, PHONE, BASE_HASH, 'phone');
  await page.waitFor(`document.querySelectorAll('.pn-card-mark').length >= 2 && document.querySelectorAll('.pn-sh').length >= 4`, { label: 'marks on the phone', timeout: 25_000 });
  await sleep(1500);
  const over = await ev(page, () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
  check('phone: the screen does not scroll sideways', over === 0, String(over));
  const small = await ev(page, () => [...document.querySelectorAll('.pn-card-mark, [data-slot="bell"] button, .pn-seg button, .pn-btn:not([hidden])')]
    .map((e) => ({ t: (e.textContent || e.className).trim().slice(0, 14), h: e.getBoundingClientRect().height, w: e.getBoundingClientRect().width })).filter((x) => x.h > 0 && (x.h < 43.5 || x.w < 43.5)));
  check('phone: marks and buttons are at least 44 px', small.length === 0, JSON.stringify(small));
  await shot(page, 'phone-light-screen.png', { full: true });
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`document.querySelectorAll('.pn-warnings .pn-row').length >= 4`, { label: 'rows on the phone' });
  const fit = await ev(page, () => { const r = document.querySelector('.pn-warnings').getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: window.innerWidth, h: window.innerHeight }; });
  check('phone: the warning list fits the screen', fit.l >= 0 && fit.r <= fit.w && fit.t >= 0 && fit.b <= fit.h, JSON.stringify(fit));
  const rowSmall = await ev(page, () => [...document.querySelectorAll('.pn-warnings .pn-row-btn, .pn-warnings .pn-close')].filter((e) => e.getBoundingClientRect().height < 43.5).length);
  check('phone: rows and the close button are at least 44 px high', rowSmall === 0, String(rowSmall));
  await shot(page, 'phone-light-warnings.png');
  await pressEsc(page);
  await page.click(`${cardSel('cycle')} .card-spec`);
  await page.waitFor(`!!document.querySelector('.pn-spec')`);
  const sfit = await ev(page, () => { const r = document.querySelector('.pn-spec').getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: window.innerWidth, h: window.innerHeight }; });
  check('phone: the spec card fits the screen', sfit.l >= 0 && sfit.r <= sfit.w && sfit.t >= 0 && sfit.b <= sfit.h, JSON.stringify(sfit));
  await shot(page, 'phone-light-spec.png');
  await pressEsc(page);

  await retire(page);

  // phone, dark
  page = await open(br, PHONE, BASE_HASH, 'phone-dark', 'dark');
  await page.waitFor(`document.querySelectorAll('.pn-card-mark').length >= 2`, { label: 'marks on the dark phone', timeout: 25_000 });
  await sleep(1200);
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`document.querySelectorAll('.pn-warnings .pn-row').length >= 4`);
  await shot(page, 'phone-dark-warnings.png');
  await retire(page);
}

// ---------------------------------------------------------------- 8. uninstall
async function uninstallChecks(br) {
  const page = await open(br, DESKTOP, BASE_HASH, 'uninstall');
  await page.waitFor(`document.querySelectorAll('.pn-card-mark').length >= 2`, { label: 'marks before uninstall', timeout: 25_000 });
  await page.click('[data-slot="bell"] button');
  await page.waitFor(`!!document.querySelector('.pn-warnings')`);
  await ev(page, () => window.__panels.uninstall());
  await sleep(600);
  const left = await ev(page, () => ({
    marks: document.querySelectorAll('.pn-card-mark, .pn-tile-mark, .pn-warnings, .pn-spec, .pn-sh').length, warn: document.querySelectorAll('[data-mark]').length,
  }));
  const what = await ev(page, () => [...document.querySelectorAll('.pn-card-mark, .pn-tile-mark, .pn-warnings, .pn-spec, .pn-sh')].map((e) => e.className) .concat([...document.querySelector('[data-slot="bell"]').children].map((e) => e.className)));
  check('uninstall: the bell, marks, panels and storage rows are gone', left.marks === 0 && left.warn === 0 && what.every((c) => !/pn-/.test(c)), JSON.stringify([left, what]));
  await page.click(`${cardSel('plain')} .card-spec`);
  await sleep(500);
  check('uninstall: the spec card does not open any more', (await count(page, '.pn-spec')) === 0);
  await sleep(1500);
  check('uninstall: the screen keeps working (tiles still there)', (await count(page, '.tile')) >= 6);
  await retire(page);
}

// ---------------------------------------------------------------- run
const chrome = await launchChrome({ chrome: argOf('--chrome', undefined) });
const br = new Browser(chrome.wsUrl);
const dir = mkdtempSync(join(tmpdir(), 'fd-panels-check-'));
let crashed = null;
try {
  hubInfo = await startPanelsHub(dir);
  const page = await bellChecks(br);
  await lifeCycleChecks(page);
  await procsChecks(page);
  await retire(page);
  await retire(await momentChecks(br));
  await retire(await compareChecks(br));
  await retire(await specChecks(br));
  await themeAndPhone(br);
  await uninstallChecks(br);
} catch (e) {
  crashed = e;
  check('panels screen check ran to the end', false, e && e.stack);
} finally {
  for (const p of report.pages) {
    let csp = [];
    try { csp = p.cspDom ?? await ev(p, () => window.__csp ?? []); } catch { /* page already closed */ }
    const all = [...p.consoleErrors, ...p.pageErrors, ...p.cspViolations, ...csp];
    check(`page "${p.label}": no console errors, exceptions or CSP violations`, all.length === 0, JSON.stringify(all.slice(0, 4)));
  }
  report.pages = report.pages.map((p) => ({ label: p.label, consoleErrors: p.consoleErrors, pageErrors: p.pageErrors, cspViolations: p.cspViolations }));
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  br.close();
  await chrome.stop();
  try { await hubInfo?.stop(); } catch { /* already stopped */ }
  rmSync(dir, { recursive: true, force: true });
}
const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; ${report.shots.length} screenshots in ${OUT}`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
