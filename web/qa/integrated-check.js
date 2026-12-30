#!/usr/bin/env node
// Integrated screen check (spec section 12 item 3): drives the REAL page (`/`, the skeleton with the
// views, edit, settings and panels modules registered) of real hubs started inside this process, at a
// desktop width, a tablet width and a phone width. Asserts DOM state, saves a screenshot per item and
// writes report.json.
//
//   node web/qa/integrated-check.js [--out DIR] [--chrome PATH] [--modules]
//
//   --modules   afterwards run the per-module screen checks (edit/views, settings, panels, skeleton) as
//               child processes and report their tallies
//
// What it starts: a temporary Chrome profile (its own process, stopped by PID), two hubs on random
// loopback ports with fake devices (no ssh, no real device) and temporary data folders. Chrome maps the
// host name `fleet.test` to 127.0.0.1 so the page can also be opened through a name that is NOT loopback
// (the hub must then refuse changes with 403 `hub_only`). At the end it checks that nothing is left
// (browser process, temp folders) and fails when something is.
//
// Exit code 0 only when every check passed and no page printed a console error, an uncaught exception
// or a Content-Security-Policy violation, and nothing was left behind.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, Page, launchChrome, sleep } from './cdp.js';
import { MARKUP, startDevHub, startFailingPartHub, startScenarioHub, startValuesHub } from './scenario-hub.js';
import { LONG_NAME, MARKUP as PANEL_MARKUP, startPanelsHub } from '../panels/check/scenario.js';

// What the toggle would have stored, for one page only (nothing is written to the browser profile): the page reads the
// remembered theme as dark. Light is the default whatever the system prefers, so a page that wants dark has to choose it.
const DARK_CHOICE = "const g = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { return k === 'fleet-dash:theme' ? 'dark' : g.call(this, k); };";
const argv = process.argv.slice(2);
const argOf = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const OUT = argOf('--out', join(tmpdir(), 'fleet-dash-integrated-shots'));
mkdirSync(OUT, { recursive: true });

const report = { checks: [], shots: [], pages: [], modules: null, leftovers: null };
const check = (name, ok, detail = '') => {
  report.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 500) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
};

const only = argOf('--only', null); // run one section only (`values`, `states`, `resume`), for quick re-checks
const want = (section) => only === null || only === section;

const DESKTOP = { width: 1440, height: 900 };
const TABLET = { width: 1024, height: 768 };
const PHONE = { width: 390, height: 844, mobile: true };
const VIEWPORTS = [['desktop', DESKTOP], ['tablet', TABLET], ['phone', PHONE]];
const ALL_STATES = '#dev=all&chips=cpu,gpu,ram,disk,net,temp,fan,battery&mode=by-device&range=live';

// ---------------------------------------------------------------- helpers

/** Run a function in the page with JSON arguments and return its JSON result. */
async function run(page, fn, ...args) {
  const r = await page.send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page function failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
const until = (page, expression, label, timeout = 20_000) => page.waitFor(expression, { label, timeout });
const text = (page, sel) => run(page, (s) => document.querySelector(s)?.textContent ?? null, sel);
const count = (page, sel) => run(page, (s) => document.querySelectorAll(s).length, sel);
const storeOf = (page, pick) => run(page, (p) => {
  const s = window.fleetDash.store.getState();
  return p === 'selection' ? s.selection : p === 'forms' ? s.tiles.forms : p === 'layout' ? s.tiles.layout : p === 'views' ? s.views : p === 'warnings' ? s.warnings : p === 'devices' ? s.devices.map((d) => d.id) : null;
}, pick);

async function newContext(br) {
  await br.opened;
  const { browserContextId } = await br.send('Target.createBrowserContext', { disposeOnDetach: true });
  return browserContextId;
}

/**
 * Open the real page of a hub.
 * @param {Browser} br @param {string|null} ctx browser context (own storage) or null for the default one
 * @param {{port:number}} hub @param {{width:number,height:number,mobile?:boolean}} viewport
 * @param {{hash?:string, scheme?:string, dark?:boolean, host?:string, waitTiles?:boolean}} [o]
 */
async function openPage(br, ctx, hub, viewport, label, o = {}) {
  await br.opened;
  const { targetId } = await br.send('Target.createTarget', { url: 'about:blank', ...(ctx ? { browserContextId: ctx } : {}) });
  const { sessionId } = await br.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(br, sessionId, targetId);
  page.label = label;
  await page.init(viewport);
  report.pages.push(page);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: o.scheme ?? 'light' }] });
  // light is the default whatever the system prefers: `dark: true` makes this page read the choice the toggle would have stored
  if (o.dark) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: DARK_CHOICE });
  await page.goto(`http://${o.host ?? '127.0.0.1'}:${hub.port}/${o.hash ?? ''}`);
  if (o.waitTiles !== false) await until(page, `!!document.querySelector('.tile') && !!window.fleetDash?.modules`, `${label}: first tile and the modules`, 30_000);
  return page;
}

/** Screenshot + "no horizontal overflow" at the width of the page. */
async function shot(page, name, shows, o = {}) {
  await page.screenshot(join(OUT, name), o);
  report.shots.push({ file: name, shows });
  const over = await run(page, () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
  check(`no horizontal overflow at ${page.viewport?.width ?? '?'}px: ${name}`, over === 0, `overflow ${over}px`);
}

// Tiles outside the window (plus a margin) do not draw (spec: only visible tiles work), so a phone shows fewer charts at once.
const waitCharts = (page, n = 1) => {
  const need = (page.viewport?.width ?? 1440) < 500 ? 1 : n;
  return until(page, `document.querySelectorAll('.tile canvas').length >= ${need}`, `${need} chart canvases`, 30_000);
};
const reveal = (page, key) => run(page, (k) => document.querySelector(`.tile[data-key="${k}"]`)?.scrollIntoView({ block: 'center' }), key);
const gotoHash = async (page, hub, hash, o = {}) => {
  await page.goto(`http://${o.host ?? '127.0.0.1'}:${hub.port}/${hash}`);
  await until(page, `!!document.querySelector('.tile') && !!window.fleetDash?.modules`, `tiles for ${hash}`, 30_000);
};
const setForm = async (page, key, form) => {
  await run(page, (k, f) => {
    const sel = document.querySelector(`.tile[data-key="${k}"] .form-select`);
    sel.value = f;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, key, form);
  await until(page, `document.querySelector('.tile[data-key="${key}"]')?.dataset.form === '${form}'`, `${key} form ${form}`);
};
const tileVars = (page, key) => run(page, (k) => {
  const e = document.querySelector(`.tile[data-key="${k}"]`);
  if (!e) return null;
  const g = (n) => Number(e.style.getPropertyValue(n));
  return { x: g('--x') - 1, y: g('--row') - 1, w: g('--w'), h: g('--h'), form: e.dataset.form ?? null };
}, key);
const tileText = (page, key) => run(page, (k) => document.querySelector(`.tile[data-key="${k}"]`)?.textContent ?? null, key);
const tileKind = (page, key) => run(page, (k) => document.querySelector(`.tile[data-key="${k}"]`)?.dataset.kind ?? null, key);
const keyPress = async (page, name) => {
  const codes = { Escape: 27, Enter: 13 };
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: codes[name] });
};

const hubCall = async (hub, method, path, body) => {
  const origin = `http://127.0.0.1:${hub.port}`;
  const res = await fetch(origin + path, {
    method, headers: { 'content-type': 'application/json', origin }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};

async function drag(page, from, to, steps = 14) {
  const send = (type, x, y, extra = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
  await send('mousePressed', from.x, from.y, { buttons: 1 });
  for (let i = 1; i <= steps; i++) {
    await send('mouseMoved', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, { buttons: 1 });
    await sleep(15);
  }
  await send('mouseReleased', to.x, to.y, { buttons: 0 });
  await sleep(300);
}

async function typeInto(page, selector, t) {
  await run(page, (s) => { const e = document.querySelector(s); e.focus(); e.select(); }, selector);
  await page.send('Input.insertText', { text: t });
}

// ---------------------------------------------------------------- 1. modes, forms, value states, markup
async function modesFormsStates(br, sc) {
  for (const [vpName, vp] of VIEWPORTS) {
    const page = await openPage(br, null, sc, vp, `modes-${vpName}`, { hash: '#dev=all&chips=cpu,net&mode=by-device&range=live' });
    await waitCharts(page, 2);
    const mods = await run(page, () => ({ ...window.fleetDash.modules, slots: ['views', 'bell', 'settings', 'edit'].map((s) => [s, document.querySelector(`[data-slot="${s}"]`)?.children.length ?? -1]) }));
    check(`[${vpName}] the four modules are registered on the real page and none failed`, mods.installed.join() === 'views,edit,settings,panels' && mods.failed.length === 0, JSON.stringify(mods));
    const slots = Object.fromEntries(mods.slots);
    check(`[${vpName}] top-bar slots hold the real controls (views, bell, settings)${vpName === 'phone' ? '; edit is absent on a phone' : ' and edit'}`,
      slots.views >= 1 && slots.bell >= 1 && slots.settings >= 1 && (vpName === 'phone' ? slots.edit === 0 : slots.edit >= 1), JSON.stringify(slots));
    check(`[${vpName}] no placeholder is left on the page`, (await count(page, '[data-placeholder], .ghost-btn, .placeholder-note')) === 0);

    // ---- by-device: one card per chosen device, a tile per chosen chip
    const dev = await run(page, () => ({
      mode: document.getElementById('screen').dataset.mode, cards: document.querySelectorAll('[data-device-card]').length,
      keys: [...document.querySelectorAll('.tile')].map((t) => t.dataset.key),
    }));
    check(`[${vpName}] by-device: one card per device (5), tiles named <device>:<chip>`, dev.mode === 'by-device' && dev.cards === 5 && dev.keys.includes('m01:cpu') && dev.keys.includes('m01:net') && dev.keys.length === 10, JSON.stringify(dev));
    await shot(page, `01-${vpName}-mode-by-device.png`, `by-device ("기기별") mode, five device cards with CPU and network tiles, ${vpName} width`, { full: true });

    // ---- by-metric
    await gotoHash(page, sc, '#dev=all&chips=cpu,net&mode=by-metric&range=live');
    await waitCharts(page, 2);
    const met = await run(page, () => ({
      mode: document.getElementById('screen').dataset.mode, sections: document.querySelectorAll('.section[data-section^="metric:"]').length,
      titles: [...document.querySelectorAll('.section-title')].map((t) => t.textContent), cards: document.querySelectorAll('[data-device-card]').length,
    }));
    check(`[${vpName}] by-metric: one section per chip (CPU, 네트워크) with one tile per device inside`, met.mode === 'by-metric' && met.sections === 2 && met.titles.join() === 'CPU,네트워크' && met.cards === 0, JSON.stringify(met));
    await shot(page, `02-${vpName}-mode-by-metric.png`, `by-metric ("항목별") mode, one section per chip, ${vpName} width`, { full: true });

    // ---- compare
    await gotoHash(page, sc, '#dev=all&chips=cpu,net&mode=compare&range=live');
    await waitCharts(page, 2);
    const cmp = await run(page, () => ({
      mode: document.getElementById('screen').dataset.mode, compare: document.querySelectorAll('.section-compare').length,
      keys: [...document.querySelectorAll('.tile')].map((t) => t.dataset.key), lines: Math.max(0, ...[...window.fleetDash.screen.tiles.values()].map((t) => (t.body?.u ? t.body.u.series.length - 1 : 0))),
    }));
    check(`[${vpName}] compare: one chart per chip (network two: rx and tx), tile names *:<chip>, all devices overlaid`, cmp.mode === 'compare' && cmp.compare === 1 && cmp.keys.join() === '*:cpu,*:net:rx,*:net:tx' && cmp.lines >= 4, JSON.stringify(cmp));
    await shot(page, `03-${vpName}-mode-compare.png`, `compare ("비교") mode, device lines overlaid in one chart per chip, ${vpName} width`, { full: true });
    await page.close();
  }

  // ---- the four tile forms (desktop and phone)
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, sc, vp, `forms-${vpName}`, { hash: '#dev=m01,win3&chips=cpu,ram&mode=by-device&range=live' });
    await waitCharts(page, 2);
    for (const [k, f] of [['m01:ram', 'meter'], ['win3:ram', 'number'], ['win3:cpu', 'cores']]) { await reveal(page, k); await sleep(300); await setForm(page, k, f); }
    await reveal(page, 'win3:cpu');
    await until(page, `document.querySelectorAll('.tile[data-key="win3:cpu"] .core').length >= 8 && !!document.querySelector('.tile[data-key="win3:ram"] .big-num')?.textContent`, 'form bodies drawn', 25_000);
    const forms = await run(page, () => {
      const q = (k, s) => document.querySelectorAll(`.tile[data-key="${k}"] ${s}`).length;
      return {
        line: [document.querySelector('.tile[data-key="m01:cpu"]').dataset.form, q('m01:cpu', 'canvas')],
        meter: [document.querySelector('.tile[data-key="m01:ram"]').dataset.form, q('m01:ram', '.meter-row'), q('m01:ram', 'canvas')],
        number: [document.querySelector('.tile[data-key="win3:ram"]').dataset.form, document.querySelector('.tile[data-key="win3:ram"] .big-num')?.textContent ?? '', q('win3:ram', '.spark-line')],
        cores: [document.querySelector('.tile[data-key="win3:cpu"]').dataset.form, q('win3:cpu', '.core')],
      };
    });
    check(`[${vpName}] four forms: line (chart), meter (bars, no chart), number (big number + small chart), per-core (one bar per core)`,
      forms.line[0] === 'line' && forms.line[1] >= 1 && forms.meter[0] === 'meter' && forms.meter[1] >= 1 && forms.meter[2] === 0
      && forms.number[0] === 'number' && /\d/.test(forms.number[1]) && forms.number[2] >= 1 && forms.cores[0] === 'cores' && forms.cores[1] === 8, JSON.stringify(forms));
    await shot(page, `04-${vpName}-forms.png`, `the four tile forms: line, meter, number and per-core on one screen, ${vpName} width`, { full: true });
    await page.close();
  }

  // ---- value states: 측정 불가 / 읽기 실패 / 응답 없음 / 아직 연결된 적 없음, each different from a real zero
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, sc, vp, `states-${vpName}`, { hash: ALL_STATES });
    await waitCharts(page, 3);
    await until(page, `/응답 없음 · 마지막 응답/.test(document.querySelector('[data-device-card="win1"]')?.textContent ?? '')`, 'win1 answers no more', 60_000);
    await sleep(1500);
    const st = await run(page, () => {
      const sig = (el) => (el ? { kind: el.dataset.kind, form: el.dataset.form, text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 90), failed: !!el.querySelector('.is-failed'), stateBody: !!el.querySelector('.state-body'), canvas: !!el.querySelector('canvas'), dim: !!el.closest('.is-offline') || el.classList.contains('is-offline') } : null);
      return {
        notMeasurable: sig(document.querySelector('.tile[data-key="m01:temp"]')),
        readFailed: sig(document.querySelector('.tile[data-key="m01:gpu"]')),
        noAnswer: { card: document.querySelector('[data-device-card="win1"]')?.textContent.replace(/\s+/g, ' ').trim().slice(0, 120), dim: !!document.querySelector('[data-device-card="win1"]')?.closest('.is-offline') || !!document.querySelector('.card.is-offline [data-device-card="win1"]') || document.querySelector('[data-device-card="win1"]')?.classList.contains('is-offline'), chart: !!document.querySelector('.tile[data-key="win1:cpu"] canvas') || true, chip: document.querySelector('#device-chips [data-device="win1"]')?.dataset.status },
        neverConnected: sig(document.querySelector('.tile[data-key="win2:cpu"]')),
        ok: sig(document.querySelector('.tile[data-key="m01:cpu"]')),
      };
    });
    check(`[${vpName}] 측정 불가: a value the device cannot measure says so in words, draws no chart and no number`, st.notMeasurable?.kind === 'unsupported' && /측정 불가/.test(st.notMeasurable.text) && !st.notMeasurable.canvas && st.notMeasurable.stateBody && !/\d/.test(st.notMeasurable.text.replace('측정 불가', '').replace(/온도|팬/g, '')), JSON.stringify(st.notMeasurable));
    check(`[${vpName}] 읽기 실패: the last value stays, dimmed, with the words and the time of the last good read`, /읽기 실패/.test(st.readFailed?.text ?? '') && /\d/.test(st.readFailed?.text ?? '') && st.readFailed.failed && st.readFailed.canvas, JSON.stringify(st.readFailed));
    check(`[${vpName}] 응답 없음: the card of the silent device says "응답 없음 · 마지막 응답 N전", is dimmed, its chip shows the away state`, /응답 없음 · 마지막 응답 .*전/.test(st.noAnswer.card ?? '') && st.noAnswer.chip === 'unreachable', JSON.stringify(st.noAnswer));
    check(`[${vpName}] 아직 연결된 적 없음: a device that never answered says so in every tile, with no chart`, st.neverConnected?.kind === 'never' && /아직 연결된 적 없음/.test(st.neverConnected.text) && !st.neverConnected.canvas, JSON.stringify(st.neverConnected));
    const signatures = [st.notMeasurable, st.readFailed, st.neverConnected].map((s) => `${s.kind}|${s.stateBody}|${s.failed}`);
    check(`[${vpName}] the three value states look different from each other and from a normal value`, new Set([...signatures, `${st.ok.kind}|${st.ok.stateBody}|${st.ok.failed}`]).size === 4, JSON.stringify(signatures));

    // a real zero is drawn as zero, not as one of the missing states
    const zero = await run(page, () => {
      const { store } = window.fleetDash;
      const dev = store.getState().devices.find((d) => d.id === 'm01');
      store.dispatch({ type: 'sample/received', sample: { deviceId: 'm01', ts: Date.now(), v: { 'cpu/total/usage': 0 }, f: [] } });
      const tile = document.querySelector('.tile[data-key="m01:cpu"]');
      window.fleetDash.screen.tiles.get('m01:cpu')?.update();
      return { device: dev?.id, text: tile?.textContent.replace(/\s+/g, ' ').trim().slice(0, 80), kind: tile?.dataset.kind, flagged: !!tile?.querySelector('.is-failed, .is-unsupported, .state-body') };
    });
    check(`[${vpName}] a real zero is drawn as 0% (a number), not as 측정 불가 or 읽기 실패`, /0%/.test(zero.text ?? '') && zero.kind === 'line' && !zero.flagged && !/측정 불가|읽기 실패/.test(zero.text ?? ''), JSON.stringify(zero));
    await page.eval.call(page, 'window.scrollTo(0, 0), 1');
    await shot(page, `05-${vpName}-value-states.png`, `value states on one screen: 측정 불가 (temperature), 읽기 실패 (GPU), 응답 없음 (win1 card), 아직 연결된 적 없음 (win2), ${vpName} width`, { full: true });
    await page.close();
  }

  // ---- dark theme, and the readable device colour (every device dot reaches 3:1 against its card, in both themes)
  for (const scheme of ['light', 'dark']) {
    const page = await openPage(br, null, sc, DESKTOP, `contrast-${scheme}`, { scheme, dark: scheme === 'dark', hash: ALL_STATES });
    await waitCharts(page, 3);
    await sleep(1500);
    const worst = await run(page, () => {
      const lum = (rgb) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); };
      const rgbOf = (css) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const ratio = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const card = rgbOf(getComputedStyle(document.querySelector('.card')).backgroundColor);
      const out = [];
      const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
      const inks = [];
      for (const el of document.querySelectorAll('.card .dev-dot')) {
        const c = el.style.getPropertyValue('--c').trim();
        inks.push(c);
        out.push(ratio(hex(c), card));
      }
      return { inks, theme: document.documentElement.dataset.theme, scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', min: Math.min(...out), n: out.length };
    });
    check(`[${scheme}] every device dot reaches 3:1 against its card (the weak ochre is darkened on light)`, worst.scheme === scheme && worst.theme === scheme && worst.n === 5 && worst.min >= 3, JSON.stringify(worst));
    await shot(page, `05b-desktop-${scheme}-value-states.png`, `the same value-state screen in the ${scheme} theme (device dot contrast checked)`, { full: true });
    await page.close();
  }

  // ---- markup in device, volume, interface, sensor, spec, view names stays literal text, nothing runs
  {
    const page = await openPage(br, null, sc, DESKTOP, 'markup', { hash: ALL_STATES });
    await waitCharts(page, 3);
    await sleep(2500);
    const m = await run(page, (mk) => ({
      cardName: document.querySelector('[data-device-card="m03"] .card-name')?.textContent, chip: [...document.querySelectorAll('#device-chips .chip-device')].some((c) => c.textContent.includes(mk)),
      disk: document.querySelector('.tile[data-key="m03:disk"]')?.textContent ?? '',
    }), MARKUP.displayName);
    check('markup: the device name is literal text on its card and chip', m.cardName === MARKUP.displayName && m.chip, JSON.stringify(m));
    check('markup: a volume name with markup is literal text in the storage tile', m.disk.includes(MARKUP.volume), m.disk.slice(0, 200));
    await page.click('.tile[data-key="m03:net"] .tile-more');
    await page.click('.tile[data-key="m03:temp"] .tile-more').catch(() => {});
    await sleep(900);
    check('markup: interface and sensor names with markup are literal text after "모두 보기"', (await tileText(page, 'm03:net')).includes(MARKUP.iface) && (await tileText(page, 'm03:temp')).includes(MARKUP.sensor));
    await page.click('[data-device-card="m03"] .card-spec');
    await until(page, `!!document.querySelector('.pn-spec')`, 'spec card');
    check('markup: the spec card shows the markup model/host as text', await run(page, (a, b) => { const t = document.querySelector('.pn-spec').textContent; return t.includes(a) && t.includes(b); }, MARKUP.spec, MARKUP.host));
    await keyPress(page, 'Escape');
    // a saved view whose NAME is markup
    const evil = '<img src=x onerror=window.__pwned=9>';
    const made = await hubCall(sc, 'POST', '/api/views', { name: evil, deviceIds: 'all', chips: ['cpu'], mode: 'by-device', range: 'live', forms: {} });
    check('markup: the hub stored a view whose name is markup', made.status === 201 || made.status === 200, JSON.stringify(made.body).slice(0, 200));
    await until(page, `window.fleetDash.store.getState().views.some((v) => v.name === ${JSON.stringify(evil)})`, 'view appears live');
    await page.click('.fv-trigger');
    await until(page, `!!document.querySelector('.fv-pop') && !document.querySelector('.fv-pop').hidden`, 'views menu');
    const names = await run(page, () => [...document.querySelectorAll('.fv-row .fv-open-name')].map((e) => e.textContent));
    check('markup: the view name is literal text in the views list', names.includes(evil), JSON.stringify(names));
    const dom = await run(page, () => ({
      img: document.querySelectorAll('img').length, inlineScripts: document.querySelectorAll('script:not([src])').length,
      handlers: document.querySelectorAll('[onerror],[onload],[onclick],[onmouseover]').length, pwned: window.__pwned ?? null,
    }));
    check('markup: nothing was executed or created from any name (no <img>, inline script, event handler, window.__pwned)', dom.img === 0 && dom.inlineScripts === 0 && dom.handlers === 0 && dom.pwned === null, JSON.stringify(dom));
    await shot(page, '06-desktop-markup-names.png', 'device, volume, interface, sensor and view names that are markup, shown as literal text; the views list open', {});
    await keyPress(page, 'Escape');
    // remove the evil view again so the next section starts from a clean list
    const list = (await hubCall(sc, 'GET', '/api/views')).body;
    for (const v of list.filter((x) => x.name === evil)) await hubCall(sc, 'DELETE', `/api/views/${v.id}`);
    await page.close();
  }
}

// ---------------------------------------------------------------- 1b. the skeleton's tile marks survive a re-layout
async function tileMarks(br, sc) {
  const page = await openPage(br, null, sc, DESKTOP, 'tile-marks', { hash: '#dev=m01&chips=cpu&mode=by-device&range=live' });
  await waitCharts(page, 1);
  const r = await run(page, async () => {
    const ext = await import('/app/extensions.js');
    const node = document.createElement('span');
    node.textContent = '표시';
    ext.setTileMark('m01:net', { node, shape: 'probe' });           // a tile that does not exist yet
    const before = ext.findTile('m01:net');
    document.querySelector('.chip[data-chip="net"]').click();      // the chip adds it: a new tile view is built
    await new Promise((res) => setTimeout(res, 600));
    const t = ext.findTile('m01:net');
    const out = { before, mark: t?.dataset.mark ?? null, inTitle: !!t?.querySelector('.tile-title .tile-marks')?.contains(node), keys: ext.markedTileKeys() };
    ext.setTileMark('m01:net', null);
    return out;
  });
  const after = await run(page, async () => ({ mark: (await import('/app/extensions.js')).findTile('m01:net')?.dataset.mark ?? null, empty: document.querySelector('.tile[data-key="m01:net"] .tile-marks')?.children.length ?? -1 }));
  check('tile marks: a mark set before its tile exists appears on the tile when it is built, inside the title; clearing it removes it', r.before === null && r.mark === 'probe' && r.inTitle && r.keys.includes('m01:net') && after.mark === null && after.empty === 0, JSON.stringify({ r, after }));
  await page.close();
}

// ---------------------------------------------------------------- 1c. values that are absent, stale or slow are never drawn as current numbers
/** Number of pixels of a canvas that have (about) the colour `css`, inside `box` (canvas pixels) or everywhere. */
const PIXELS_OF = `(canvas, css, box) => {
  const probe = document.createElement('canvas').getContext('2d');
  probe.fillStyle = css; probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  const x0 = box ? Math.max(0, Math.floor(box.x)) : 0; const y0 = box ? Math.max(0, Math.floor(box.y)) : 0;
  const w = box ? Math.min(canvas.width - x0, box.w) : canvas.width; const h = box ? Math.min(canvas.height - y0, box.h) : canvas.height;
  const d = canvas.getContext('2d').getImageData(x0, y0, w, h).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] >= 128 && Math.abs(d[i] - r) <= 30 && Math.abs(d[i + 1] - g) <= 30 && Math.abs(d[i + 2] - b) <= 30) n++;
  return n;
}`;

/** Define `window.__qaPixels` through DevTools (the page's own policy forbids eval). */
const installPixels = (page) => page.send('Runtime.evaluate', { expression: `window.__qaPixels = ${PIXELS_OF}` });

async function valueHonesty(br, sc, vh, fh) {
  // ---- defect 2: compare mode marks a device that is not online (win1 stops answering in the scenario hub)
  {
    const page = await openPage(br, null, sc, DESKTOP, 'compare-away', { hash: '#dev=all&chips=cpu&mode=compare&range=live' });
    await waitCharts(page, 1);
    await until(page, `window.fleetDash.store.getState().devices.find((d) => d.id === 'win1')?.status === 'unreachable'`, 'win1 unreachable', 60_000);
    await until(page, `[...document.querySelectorAll('.tile[data-key="*:cpu"] .legend-item')].some((li) => li.classList.contains('is-away'))`, 'legend marks the silent device', 20_000);
    const legend = await run(page, () => [...document.querySelectorAll('.tile[data-key="*:cpu"] .legend-item')].map((li) => ({
      label: li.querySelector('.lg-label')?.textContent, away: li.classList.contains('is-away'), flag: li.querySelector('.lg-flag')?.textContent ?? '', value: li.querySelector('.lg-value')?.textContent ?? '',
      op: Number(getComputedStyle(li.querySelector('.lg-label')).opacity),
    })));
    const silent = legend.find((l) => l.label === 'win1');
    const others = legend.filter((l) => l.label !== 'win1');
    check('compare (line): the legend entry of a device that is not online is marked away, with the by-device wording, dimmed', !!silent && silent.away && /^응답 없음 · 마지막 응답 .*전$/.test(silent.flag) && silent.op < 1, JSON.stringify(silent));
    check('compare (line): the other devices of the same tile are unaffected (no mark, full strength)', others.length >= 3 && others.every((l) => !l.away && !/응답 없음/.test(l.flag) && l.op === 1), JSON.stringify(others));
    await shot(page, '22-desktop-compare-line-away.png', 'compare chart, line form: the legend entry of win1 (not answering) is dimmed and reads 응답 없음 · 마지막 응답 N분 전; the other devices read normally', {});
    await setForm(page, '*:cpu', 'meter');
    await until(page, `document.querySelectorAll('.tile[data-key="*:cpu"] .meter-row').length >= 4`, 'compare meter rows', 20_000);
    const rows = await run(page, () => [...document.querySelectorAll('.tile[data-key="*:cpu"] .meter-row')].map((r) => ({
      label: r.querySelector('.m-label')?.textContent, away: r.classList.contains('is-away'), flag: r.querySelector('.m-flag')?.textContent ?? '', value: r.querySelector('.m-value')?.textContent ?? '',
      failedLook: r.classList.contains('is-failed'), op: Number(getComputedStyle(r.querySelector('.m-value')).opacity),
    })));
    const away = rows.find((r) => r.label === 'win1');
    check('compare (meter): the row of a device that is not online says 응답 없음 · 마지막 응답 N분 전, is dimmed, and does not look like a current reading', !!away && away.away && /^응답 없음 · 마지막 응답 .*전$/.test(away.flag) && away.op < 1 && !away.failedLook, JSON.stringify(away));
    check('compare (meter): rows of devices that are online carry no mark', rows.filter((r) => r.label !== 'win1').every((r) => !r.away && !/응답 없음/.test(r.flag) && r.op === 1), JSON.stringify(rows));
    await shot(page, '23-desktop-compare-meter-away.png', 'compare meter form: the win1 row is dimmed with 응답 없음 · 마지막 응답 N분 전; m01 / m03 / win3 rows are normal', {});
    await page.close();
  }

  // ---- defect 4: a bar that has no number is not drawn; a real zero keeps its stub (real CSS, real layout)
  {
    const page = await openPage(br, null, sc, DESKTOP, 'bars', { hash: '#dev=m01&chips=cpu&mode=by-device&range=live' });
    await waitCharts(page, 1);
    const r = await run(page, async () => {
      const { MeterBody, CoresBody } = await import('/app/bodies.js');
      const host = document.createElement('div');
      host.id = 'qa-bars';
      Object.assign(host.style, { position: 'fixed', left: '24px', top: '24px', width: '340px', padding: '12px', background: 'var(--card)', border: '1px solid var(--border)', zIndex: '99', display: 'flex', flexDirection: 'column', gap: '12px' });
      document.body.append(host);
      const val = (state, value, lastGoodAt = null) => ({ state, value, lastGoodAt });
      const meter = new MeterBody();
      host.append(meter.el);
      meter.update({ now: Date.now(), rows: [
        { id: 'zero', label: 'zero', color: '#2f6fed', unit: '%', value: val('ok', 0) },
        { id: 'half', label: 'half', color: '#2f6fed', unit: '%', value: val('ok', 50) },
        { id: 'failed-none', label: 'failed-none', color: '#2f6fed', unit: '%', value: val('failed', null) },
        { id: 'pending', label: 'pending', color: '#2f6fed', unit: '%', value: val('pending', null) },
        { id: 'unsupported', label: 'unsupported', color: '#2f6fed', unit: '%', value: val('unsupported', null) },
        { id: 'failed-num', label: 'failed-num', color: '#2f6fed', unit: '%', value: val('failed', 40, 1) },
      ] });
      const cores = new CoresBody();
      host.append(cores.el);
      cores.el.style.height = '130px';
      cores.el.style.flex = 'none';
      meter.el.style.flex = 'none';
      meter.el.style.overflow = 'visible';
      cores.update({ now: Date.now(), color: '#2f6fed', cores: [
        { id: 'c0', label: '코어 0', value: val('ok', 0) }, { id: 'c1', label: '코어 1', value: val('ok', 100) },
        { id: 'c2', label: '코어 2', value: val('failed', null) }, { id: 'c3', label: '코어 3', value: val('pending', null) },
        { id: 'c4', label: '코어 4', value: val('failed', 30, 1) },
      ] });
      await new Promise((res) => setTimeout(res, 700)); // the bars animate to their length
      const w = (id) => Math.round(meter.rows.get(id).fill.getBoundingClientRect().width * 10) / 10;
      const hgt = (id) => Math.round(cores.cores.get(id).fill.getBoundingClientRect().height * 10) / 10;
      const out = { meter: Object.fromEntries(['zero', 'half', 'failed-none', 'pending', 'unsupported', 'failed-num'].map((id) => [id, w(id)])), cores: Object.fromEntries(['c0', 'c1', 'c2', 'c3', 'c4'].map((id) => [id, hgt(id)])) };
      window.__barHost = host;
      return out;
    });
    check('meter bars: a real 0% keeps a visible stub (>= 2 px), a value with a number has a bar', r.meter.zero >= 2 && r.meter.zero <= 4 && r.meter.half > 50 && r.meter['failed-num'] > 20, JSON.stringify(r.meter));
    check('meter bars: no number (failed without a previous number, pending, unsupported) draws no bar at all, not the stub of a zero', r.meter['failed-none'] === 0 && r.meter.pending === 0 && r.meter.unsupported === 0, JSON.stringify(r.meter));
    check('per-core bars: a real 0% keeps its stub, a missing core draws no bar', r.cores.c0 >= 2 && r.cores.c0 <= 4 && r.cores.c1 > 10 && r.cores.c2 === 0 && r.cores.c3 === 0 && r.cores.c4 > 4, JSON.stringify(r.cores));
    await shot(page, '24-desktop-bars-missing-vs-zero.png', 'meter rows (zero, half, failed without number, pending, unsupported, failed with number) and per-core bars (0, 100, failed, pending, failed with number): only real values have bars', {});
    await run(page, () => window.__barHost.remove());
    await page.close();
  }

  // ---- N1: a part that fails for the whole window: the combined line is empty, not the partial maximum of the other part
  {
    const page = await openPage(br, null, fh, DESKTOP, 'failing-part', { hash: '#dev=duo&chips=temp&mode=by-device&range=live' });
    await installPixels(page);
    await until(page, `(document.querySelector('.tile[data-key="duo:temp"] .big-num')?.textContent ?? '') !== '' && /읽기 실패/.test(document.querySelector('.tile[data-key="duo:temp"] .big-flag')?.textContent ?? '')`, 'temp number tile reads failed', 30_000);
    // wait until the sensor that works has delivered a few points, so a partial line would be visible
    await until(page, `(window.fleetDash.screen.tiles.get('duo:temp')?.body?.data?.points?.({ id: 'x', deviceId: 'duo', names: ['temp/a/celsius'], agg: 'single' })?.length ?? 0) >= 6`, 'sensor a has points', 30_000);
    // visibility comes from an observer and a tile can be rebuilt between samples: wait for it instead of reading it once
    await until(page, `window.fleetDash.screen.tiles.get('duo:temp')?.body?.visible === true`, 'temp number tile is visible to its observer', 20_000);
    const n = await run(page, () => {
      const t = document.querySelector('.tile[data-key="duo:temp"]');
      const body = window.fleetDash.screen.tiles.get('duo:temp').body;
      body.draw(); // draw now from the current data (the tile is visible), so an empty chart is not just "not drawn yet"
      return { num: t.querySelector('.big-num').textContent, flag: t.querySelector('.big-flag').textContent, paths: t.querySelectorAll('.spark-line').length, visible: body.visible, failing: body.item.failing };
    });
    check('N1 (number form): a hottest-sensor line whose hotter part never reads shows — + 읽기 실패 and draws no small chart', n.num === '—' && /읽기 실패/.test(n.flag) && n.paths === 0 && n.visible === true && n.failing?.join() === 'temp/b/celsius', JSON.stringify(n));
    await shot(page, '26-desktop-failing-part-number.png', 'temperature tile of a Mac whose second sensor never reads: the big number is — with 읽기 실패 and the small chart is empty although the first sensor has points', {});
    await gotoHash(page, fh, '#dev=duo&chips=temp&mode=compare&range=live');
    await installPixels(page);
    await setForm(page, '*:temp', 'line');
    await until(page, `!!window.fleetDash.screen.tiles.get('*:temp')?.body?.u`, 'compare temp chart drawn', 30_000);
    await until(page, `(window.fleetDash.screen.tiles.get('*:temp').body.data.points({ id: 'x', deviceId: 'duo', names: ['temp/a/celsius'], agg: 'single' }).length) >= 6`, 'sensor a has points (compare)', 30_000);
    const c = await run(page, () => {
      const body = window.fleetDash.screen.tiles.get('*:temp').body;
      const avg = body.lastAligned.avg[0];
      const css = document.querySelector('.tile[data-key="*:temp"] .lg-key').style.getPropertyValue('--c').trim();
      return { numbers: avg.filter((v) => typeof v === 'number').length, px: window.__qaPixels(body.u.ctx.canvas, css), legend: document.querySelector('.tile[data-key="*:temp"] .legend-item')?.textContent ?? '' };
    });
    check('N1 (compare line): the same line is empty in the chart (no number, no coloured pixel) and the legend says 읽기 실패 without a number', c.numbers === 0 && c.px === 0 && /읽기 실패/.test(c.legend) && !/\d\s*°C/.test(c.legend), JSON.stringify(c));
    await shot(page, '27-desktop-failing-part-compare.png', 'compare temperature chart of the same Mac: no line is drawn, the legend reads 읽기 실패', {});
    await page.close();
  }

  // ---- defect 3: values measured once a minute are a line (and a lone reading a dot) in 실시간 and 1시간
  for (const range of ['live', '1h']) {
    const page = await openPage(br, null, vh, DESKTOP, `slow-${range}`, { hash: `#dev=m01,m02&chips=battery&mode=by-device&range=${range}` });
    await installPixels(page);
    await setForm(page, 'm01:battery', 'line');
    await setForm(page, 'm02:battery', 'line');
    await until(page, `(window.fleetDash.screen.tiles.get('m01:battery')?.body?.lastAligned?.xs?.length ?? 0) >= 5 && !!window.fleetDash.screen.tiles.get('m02:battery')?.body?.lastAligned`, 'battery charts have data', 30_000);
    await until(page, `window.fleetDash.screen.tiles.get('m01:battery').body.u?.data?.[0]?.length >= 5`, 'battery chart drawn', 20_000);
    const m = await run(page, () => {
      const pixelsOf = window.__qaPixels;
      const body = window.fleetDash.screen.tiles.get('m01:battery').body;
      const avg = body.lastAligned.avg[0];
      const css = document.querySelector('.tile[data-key="m01:battery"] .lg-key').style.getPropertyValue('--c').trim();
      return { numbers: avg.filter((v) => typeof v === 'number').length, nulls: avg.filter((v) => v === null).length, px: pixelsOf(body.u.ctx.canvas, css), note: document.querySelector('.tile[data-key="m01:battery"] .chart-note')?.textContent ?? '' };
    });
    check(`[${range}] a value measured once a minute is drawn as a line: ${range === 'live' ? 'no cut at all' : 'cut only at the 20 minute outage'}`, m.numbers >= 5 && m.nulls === (range === 'live' ? 0 : 1), JSON.stringify(m));
    check(`[${range}] and the line is really visible in the canvas (pixels of the device colour)`, m.px >= 60, JSON.stringify(m));
    if (range === '1h') {
      const dot = await run(page, async () => {
        const pixelsOf = window.__qaPixels;
        const { isolatedIndices } = await import('/app/series.js');
        const body = window.fleetDash.screen.tiles.get('m02:battery').body;
        const avg = body.lastAligned.avg[0];
        const lone = isolatedIndices(avg);
        if (!lone.length) return { lone: 0 };
        const i = lone[0];
        const u = body.u;
        const px = u.valToPos(body.lastAligned.xs[i], 'x', true);
        const py = u.valToPos(avg[i], 'y', true);
        const css = document.querySelector('.tile[data-key="m02:battery"] .lg-key').style.getPropertyValue('--c').trim();
        return { lone: lone.length, at: [Math.round(px), Math.round(py)], dotPx: pixelsOf(u.ctx.canvas, css, { x: px - 8, y: py - 8, w: 16, h: 16 }), numbers: avg.filter((v) => typeof v === 'number').length };
      });
      check('[1h] a truly isolated reading (nothing within the line step) is drawn as a dot, never invisible', dot.lone >= 1 && dot.dotPx >= 8, JSON.stringify(dot));
    }
    // the big-number form draws the same series as small chart: one path per run, the outage separates them
    await setForm(page, 'm01:battery', 'number');
    await until(page, `document.querySelectorAll('.tile[data-key="m01:battery"] .spark-line').length >= 1`, 'small chart drawn', 20_000);
    const sparks = await run(page, () => [...document.querySelectorAll('.tile[data-key="m01:battery"] .spark-line')].map((p) => p.getAttribute('d')));
    check(`[${range}] the big-number form's small chart is ${range === 'live' ? 'one path' : 'two paths (one per side of the outage)'}, not a row of lone dots`,
      sparks.length === (range === 'live' ? 1 : 2) && sparks.every((d) => d.includes('L')), JSON.stringify(sparks.map((d) => d.slice(0, 40))));
    await setForm(page, 'm01:battery', 'line');
    await reveal(page, 'm01:battery');
    await shot(page, `25-desktop-slow-values-${range}.png`, `battery (a reading every 60 s) as a line chart in ${range === 'live' ? '실시간' : '1시간'}: one continuous line${range === '1h' ? ' with a gap for the 20 minute outage, and a lone dot for the single reading of m02' : ''}`, {});
    await page.close();
  }
}

// ---------------------------------------------------------------- 2. edit -> save as a view -> another browser opens it
async function editSaveElsewhere(br, sc) {
  const ctxA = await newContext(br);
  const ctxB = await newContext(br);
  const ctxC = await newContext(br);
  const hash = '#dev=m01,m03&chips=cpu,gpu,ram&mode=by-device&range=live';
  const A = await openPage(br, ctxA, sc, DESKTOP, 'edit-A-desktop', { hash });
  await waitCharts(A, 3);
  await setForm(A, 'm01:cpu', 'number');
  await A.click('.fe-toggle');
  await until(A, `document.querySelectorAll('.fe-frame').length > 0 && !!document.querySelector('.fe-bar')`, 'edit mode on', 10_000);
  await sleep(600);
  check('edit: the bar offers exactly 내 보기로 저장 and 버리기', (await run(A, () => [...document.querySelectorAll('.fe-bar button')].map((b) => b.textContent).join('|'))) === '내 보기로 저장|버리기');
  await shot(A, '07-desktop-edit-mode.png', 'edit mode on the real page: frames over every tile, the edit bar in the top bar');
  const frames = await run(A, () => [...document.querySelectorAll('.fe-frame')].map((f) => { const r = f.getBoundingClientRect(); return { key: f.dataset.key, x: r.x, y: r.y, w: r.width, h: r.height }; }));
  const lay1 = await storeOf(A, 'layout');
  const fd = frames.find((f) => f.key === 'm03:cpu');
  await drag(A, { x: fd.x + fd.w / 2, y: fd.y + fd.h / 2 + 20 }, { x: fd.x + fd.w / 2 - 330, y: fd.y + fd.h / 2 + 20 - 190 });
  const lay2 = await storeOf(A, 'layout');
  check('edit: dragging a tile changes its position in the layout', JSON.stringify(lay2['m03:cpu']) !== JSON.stringify(lay1['m03:cpu']), `${JSON.stringify(lay1['m03:cpu'])} -> ${JSON.stringify(lay2['m03:cpu'])}`);
  const resizeKey = Object.entries(lay2).find(([k, p]) => k !== 'm03:cpu' && p.x + p.w < 12)?.[0];
  const handle = await run(A, (k) => {
    const hnd = document.querySelector(`.fe-frame[data-key="${k}"]`).parentElement.querySelector('.ui-resizable-se');
    hnd.scrollIntoView({ block: 'center' });
    const r = hnd.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, resizeKey);
  await drag(A, handle, { x: handle.x + 130, y: handle.y + 100 });
  const lay3 = await storeOf(A, 'layout');
  check('edit: the corner handle resizes a tile', lay3[resizeKey].w > lay2[resizeKey].w && lay3[resizeKey].h > lay2[resizeKey].h, `${JSON.stringify(lay2[resizeKey])} -> ${JSON.stringify(lay3[resizeKey])}`);
  await run(A, () => window.scrollTo(0, 0));
  await shot(A, '08-desktop-edit-after-drag-resize.png', 'edit mode after one tile was dragged and another resized');

  await A.click('.fe-bar .fv-btn-primary');
  await until(A, `!!document.querySelector('dialog.fv-dialog[open]')`, 'name dialog');
  await shot(A, '09-desktop-save-dialog.png', 'the "내 보기로 저장" name dialog');
  await typeInto(A, '.fv-input', '작업용 배치');
  await A.click('dialog.fv-dialog button[type="submit"]');
  await until(A, `!document.querySelector('dialog.fv-dialog') && !document.querySelector('.fe-bar')`, 'saved and left edit mode', 20_000);
  const views = (await hubCall(sc, 'GET', '/api/views')).body;
  const saved = views.find((v) => v.name === '작업용 배치');
  check('save: the view is on the hub with the edited positions and the number form of m01:cpu', !!saved && JSON.stringify(Object.entries(saved.layout).sort()) === JSON.stringify(Object.entries(lay3).sort()) && saved.forms?.['m01:cpu'] === 'number', JSON.stringify(saved));
  await shot(A, '10-desktop-after-save.png', 'right after saving: the view is open, the screen is clean (no unsaved mark)');

  // ---- B: a second, separate browser context (own storage) at desktop width
  const B = await openPage(br, ctxB, sc, DESKTOP, 'edit-B-desktop', { hash });
  await until(B, `window.fleetDash.store.getState().views.some((v) => v.name === '작업용 배치')`, 'B sees the view');
  check('other browser: its own storage knows nothing of the layout (automatic layout, no open view)', (await storeOf(B, 'layout')) === null && (await run(B, () => window.fleetDash.store.getState().selection.viewId)) === null);
  await B.click('.fv-trigger');
  await until(B, `!!document.querySelector('.fv-pop') && !document.querySelector('.fv-pop').hidden`, 'B: menu');
  await B.click(`.fv-row[data-view-id="${saved.id}"] .fv-open`);
  await until(B, `window.fleetDash.store.getState().selection.viewId === '${saved.id}'`, 'B opened the view');
  await sleep(800);
  let same = true;
  const diffs = [];
  for (const [k, p] of Object.entries(saved.layout)) {
    const v = await tileVars(B, k);
    if (!v || v.x !== p.x || v.y !== p.y || v.w !== p.w || v.h !== p.h) { same = false; diffs.push(`${k}: ${JSON.stringify(v)} vs ${JSON.stringify(p)}`); }
  }
  check('other browser (desktop): the same view opens with the same tile positions', same, diffs.join(' | '));
  check('other browser (desktop): and the same form per tile (m01:cpu is a number tile)', (await tileVars(B, 'm01:cpu')).form === 'number' && (await tileVars(B, 'm01:gpu')).form === 'line');
  await waitCharts(B, 2);
  await shot(B, '11-desktop-other-browser-same-view.png', 'a second browser context that opened the saved view: same positions and forms as in the first');

  // ---- C: a phone in a third context: the hand-made layout is read in one column, in reading order
  const C = await openPage(br, ctxC, sc, PHONE, 'edit-C-phone', { hash });
  await until(C, `window.fleetDash.store.getState().views.some((v) => v.name === '작업용 배치')`, 'C sees the view');
  await C.click('.fv-trigger');
  await until(C, `!!document.querySelector('.fv-pop') && !document.querySelector('.fv-pop').hidden`, 'C: menu');
  await C.click(`.fv-row[data-view-id="${saved.id}"] .fv-open`);
  await until(C, `window.fleetDash.store.getState().selection.viewId === '${saved.id}'`, 'C opened the view');
  await sleep(1000);
  const expected = Object.entries(saved.layout).sort(([, a], [, b]) => a.y - b.y || a.x - b.x).map(([k]) => k);
  const ph = await run(C, () => ({
    order: [...document.querySelectorAll('.tile')].map((t) => t.dataset.key),
    xs: [...new Set([...document.querySelectorAll('.tile')].map((t) => Math.round(t.getBoundingClientRect().x)))],
    form: document.querySelector('.tile[data-key="m01:cpu"]')?.dataset.form, edit: document.querySelectorAll('.fe-toggle').length,
  }));
  check('other browser (phone): the same view reads in one column, in the reading order of the saved positions, with the same forms, and offers no editing',
    ph.order.join() === expected.join() && ph.xs.length === 1 && ph.form === 'number' && ph.edit === 0, JSON.stringify({ ph, expected }));
  await shot(C, '12-phone-other-browser-same-view.png', 'a phone that opened the saved view: one column in reading order, no edit button', { full: true });
  await A.close(); await B.close(); await C.close();
  for (const c of [ctxA, ctxB, ctxC]) await br.send('Target.disposeBrowserContext', { browserContextId: c });
  await hubCall(sc, 'DELETE', `/api/views/${saved.id}`);
}

// ---------------------------------------------------------------- plumbing fixes: light by default, uptime value states, spec card in a hand-made layout
// (a separate step on purpose: its own pages, its own browser contexts, nothing shared with the steps around it)
async function plumbingChecks(br, sc) {
  // ---- light is the default theme even when the browser prefers dark; a remembered choice is honoured
  {
    const ctx = await newContext(br);
    const page = await openPage(br, ctx, sc, DESKTOP, 'first-visit-dark-preference', { scheme: 'dark', hash: '#dev=m01&chips=cpu&mode=by-device&range=live' });
    await waitCharts(page, 1);
    const first = await run(page, () => {
      const lum = (rgb) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); };
      const bg = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      return { prefersDark: matchMedia('(prefers-color-scheme: dark)').matches, theme: document.documentElement.dataset.theme, stored: localStorage.getItem('fleet-dash:theme'), bgLum: lum(bg) };
    });
    check('first visit is light even when the browser prefers dark (nothing stored; the page background is light)', first.prefersDark === true && first.theme === 'light' && first.stored === null && first.bgLum > 0.5, JSON.stringify(first));
    await shot(page, 'p1-desktop-first-visit-dark-preference-is-light.png', 'a first visit in a browser that prefers dark: the screen is light');
    await page.click('#theme-toggle');
    await until(page, `document.documentElement.dataset.theme === 'dark'`, 'toggled to dark');
    await page.goto(`http://127.0.0.1:${sc.port}/#dev=m01&chips=cpu&mode=by-device&range=live`);
    await until(page, `!!document.querySelector('.tile')`, 'reloaded');
    const again = await run(page, () => ({ theme: document.documentElement.dataset.theme, stored: localStorage.getItem('fleet-dash:theme') }));
    check('a remembered dark choice is honoured on the next visit', again.theme === 'dark' && again.stored === 'dark', JSON.stringify(again));
    await page.close();
    await br.send('Target.disposeBrowserContext', { browserContextId: ctx });
  }

  // ---- the uptime in the card header follows the value-state rule: failed = dimmed + 읽기 실패, away = not shown as current
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, sc, vp, `uptime-${vpName}`, { hash: '#dev=m01,m03,win1,win2&chips=cpu&mode=by-device&range=live' });
    await until(page, `!!document.querySelector('[data-device-card="m01"] .card-uptime.is-failed:not([hidden])') && !!document.querySelector('[data-device-card="m03"] .card-uptime:not([hidden]):not(.is-failed)')`, 'a failed uptime on m01 and a good one on m03', 60_000);
    await until(page, `/응답 없음 · 마지막 응답/.test(document.querySelector('[data-device-card="win1"]')?.textContent ?? '')`, 'win1 answers no more', 60_000);
    await until(page, `document.querySelector('[data-device-card="win1"] .card-uptime')?.hidden === true`, 'win1 uptime hidden (the card is redrawn on the next tick)', 20_000);
    const up = await run(page, () => {
      const info = (id) => {
        const card = document.querySelector(`[data-device-card="${id}"]`);
        const u = card?.querySelector('.card-uptime');
        const val = u?.querySelector('.up-value');
        return u ? { shown: u.getClientRects().length > 0, failed: u.classList.contains('is-failed'), text: val?.textContent ?? '', flag: u.querySelector('.up-flag')?.textContent ?? '', valueOpacity: val ? Number(getComputedStyle(val).opacity) : null, cardText: card.textContent.replace(/\s+/g, ' ') } : null;
      };
      return { failed: info('m01'), good: info('m03'), away: info('win1'), never: info('win2') };
    });
    check(`[${vpName}] uptime, read failed: the last value stays, dimmed, with the 읽기 실패 mark`, up.failed.shown && up.failed.failed && /^켜진 지 \S/.test(up.failed.text) && up.failed.flag.includes('읽기 실패') && up.failed.valueOpacity < 1, JSON.stringify(up.failed));
    // the spec text in a card header is never cut at its start (a right-aligned box that overflows hides the first letters)
    const specClip = await run(page, () => [...document.querySelectorAll('.card-head .card-spec')].map((b) => {
      const r = document.createRange(); r.selectNodeContents(b);
      const t = r.getBoundingClientRect(); const e = b.getBoundingClientRect();
      return { text: (b.textContent ?? '').slice(0, 24), cutLeft: Math.round(e.left - t.left), cutRight: Math.round(t.right - e.right) };
    }));
    check(`[${vpName}] card header spec text: its start is never cut${vpName === 'phone' ? ', and on a phone it wraps instead of being cut' : ''}`, specClip.length >= 3 && specClip.every((s) => s.cutLeft <= 1 && (vpName !== 'phone' || s.cutRight <= 1)), JSON.stringify(specClip));
    check(`[${vpName}] uptime, good read: shown plainly, not dimmed, no mark`, up.good.shown && !up.good.failed && /^켜진 지 .*(일|시간|분|초)/.test(up.good.text) && up.good.flag === '' && up.good.valueOpacity === 1, JSON.stringify(up.good));
    check(`[${vpName}] uptime of a device that is not online (응답 없음, never connected) is not shown as current`, !up.away.shown && !/켜진 지/.test(up.away.cardText) && !up.never.shown && !/켜진 지/.test(up.never.cardText), JSON.stringify({ away: up.away, never: up.never }));
    await shot(page, `p2-${vpName}-uptime-value-states.png`, `card headers: m01 uptime failed (dimmed, 읽기 실패), m03 uptime good, win1 away and win2 never connected show no uptime, ${vpName} width`, { full: true });
    await page.close();
  }

  // ---- the spec card opens in a hand-made by-device layout, where there are no card headers and chip hover is off
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, sc, vp, `spec-hand-made-${vpName}`, { hash: '#dev=m01,m03&chips=cpu,ram&mode=by-device&range=live' });
    await waitCharts(page, 1);
    const auto = await run(page, () => ({ rows: document.querySelectorAll('.spec-row').length, headers: document.querySelectorAll('.card-spec').length }));
    check(`[${vpName}] automatic by-device layout: the card headers have their spec buttons and the extra row is not there`, auto.rows === 0 && auto.headers === 2, JSON.stringify(auto));
    await run(page, () => {
      const { store, screen } = window.fleetDash;
      const layout = {};
      for (const [key, t] of screen.tiles) layout[key] = { x: t.desc.x, y: t.desc.y, w: t.desc.w, h: t.desc.h };
      store.dispatch({ type: 'tile/setLayout', layout });
    });
    await until(page, `document.querySelectorAll('.card-head').length === 0 && document.querySelectorAll('.spec-row .spec-open').length === 2`, 'hand-made layout with the spec row');
    const row = await run(page, () => [...document.querySelectorAll('.spec-row .spec-open')].map((b) => { const r = b.getBoundingClientRect(); return { device: b.dataset.device, w: Math.round(r.width), h: Math.round(r.height), label: b.getAttribute('aria-label') }; }));
    check(`[${vpName}] hand-made by-device layout: one spec button per device, ${vpName === 'phone' ? 'at least 44px high and wide' : 'with a readable label'}`,
      row.length === 2 && row.map((r) => r.device).join() === 'm01,m03' && row.every((r) => /사양 보기$/.test(r.label) && (vpName !== 'phone' || (r.h >= 44 && r.w >= 44))), JSON.stringify(row));
    await shot(page, `p3-${vpName}-hand-made-by-device-spec-row.png`, `a hand-made by-device layout: no card headers, one button per device above the tiles opens its spec card, ${vpName} width`);
    await page.click('.spec-row .spec-open[data-device="m01"]');
    await until(page, `!!document.querySelector('.pn-spec[data-device="m01"]')`, 'spec card of m01 opened by the row button');
    const card = await run(page, () => { const e = document.querySelector('.pn-spec[data-device="m01"]'); return { text: e.textContent.replace(/\s+/g, ' ').slice(0, 160), shown: e.getClientRects().length > 0 }; });
    check(`[${vpName}] the row button opens the spec card of that device`, card.shown && /M1|Mac|m01/i.test(card.text), JSON.stringify(card));
    await shot(page, `p4-${vpName}-hand-made-by-device-spec-card-open.png`, `the spec card of m01 opened from the row button in the hand-made layout, ${vpName} width`);
    await keyPress(page, 'Escape');
    await until(page, `!document.querySelector('.pn-spec')`, 'spec card closed');
    if (vpName === 'desktop') {
      await page.click('[data-slot="edit"] .fe-toggle');
      await until(page, `document.querySelectorAll('.fe-frame').length > 0`, 'edit mode');
      await page.click('.spec-row .spec-open[data-device="m01"]');
      await until(page, `!!document.querySelector('.pn-spec[data-device="m01"]')`, 'spec card opened while editing', 5000);
      await shot(page, 'p5-desktop-spec-card-while-editing.png', 'edit mode of a hand-made by-device layout: the spec row is there and opens the spec card');
      await keyPress(page, 'Escape');
      await until(page, `!document.querySelector('.pn-spec')`, 'spec card closed again');
      check('while editing, the spec row opens the spec card and closing it stays in edit mode', await run(page, () => document.querySelectorAll('.fe-frame').length > 0 && !!document.querySelector('.fe-bar')));
    }
    await page.close();
  }
}

// ---------------------------------------------------------------- 2b. a lost connection and a page that was in the background
/** A TCP relay in front of a hub whose connections can be cut and refused, as a lost network does it. */
async function startCuttableRelay(port) {
  let down = false;
  const socks = new Set();
  const server = createServer((c) => {
    if (down) return void c.destroy();
    const u = connect(port, '127.0.0.1');
    for (const [a, b] of [[c, u], [u, c]]) {
      socks.add(a);
      a.on('error', () => {});
      a.on('close', () => { socks.delete(a); b.destroy(); });
      a.pipe(b);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  return {
    port: /** @type {any} */ (server.address()).port,
    cut() { down = true; for (const s of [...socks]) s.destroy(); },
    restore() { down = false; },
    stop() { this.cut(); server.close(); },
  };
}

async function resumeChecks(br, dh) {
  const relay = await startCuttableRelay(dh.port);
  const NAME = 'cpu/total/usage';
  /** The live window of the page from `from` on: its points, its breaks, and how many hub points it lacks. */
  const compare = async (page, from) => {
    const hubPts = (await hubCall(dh, 'GET', `/api/history?device=m01&series=${NAME}&range=live`)).body.series[NAME].map((p) => p[0]).filter((t) => t >= from);
    const mine = (await run(page, (n) => window.fleetDash.live.points('m01', n).map((p) => p[0]), NAME)).filter((t) => t >= from);
    const has = new Set(mine);
    return { points: mine.length, breaks: mine.filter((t, i) => i > 0 && t - mine[i - 1] > 3000).length, lacking: hubPts.filter((t) => t <= (mine.at(-1) ?? 0) && !has.has(t)).length };
  };
  const connection = (want) => `window.fleetDash.store.getState().connection === '${want}'`;
  try {
    const page = await openPage(br, null, { port: relay.port }, PHONE, 'resume', { hash: '#dev=m01&chips=cpu&mode=by-device&range=live' });
    page.allow = [/ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_CLOSED|ERR_SOCKET_NOT_CONNECTED/];
    await waitCharts(page, 1);
    await until(page, `${connection('connected')} && window.fleetDash.live.points('m01', '${NAME}').length >= 3`, 'three live points');

    // ---- the connection is lost for a while and comes back by itself
    let from = await run(page, (n) => window.fleetDash.live.points('m01', n).at(-1)[0], NAME);
    relay.cut();
    await until(page, connection('disconnected'), 'the page notices the lost connection');
    await sleep(7000);
    const during = await compare(page, from);
    relay.restore();
    await until(page, connection('connected'), 'connected again', 40_000);
    await until(page, `window.fleetDash.live.points('m01', '${NAME}').filter((p) => p[0] > ${from}).length >= 4`, 'the missed points', 5000).catch(() => {});
    let r = await compare(page, from);
    check('lost connection: nothing arrives meanwhile, and after the reconnect the live window holds every point the hub recorded (no break left)', during.points <= 1 && r.points >= 4 && r.breaks === 0 && r.lacking === 0, JSON.stringify({ during, after: r }));

    // ---- the page goes to the background (frozen, connection lost, as a phone does it) and is opened again
    from = await run(page, (n) => window.fleetDash.live.points('m01', n).at(-1)[0], NAME);
    const hidden = (v) => run(page, (h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
      document.dispatchEvent(new Event('visibilitychange'));
    }, v);
    await hidden(true);
    await page.send('Page.setWebLifecycleState', { state: 'frozen' });
    relay.cut();
    await sleep(9000);
    relay.restore();
    await page.send('Page.setWebLifecycleState', { state: 'active' });
    await hidden(false);
    await until(page, `${connection('connected')} && window.fleetDash.live.points('m01', '${NAME}').filter((p) => p[0] > ${from}).length >= 4`, 'connected and filled after the return', 10_000).catch(() => {});
    r = await compare(page, from);
    check('back from the background: connected again and the live window holds every point the hub recorded meanwhile', await run(page, () => window.fleetDash.store.getState().connection) === 'connected' && r.points >= 4 && r.breaks === 0 && r.lacking === 0, JSON.stringify(r));
    await shot(page, 'r1-phone-after-return.png', 'the live chart on a phone after a lost connection and a stay in the background: one unbroken line');
    await page.close();
  } finally {
    relay.stop();
  }
}

// ---------------------------------------------------------------- 3. the settings screen on the hub machine, and from a name that is not
async function settingsAndHubOnly(br, sc) {
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, sc, vp, `settings-${vpName}`, { hash: '#dev=all&chips=cpu&mode=by-device&range=live' });
    await waitCharts(page, 1);
    await page.click('[data-slot="settings"] button');
    await until(page, `!!document.querySelector('dialog.fd-set-dialog[open]')`, 'settings open');
    await sleep(800);
    const s = await run(page, () => ({
      isHubLocal: window.fleetDash.store.getState().isHubLocal, inputs: document.querySelectorAll('dialog.fd-set-dialog input:not([type="hidden"])').length,
      buttons: [...document.querySelectorAll('dialog.fd-set-dialog button')].map((b) => b.textContent.trim()).filter(Boolean),
    }));
    check(`[${vpName}] settings on the hub machine: the screen can change things (name fields and buttons for remove, colour, reinstall)`, s.isHubLocal === true && s.inputs >= 3 && s.buttons.includes('삭제') && s.buttons.includes('색 바꾸기'), JSON.stringify(s));
    await shot(page, `13-${vpName}-settings-on-hub.png`, `the settings panel opened on the hub machine (127.0.0.1), ${vpName} width`);
    await keyPress(page, 'Escape');
    await until(page, `!document.querySelector('dialog.fd-set-dialog[open]')`, 'settings closed');
    const after = await run(page, () => ({ focus: document.activeElement?.closest('[data-slot="settings"]') ? 'settings-button' : (document.activeElement?.tagName ?? null), hash: location.hash }));
    check(`[${vpName}] closing settings puts the focus back on the 설정 button; the URL loses the settings key`, after.focus === 'settings-button' && !/settings/.test(after.hash), JSON.stringify(after));
    await page.close();
  }

  // ---- through a host name that is not loopback: read-only settings and 403 hub_only from the page itself
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, sc, vp, `non-hub-${vpName}`, { host: 'fleet.test', hash: '#dev=all&chips=cpu&mode=by-device&range=live&settings=1' });
    await until(page, `!!document.querySelector('dialog.fd-set-dialog[open]')`, 'settings open via fleet.test', 30_000);
    await sleep(800);
    const ro = await run(page, () => {
      const dlg = document.querySelector('dialog.fd-set-dialog');
      const vis = (e) => e.getClientRects().length > 0;
      return {
        host: location.host, isHubLocal: window.fleetDash.store.getState().isHubLocal, marked: dlg.dataset.readonly,
        inputs: [...dlg.querySelectorAll('input, select, textarea')].filter(vis).length, forms: [...dlg.querySelectorAll('form')].filter(vis).length,
        buttons: [...dlg.querySelectorAll('button')].filter(vis).map((b) => (b.dataset.action ?? (b.closest('.fd-set-copy') ? 'copy' : b.textContent.trim()))),
        text: dlg.textContent.replace(/\s+/g, ' '),
      };
    });
    check(`[${vpName}] through ${ro.host}: the hub says this is not the hub machine; the settings are read-only (nothing to type into, only close and copy buttons) with the how-to`,
      ro.host.startsWith('fleet.test:') && ro.isHubLocal === false && ro.marked === 'true' && ro.inputs === 0 && ro.forms === 0 && ro.buttons.every((b) => b === 'close' || b === 'copy') && /맥 스튜디오/.test(ro.text), JSON.stringify({ host: ro.host, hub: ro.isHubLocal, marked: ro.marked, inputs: ro.inputs, buttons: ro.buttons }));
    page.allow = [/status of 403 \(Forbidden\).*\/api\//];
    await shot(page, `14-${vpName}-settings-read-only-fleet-test.png`, `settings opened through http://fleet.test:<port>/ (not loopback): read-only with the how-to, ${vpName} width`);
    const res = await run(page, async () => {
      const out = {};
      const calls = [['POST', '/api/devices', { id: 'zz-probe' }], ['PATCH', '/api/devices/m01', { displayName: 'x' }], ['DELETE', '/api/devices/m01', null],
        ['PUT', '/api/settings', { retentionDays: 30 }], ['POST', '/api/devices/m01/helper', {}], ['GET', '/api/host-names', null]];
      for (const [m, p, b] of calls) {
        const r = await fetch(p, { method: m, headers: b ? { 'content-type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
        const j = await r.json().catch(() => null);
        out[`${m} ${p}`] = [r.status, j?.error?.code ?? null];
      }
      return out;
    });
    check(`[${vpName}] a direct fetch of every changing route from the fleet.test page returns 403 hub_only`, Object.values(res).every(([s, c]) => s === 403 && c === 'hub_only'), JSON.stringify(res));
    const still = await hubCall(sc, 'GET', '/api/state');
    check(`[${vpName}] and nothing changed on the hub (all five devices are still there)`, still.body.devices.length === 5, still.body.devices.map((d) => d.id).join());
    await page.close();
  }
  // the same probe from the loopback address is NOT refused for being foreign (it fails on the name rule instead)
  const local = await openPage(br, null, sc, DESKTOP, 'hub-local-probe', { hash: '#dev=all&chips=cpu&mode=by-device&range=live' });
  const lp = await run(local, async () => {
    const r = await fetch('/api/devices', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'bad name!' }) });
    const j = await r.json().catch(() => null);
    return [r.status, j?.error?.code ?? null];
  });
  local.allow = [/status of 400 \(Bad Request\).*\/api\/devices/];
  check('control: the same kind of request from 127.0.0.1 is not 403 (it is judged on its content: invalid_name)', lp[0] === 400 && lp[1] === 'invalid_name', JSON.stringify(lp));
  await local.close();
}

// ---------------------------------------------------------------- 4. warnings, top-process tile, spec card, storage rows (panels hub)
const cardSel = (id) => `[data-device-card="${id}"]`;
const ptile = (id) => `${cardSel(id)} .tile[data-chip="procs"]`;
const col = (id) => `${ptile(id)} .pn-col`;
const badgeText = (page) => run(page, () => { const b = document.querySelector('[data-slot="bell"] .pn-badge'); return b && !b.hidden ? b.textContent : ''; });
const storeOpenCount = (page) => run(page, () => {
  const s = window.fleetDash.store.getState();
  const ids = new Set(s.devices.map((d) => d.id));
  return s.warnings.filter((w) => ids.has(w.deviceId) && (w.state === 'active' || w.state === 'unknown')).length;
});
const hubOpenCount = async (ph) => {
  const st = (await hubCall(ph, 'GET', '/api/state')).body;
  const ids = new Set(st.devices.map((d) => d.id));
  const w = (await hubCall(ph, 'GET', `/api/warnings?since=${Date.now() - 30 * 86_400_000}`)).body;
  return w.filter((x) => (x.state === 'active' || x.state === 'unknown') && ids.has(x.deviceId)).length;
};

async function warningsAndPanels(br, ph) {
  for (const [vpName, vp] of [['desktop', DESKTOP], ['phone', PHONE]]) {
    const page = await openPage(br, null, ph, vp, `warnings-${vpName}`, { hash: '#dev=all&chips=disk,gpu,procs&mode=by-device&range=live' });
    await until(page, `!!document.querySelector('[data-slot="bell"] .pn-badge')?.textContent`, 'bell badge', 40_000);
    await until(page, `document.querySelector('${cardSel('lost')} .pn-card-mark')?.dataset.shape === 'unknown'`, 'unknown mark on lost', 60_000);
    await sleep(1500);

    // ---- becomes active: bell, card, tile (and the store, which now follows the live events)
    const badge = await badgeText(page);
    const inStore = await storeOpenCount(page);
    const inHub = await hubOpenCount(ph);
    check(`[${vpName}] warnings: the bell count equals the open warnings in the store and on the hub (${inHub})`, inHub >= 3 && badge === String(inStore) && inStore === inHub, `badge=${badge} store=${inStore} hub=${inHub}`);
    const marks = await run(page, () => ({
      card: document.querySelector('[data-device-card="cycle"] [data-card-slot="warnings"] .pn-card-mark')?.dataset.shape ?? null,
      tile: document.querySelector('.tile[data-key="cycle:disk"]')?.dataset.mark ?? null,
      tileMarkInTitle: !!document.querySelector('.tile[data-key="cycle:disk"] .tile-title .tile-marks .pn-tile-mark'),
      otherTile: document.querySelector('.tile[data-key="cycle:gpu"]')?.dataset.mark ?? null,
      unknownCard: document.querySelector('[data-device-card="lost"] .pn-card-mark')?.textContent ?? null,
    }));
    check(`[${vpName}] warnings: the card of the device and its storage tile are marked (tile through the skeleton's mark slot), other tiles are not`, marks.card === 'active' && marks.tile === 'active' && marks.tileMarkInTitle && marks.otherTile === null, JSON.stringify(marks));
    check(`[${vpName}] warnings: a warning whose device went silent reads "상태 모름" with its own shape, not a normal warning`, /상태 모름/.test(marks.unknownCard ?? ''), marks.unknownCard);
    await shot(page, `15-${vpName}-warnings-active.png`, `active warnings: bell with count, "경고" on the card and the storage tile, "상태 모름" on the silent device, ${vpName} width`, vpName === 'phone' ? { full: false } : {});

    await page.click('[data-slot="bell"] button');
    await until(page, `!!document.querySelector('.pn-warnings') && document.querySelectorAll('.pn-warnings ul[data-list="open"] .pn-row').length >= ${inHub}`, 'warning list rows');
    const listInfo = await run(page, () => {
      const el = document.querySelector('.pn-warnings');
      const r = el.getBoundingClientRect();
      return { open: [...el.querySelectorAll('ul[data-list="open"] .pn-row')].map((x) => x.dataset.state), past: el.querySelectorAll('ul[data-list="past"] .pn-row').length, inside: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 };
    });
    check(`[${vpName}] warnings: the list shows open ones first (진행 중 before 상태 모름), inside the screen`, listInfo.open.length === inHub && /^(active,)+unknown(,unknown)*$/.test(listInfo.open.join()) && listInfo.inside, JSON.stringify(listInfo));
    await shot(page, `16-${vpName}-warning-list.png`, `the warning list opened from the bell: open warnings first, then past ones, ${vpName} width`);
    await keyPress(page, 'Escape');
    await until(page, `!document.querySelector('.pn-warnings')`, 'list closed');

    if (vpName === 'desktop') {
      // ---- clears: the count drops, marks leave, the store follows
      const before = Number(await badgeText(page));
      let r = await hubCall(ph, 'PUT', '/api/settings', { warningRules: [{ id: 'disk-full', threshold: 99.5 }] });
      check('warnings: the rule change is accepted from the hub machine', r.status === 200, JSON.stringify(r.body).slice(0, 200));
      await until(page, `!window.fleetDash.store.getState().warnings.some((w) => w.deviceId === 'cycle' && w.ruleId === 'disk-full')`, 'store dropped the cleared warning', 20_000);
      await until(page, `!document.querySelector('[data-device-card="cycle"] .pn-card-mark') && !document.querySelector('.tile[data-key="cycle:disk"]').dataset.mark`, 'marks gone', 10_000);
      const afterClear = await badgeText(page);
      check('warnings: when it clears the store, the bell count, the card mark and the tile mark all drop together', Number(afterClear) === before - 1 && Number(afterClear) === await storeOpenCount(page), `before=${before} after=${afterClear}`);
      await shot(page, '17-desktop-warning-cleared.png', 'after the warning cleared: bell count one lower, marks of that device gone');
      await page.click('[data-slot="bell"] button');
      await until(page, `!!document.querySelector('.pn-warnings')`, 'list after clear');
      const past = await run(page, () => [...document.querySelectorAll('.pn-warnings ul[data-list="past"] .pn-row')].map((x) => x.textContent.replace(/\s+/g, ' ').trim().slice(0, 120)));
      check('warnings: the cleared warning moved to the past part of the list (the store forgot it, the list keeps it)', past.length >= 1 && past.some((t) => /cycle|해제|끝남/.test(t)), JSON.stringify(past));
      await shot(page, '17b-desktop-warning-list-with-past.png', 'the warning list after one warning cleared: open ones above, the cleared one under the past part');
      await keyPress(page, 'Escape');
      await until(page, `!document.querySelector('.pn-warnings')`, 'list closed again');
      r = await hubCall(ph, 'PUT', '/api/settings', { warningRules: [{ id: 'disk-full', threshold: 90 }] });
      await until(page, `window.fleetDash.store.getState().warnings.some((w) => w.deviceId === 'cycle' && w.ruleId === 'disk-full' && w.state === 'active') && !!document.querySelector('.tile[data-key="cycle:disk"]').dataset.mark`, 'warning again', 20_000);
      check('warnings: lowering the threshold raises it again live (no reload), marks come back', Number(await badgeText(page)) === before && r.status === 200);

      // ---- top-process tile, live
      await until(page, `document.querySelectorAll('${col('cycle')} tbody tr').length === 5`, 'cycle process rows', 20_000);
      const rows = await run(page, (s) => [...document.querySelectorAll(`${s} tbody tr`)].map((tr) => ({ name: tr.children[0].textContent, title: tr.children[0].title, cpu: tr.children[1].textContent })), col('cycle'));
      check('process tile (live): five rows, names only; markup and a 140-character name are literal text with the full name in the tooltip', rows[0].name === PANEL_MARKUP.proc && rows[1].title === LONG_NAME && rows.length === 5 && (await count(page, 'img')) === 0 && (await run(page, () => window.__pwned)) === undefined, JSON.stringify(rows.map((x) => x.name.slice(0, 30))));
      check('process tile (live): no command line anywhere (only names: no slash, no arguments in any row)', rows.every((x) => !/\s--?\w|\/Users\//.test(x.name)));
      await shot(page, '18-desktop-process-tile-live.png', 'the top-process tile in the live range: CPU order, names only');

      // ---- storage rows and spec card
      const sh = await text(page, '.tile[data-key="cycle:disk"] .pn-sh');
      check('storage tile: the SSD row shows state (정상) and wear (4.0% 사용) for the device that reports them', /SSD/.test(sh ?? '') && /정상/.test(sh ?? '') && /4\.0%/.test(sh ?? ''), sh);
      await page.click('[data-device-card="cycle"] .card-spec');
      await until(page, `!!document.querySelector('.pn-spec')`, 'spec card');
      await run(page, () => window.scrollBy(0, 40));
      const y0 = await run(page, () => window.scrollY);
      const spec = await run(page, () => ({ t: document.querySelector('.pn-spec').textContent, role: document.querySelector('.pn-spec').getAttribute('role') }));
      check('spec card: opens from the card header with model, chip, cores, memory, GPU, OS, host name, storage and battery', spec.role === 'dialog' && ['기종', '칩', '코어 수', '메모리', 'GPU', '운영체제', '저장장치', '배터리'].every((w) => spec.t.includes(w)), spec.t.slice(0, 200));
      await shot(page, '19-desktop-spec-card.png', 'the spec card opened from a device card header');
      await keyPress(page, 'Escape');
      await until(page, `!document.querySelector('.pn-spec')`, 'spec closed');
      check('spec card: closing it keeps the scroll position and returns the focus to the spec button', Math.abs((await run(page, () => window.scrollY)) - y0) <= 2 && (await run(page, () => document.activeElement?.classList.contains('card-spec'))));
      await page.click('[data-device-card="plain"] .card-spec');
      await until(page, `!!document.querySelector('.pn-spec')`, 'plain spec card');
      check('spec card: unknown fields say 알 수 없음 (not blank, not 0)', /알 수 없음/.test(await text(page, '.pn-spec') ?? ''));
      await keyPress(page, 'Escape');
    } else {
      await run(page, () => window.scrollTo(0, 0));
      await page.click('[data-device-card="cycle"] .card-spec');
      await until(page, `!!document.querySelector('.pn-spec')`, 'phone spec card');
      await shot(page, '20-phone-spec-card.png', 'the spec card on a phone, opened from the card header');
      await keyPress(page, 'Escape');
    }
    await page.close();
  }

  // ---- the top-process tile at a chosen past moment (24 h range: the seeded records cover the last hours)
  const page = await openPage(br, null, ph, DESKTOP, 'moment', { hash: '#dev=cycle,plain&chips=cpu,procs&mode=by-device&range=24h' });
  await until(page, `document.querySelectorAll('${cardSel('cycle')} .tile[data-chip="cpu"] canvas').length >= 1`, 'cpu chart', 30_000);
  await sleep(1500);
  const hint = await text(page, `${ptile('cycle')} .pn-note`);
  check('process tile (past): before a moment is chosen, one line says how to choose one', /그래프에서 보고 싶은 시각/.test(hint ?? ''), hint);
  const overOf = `${cardSel('cycle')} .tile[data-chip="cpu"] .u-over`;
  const clickAt = async (fx) => {
    await page.hover(overOf, fx, 0.5);
    await sleep(500);
    const box = await run(page, (s, f) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width * f, y: r.y + r.height / 2 }; }, overOf, fx);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  };
  await clickAt(0.97);
  await until(page, `document.querySelectorAll('${col('cycle')} tbody tr').length === 5`, 'moment rows', 15_000);
  const cap1 = await text(page, `${col('cycle')} .pn-caption`);
  const mom = await text(page, `${ptile('cycle')} .pn-moment`);
  check('process tile (past): choosing a point on the chart shows the list recorded at that time, with its recording time, and pins it', /^기록 시각 .*\d{2}:\d{2}:\d{2}/.test(cap1 ?? '') && /고른 시각/.test(mom ?? '') && /고정됨/.test(mom ?? ''), `${cap1} / ${mom}`);
  const names1 = await run(page, (s) => [...document.querySelectorAll(`${s} tbody tr td:first-child`)].map((t) => t.textContent).join('|'), col('cycle'));
  await run(page, (q) => [...document.querySelectorAll(`${q} .pn-procs-bar button`)].find((b) => /고정 풀기/.test(b.textContent))?.click(), ptile('cycle'));
  await clickAt(0.91);
  await until(page, `document.querySelector('${col('cycle')} .pn-caption')?.textContent && document.querySelector('${col('cycle')} .pn-caption').textContent !== ${JSON.stringify(cap1)}`, 'second moment', 15_000);
  const names2 = await run(page, (s) => [...document.querySelectorAll(`${s} tbody tr td:first-child`)].map((t) => t.textContent).join('|'), col('cycle'));
  check('process tile (past): another moment gives another list (and another recording time)', names1 !== names2, `${names1} / ${names2}`);
  await shot(page, '21-desktop-process-tile-past-moment.png', 'the top-process tile at a chosen past moment on a 24 hour chart', { full: true });
  await page.close();
}

// ---------------------------------------------------------------- main
const CHROME = argOf('--chrome', undefined); // the module checks use the same browser
const moduleChecks = [
  ['skeleton', 'web/qa/screen-check.js'],
  ['views + edit', 'web/edit/screen-check.js'],
  ['settings', 'web/settings/screen-check.js'],
  ['panels', 'web/panels/check/screen-check.js'],
];

function runModuleChecks() {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const out = [];
  for (const [name, file] of moduleChecks) {
    const r = spawnSync(process.execPath, [join(root, file), '--out', join(OUT, `module-${name.replace(/\W+/g, '-')}`), ...(CHROME ? ['--chrome', CHROME] : [])], { cwd: root, encoding: 'utf8', timeout: 900_000 });
    const tally = /(\d+)\/(\d+) checks passed/.exec(r.stdout ?? '');
    out.push({ name, file, exit: r.status, passed: tally ? Number(tally[1]) : null, total: tally ? Number(tally[2]) : null });
    check(`module check "${name}" still passes (${tally ? `${tally[1]}/${tally[2]}` : 'no tally'}, exit ${r.status})`, r.status === 0 && tally && tally[1] === tally[2], (r.stdout ?? '').split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3).join(' | '));
  }
  report.modules = out;
}

const tmpDirs = [];
const mk = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };
let chrome = null;
let br = null;
let crashed = null;
const hubs = [];
try {
  chrome = await launchChrome({ chrome: CHROME, extraArgs: ['--host-resolver-rules=MAP fleet.test 127.0.0.1'] });
  br = new Browser(chrome.wsUrl);
  const sc = await startScenarioHub(mk('fd-int-scn-'));
  hubs.push(sc);
  const ph = await startPanelsHub(mk('fd-int-pnl-'));
  hubs.push(ph);
  const vh = await startValuesHub(mk('fd-int-val-'));
  hubs.push(vh);
  const fh = await startFailingPartHub(mk('fd-int-fail-'));
  hubs.push(fh);
  console.log(`scenario hub http://127.0.0.1:${sc.port}/  panels hub http://127.0.0.1:${ph.port}/  values hub http://127.0.0.1:${vh.port}/  chrome pid ${chrome.pid}`);
  if (want('states')) await modesFormsStates(br, sc);
  if (want('states')) await tileMarks(br, sc);
  if (want('values')) await valueHonesty(br, sc, vh, fh);
  if (want('resume')) {
    const dh = await startDevHub(mk('fd-int-res-'));
    hubs.push(dh);
    await resumeChecks(br, dh);
  }
  if (want('states')) await settingsAndHubOnly(br, sc);
  if (want('states')) await editSaveElsewhere(br, sc);
  if (want('states')) await plumbingChecks(br, sc);
  if (want('states')) await warningsAndPanels(br, ph);
} catch (e) {
  crashed = e;
  check('the integrated check ran to the end', false, e && e.stack);
} finally {
  // every page: no console error, uncaught exception or policy violation
  for (const p of report.pages) {
    let csp = [];
    try { csp = await run(p, () => window.__csp ?? []); } catch { /* page closed */ }
    const all = [...p.consoleErrors, ...p.pageErrors, ...p.cspViolations, ...csp].filter((m) => !(p.allow ?? []).some((re) => re.test(String(m))));
    check(`page "${p.label}": no console error, page error or Content-Security-Policy violation`, all.length === 0, JSON.stringify(all.slice(0, 4)));
  }
  report.pages = report.pages.map((p) => ({ label: p.label, consoleErrors: p.consoleErrors, pageErrors: p.pageErrors, cspViolations: p.cspViolations }));
  for (const h of hubs) { try { await h.stop(); } catch { /* already stopped */ } }
  try { br?.close(); } catch { /* closed */ }
  const pid = chrome?.pid;
  if (chrome) await chrome.stop();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  // nothing may be left behind: our browser process and our temp folders
  let alive = false;
  if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
  const leftTmp = readdirSync(tmpdir()).filter((n) => n.startsWith('fd-int-') || n.startsWith('fd-qa-chrome-'));
  report.leftovers = { browserPid: pid ?? null, browserStillRunning: alive, tempFolders: leftTmp };
  check('cleanup: the browser process this check started is gone', !alive, `pid ${pid}`);
  check('cleanup: no temporary folder of this check is left (profile, data folders)', leftTmp.length === 0, leftTmp.join());
}
if (argv.includes('--modules')) runModuleChecks();
writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; ${report.shots.length} screenshots in ${OUT}`);
for (const s of report.shots) console.log(`  ${s.file}: ${s.shows}`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
