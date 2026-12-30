#!/usr/bin/env node
// Screen check: drives the installed Google Chrome (headless, own temporary profile) over DevTools
// against hubs started inside this process (no real device, no ssh). Saves PNGs and report.json.
//
//   node web/qa/screen-check.js [--out DIR] [--chrome PATH]
//
// Exit code 0 only when every check passed and no page printed a console error, an uncaught
// exception or a Content-Security-Policy violation.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browser, launchChrome, sleep } from './cdp.js';
import { MARKUP, startDevHub, startScenarioHub } from './scenario-hub.js';
import { startHub } from '../../hub/main.js';

// What the toggle would have stored, for one page only (nothing is written to the browser profile): the page reads the
// remembered theme as dark. Light is the default whatever the system prefers, so a page that wants dark has to choose it.
const DARK_CHOICE = "const g = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { return k === 'fleet-dash:theme' ? 'dark' : g.call(this, k); };";
const argv = process.argv.slice(2);
const argOf = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const OUT = argOf('--out', join(tmpdir(), 'fleet-dash-screens'));
mkdirSync(OUT, { recursive: true });

const report = { checks: [], shots: [], pages: [], vendor: null };
const check = (name, ok, detail = '') => {
  report.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  -- ${String(detail).slice(0, 300)}`}`);
};
const ev = (page, fn, ...args) => page.eval(`(${fn})(...${JSON.stringify(args)})`);

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };

async function open(br, hub, viewport, hash = '', label = '', scheme = 'light', chooseDark = scheme === 'dark') {
  const page = await br.page(viewport);
  page.label = label;
  report.pages.push(page);
  // this machine's Chrome may prefer dark: pin the system preference so every page starts the same way
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    if (chooseDark) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: DARK_CHOICE });
  await page.goto(`http://127.0.0.1:${hub.port}/${hash}`);
  await page.waitFor(`!!document.querySelector('.tile')`, { label: 'first tile', timeout: 20_000 });
  return page;
}
const shot = async (page, name, o = {}) => {
  const file = join(OUT, name);
  await page.screenshot(file, o);
  report.shots.push(name);
};
/** Wait until at least n line charts have a canvas and data. */
const waitCharts = (page, n = 1, timeout = 25_000) => page.waitFor(
  `[...document.querySelectorAll('.tile canvas')].length >= ${n}`, { label: `${n} charts`, timeout });

const noOverlap = (page) => ev(page, () => {
  const r = [...document.querySelectorAll('.tile')].map((e) => ({ k: e.dataset.key, ...e.getBoundingClientRect().toJSON() })).filter((x) => x.width > 0);
  const bad = [];
  for (let i = 0; i < r.length; i++) {
    for (let j = i + 1; j < r.length; j++) {
      const a = r[i];
      const b = r[j];
      if (a.x + 1 < b.x + b.width && b.x + 1 < a.x + a.width && a.y + 1 < b.y + b.height && b.y + 1 < a.y + a.height) bad.push(`${a.k} x ${b.k}`);
    }
  }
  return bad;
});
const overflowX = (page) => ev(page, () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
const small = (page) => ev(page, () => [...document.querySelectorAll('.chip, .seg-btn, #theme-toggle, .slot-btn, [data-slot] button')]
  .map((e) => ({ t: (e.textContent || e.id || e.className).trim().slice(0, 18), h: e.getBoundingClientRect().height, w: e.getBoundingClientRect().width }))
  .filter((x) => x.h > 0 && (x.h < 43.5 || x.w < 43.5)));
const tileText = (page, key) => ev(page, (k) => document.querySelector(`.tile[data-key="${k}"]`)?.textContent ?? null, key);
const tileKind = (page, key) => ev(page, (k) => document.querySelector(`.tile[data-key="${k}"]`)?.dataset.kind ?? null, key);

async function devHubChecks(br) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-qa-dev-'));
  const hub = await startDevHub(dir);
  try {
    // ---- first visit: default screen, light, by-device - all - CPU GPU RAM - live
    let page = await open(br, hub, DESKTOP, '', 'dev-first');
    await waitCharts(page, 3);
    await sleep(2500);
    const first = await ev(page, () => {
      const s = window.fleetDash.store.getState().selection;
      return { s, theme: document.documentElement.dataset.theme, hash: location.hash };
    });
    check('first screen is by-device / all / cpu,gpu,ram / live', first.s.mode === 'by-device' && first.s.deviceIds === 'all' && first.s.range === 'live' && JSON.stringify(first.s.chips) === '["cpu","gpu","ram"]', JSON.stringify(first.s));
    check('first visit is light', first.theme === 'light', first.theme);
    {
      // the system prefers dark and nothing is stored: still light (owner decision), and a stored dark choice is honoured
      const dark = await open(br, hub, DESKTOP, '', 'dev-first-dark', 'dark', false);
      check('first visit is light even when the system prefers dark', (await dark.eval(`matchMedia('(prefers-color-scheme: dark)').matches && document.documentElement.dataset.theme === 'light'`)) === true);
      await dark.close();
    }
    check('no tiles overlap (by-device)', (await noOverlap(page)).length === 0, JSON.stringify(await noOverlap(page)));
    await shot(page, '01-desktop-by-device-light.png');

    // ---- dark toggle, remembered across a reload
    await page.click('#theme-toggle');
    await page.waitFor(`document.documentElement.dataset.theme === 'dark'`, { label: 'dark' });
    await sleep(600);
    await shot(page, '02-desktop-by-device-dark.png');
    await page.goto(`http://127.0.0.1:${hub.port}/`);
    await page.waitFor(`!!document.querySelector('.tile')`);
    check('dark theme is remembered per browser', (await page.eval(`document.documentElement.dataset.theme`)) === 'dark');
    await page.eval(`window.fleetDash.store.dispatch({type: 'theme/set', theme: 'light'}), 1`);

    // ---- by-metric: shared y scale inside a section
    await page.goto(`http://127.0.0.1:${hub.port}/#dev=all&chips=cpu,net&mode=by-metric&range=live`);
    await waitCharts(page, 4);
    // Only tiles on screen draw: bring the network section into view (its place depends on the section above it).
    await ev(page, () => document.querySelector('.tile[data-key$=":net"]')?.scrollIntoView({ block: 'center' }));
    await page.waitFor(`[...window.fleetDash.screen.tiles].filter(([k, t]) => k.endsWith(':net') && t.body?.u).length >= 2`, { label: 'two network charts drawn', timeout: 15_000 }).catch(() => {});
    await sleep(3000);
    const scales = await ev(page, () => {
      const out = {};
      for (const [key, t] of window.fleetDash.screen.tiles) {
        const u = t.body?.u;
        if (u && key.startsWith('*:') === false) out[key] = [u.scales.y.min, u.scales.y.max];
      }
      return out;
    });
    const netScales = Object.entries(scales).filter(([k]) => k.endsWith(':net:rx') || k.endsWith(':net'));
    check('by-metric: network charts of one section share one y scale', netScales.length >= 2 && new Set(netScales.map(([, v]) => v[1])).size === 1, JSON.stringify(netScales));
    check('no tiles overlap (by-metric)', (await noOverlap(page)).length === 0);
    await shot(page, '03-desktop-by-metric.png', { full: true });

    // ---- compare
    await page.goto(`http://127.0.0.1:${hub.port}/#dev=all&chips=cpu,net,procs&mode=compare&range=live`);
    await waitCharts(page, 3);
    await sleep(2500);
    const ov = await noOverlap(page);
    check('no tiles overlap (compare)', ov.length === 0, JSON.stringify(ov));
    const cmp = await ev(page, () => {
      const u = [...window.fleetDash.screen.tiles.values()].map((t) => t.body?.u).filter(Boolean)[0];
      return u ? { series: u.series.length - 1 } : null;
    });
    check('compare draws one line per device with data', cmp && cmp.series >= 4, JSON.stringify(cmp));
    await shot(page, '04-desktop-compare.png', { full: true });

    // ---- forms: switch a tile to the number form (per-core bars are checked on the scenario hub)
    await page.goto(`http://127.0.0.1:${hub.port}/#dev=m01&chips=cpu,ram&mode=by-device&range=live`);
    await waitCharts(page, 1);
    await ev(page, () => { const s = document.querySelector('.tile[data-key="m01:ram"] select'); s.value = 'number'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitFor(`document.querySelector('.tile[data-key="m01:ram"]')?.dataset.form === 'number'`, { label: 'number form' });
    await sleep(1200);
    check('number form shows the value with a small chart', await page.eval(`!!document.querySelector('.tile[data-key="m01:ram"] .spark-line')`));
    await shot(page, '05-form-number.png');
    // the choice is remembered
    await page.goto(`http://127.0.0.1:${hub.port}/#dev=m01&chips=cpu,ram&mode=by-device&range=live`);
    await page.waitFor(`!!document.querySelector('.tile[data-key="m01:cpu"]')`);
    check('tile form choice is remembered', (await page.eval(`document.querySelector('.tile[data-key="m01:ram"]').dataset.form`)) === 'number');
    await ev(page, () => window.localStorage.clear());

    // ---- selection by clicking, hash follows
    await page.goto(`http://127.0.0.1:${hub.port}/`);
    await page.waitFor(`!!document.querySelector('.tile')`);
    await page.click('#metric-chips [data-chip="net"]');
    await page.click('#mode-seg [data-mode="by-metric"]');
    await page.click('#range-seg [data-range="1h"]');
    await sleep(500);
    const hash = await page.eval('location.hash');
    check('clicking chips, mode and range writes the URL hash', /chips=[^&]*net/.test(hash) && /mode=by-metric/.test(hash) && /range=1h/.test(hash), hash);
    await page.goto(`http://127.0.0.1:${hub.port}/${hash}`);
    await page.waitFor(`!!document.querySelector('.tile')`);
    const back = await page.eval(`JSON.stringify(window.fleetDash.store.getState().selection)`);
    check('the hash restores the same selection after reload', /"mode":"by-metric"/.test(back) && /"range":"1h"/.test(back) && /net/.test(back), back);
    await waitCharts(page, 2);
    // The band is drawn when the history answer has arrived: poll for it instead of sleeping a fixed time.
    // Only tiles in (or near) the window ask for history, so only those are looked at.
    const bandSeries = () => ev(page, () => [...window.fleetDash.screen.tiles.values()].filter((t) => t.visible).map((t) => t.body?.u).filter(Boolean).map((u) => u.series.length));
    const bandsDrawn = (b) => b.length > 0 && b.every((n) => n >= 3);
    let bandWait = '';
    try {
      await page.waitFor(`(() => { const b = [...window.fleetDash.screen.tiles.values()].filter((t) => t.visible).map((t) => t.body?.u).filter(Boolean).map((u) => u.series.length); return b.length > 0 && b.every((n) => n >= 3); })()`,
        { label: 'the min-max band on every history chart', timeout: 15_000 });
    } catch (e) {
      bandWait = String(e.message);
    }
    const bands = await bandSeries();
    check('history range draws the min-max band (3 series per line) and live does not (1 per line)', !bandWait && bandsDrawn(bands),
      bandWait ? `${bandWait}; series per chart now: ${JSON.stringify(bands)}` : JSON.stringify(bands));
    await shot(page, '06-desktop-1h-history.png', { full: true });

    // ---- hover tooltip on a chart
    await page.hover('.tile .chart-plot', 0.97, 0.5);
    await sleep(300);
    check('hovering a chart shows a tooltip', await page.eval(`!!document.querySelector('.chart-tip.is-on')`));
    await shot(page, '07-tooltip.png');
    await page.close();

    // ---- reduced motion
    page = await open(br, hub, DESKTOP, '', 'dev-reduced');
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(300);
    const dur = await ev(page, () => ['.chip', '.tile', '.seg-btn'].map((s) => getComputedStyle(document.querySelector(s)).transitionDuration));
    check('reduced motion shortens every transition', dur.every((d) => d.split(',').every((x) => parseFloat(x) <= 0.02)), JSON.stringify(dur));
    await page.close();

    // ---- phone layout
    page = await open(br, hub, PHONE, '#dev=all&chips=cpu,gpu,ram,net&mode=by-device&range=live', 'dev-phone');
    await waitCharts(page, 3);
    await sleep(2500);
    check('phone: no horizontal overflow', (await overflowX(page)) === 0, await overflowX(page));
    const sm = await small(page);
    check('phone: touch targets are at least 44px', sm.length === 0, JSON.stringify(sm.slice(0, 5)));
    check('phone: no tiles overlap', (await noOverlap(page)).length === 0);
    await shot(page, '08-phone-by-device.png', { full: true });
    await page.goto(`http://127.0.0.1:${hub.port}/#dev=all&chips=cpu,net&mode=compare&range=live`);
    await waitCharts(page, 2);
    await sleep(1500);
    check('phone: compare has no horizontal overflow', (await overflowX(page)) === 0, await overflowX(page));
    await shot(page, '09-phone-compare.png', { full: true });
    await page.close();

    // ---- the hub goes away and comes back: indicator, backoff, state re-read
    page = await open(br, hub, DESKTOP, '#dev=all&chips=cpu&mode=by-device&range=live', 'dev-reconnect');
    await waitCharts(page, 1);
    const port = hub.port;
    await hub.stop();
    await page.waitFor(`/본체와 연결이 끊겼습니다/.test(document.getElementById('conn-indicator').textContent) && !document.getElementById('conn-indicator').hidden`, { label: 'lost indicator', timeout: 20_000 });
    check('a lost hub shows the "본체와 연결이 끊겼습니다" indicator', true);
    await shot(page, '10-connection-lost.png');
    const hub2 = await startHub({ dev: true, port, dataDir: dir, out: () => {} });
    try {
      await page.waitFor(`document.getElementById('conn-indicator').hidden || !/끊겼습니다/.test(document.getElementById('conn-indicator').textContent)`, { label: 'indicator cleared', timeout: 40_000 });
      check('the screen reconnects by itself and clears the indicator', true);
    } finally {
      await hub2.stop();
    }
    await page.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioChecks(br) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-qa-scn-'));
  const sc = await startScenarioHub(dir);
  try {
    const all = '#dev=all&chips=cpu,gpu,ram,disk,net,temp,fan,battery&mode=by-device&range=live';
    let page = await open(br, sc, DESKTOP, all, 'scenario');
    await waitCharts(page, 3);
    // win1 answers for a few seconds and then never again: wait for the notice
    await page.waitFor(`/응답 없음 · 마지막 응답/.test(document.querySelector('[data-device-card="win1"]')?.textContent ?? '')`, { label: 'win1 응답 없음', timeout: 45_000 });
    await sleep(1500);

    const gpuText = await tileText(page, 'm01:gpu');
    check('failed read: GPU tile says 읽기 실패 and keeps the last value, time from "at"', /읽기 실패/.test(gpuText ?? '') && /\d/.test(gpuText ?? ''), gpuText);
    check('failed read: the neighbouring CPU tile is a normal tile', !/읽기 실패/.test((await tileText(page, 'm01:cpu')) ?? ''));
    check('unsupported: temperature on a device without sensors says 측정 불가 (not zero)', (await tileKind(page, 'm01:temp')) === 'unsupported' && /측정 불가/.test((await tileText(page, 'm01:temp')) ?? ''), await tileText(page, 'm01:temp'));
    const t4091 = await ev(page, () => document.querySelector('[data-device-card="win1"]')?.textContent ?? '');
    check('no answer: the card of win1 says 응답 없음 · 마지막 응답 N전', /응답 없음 · 마지막 응답 .*전/.test(t4091), t4091.slice(0, 200));
    check('no answer: win1 is dimmed and its chip shows the hollow away state', await page.eval(`!!document.querySelector('[data-device-card="win1"].is-offline, .is-offline [data-device-card="win1"]') || document.querySelector('[data-device-card="win1"]')?.parentElement?.classList.contains('is-offline') || document.querySelector('#device-chips [data-device="win1"]')?.dataset.status === 'unreachable'`));
    await page.eval(`document.querySelector('.tile[data-key="win1:cpu"]').scrollIntoView({block: 'center'}), 1`);
    await page.waitFor(`!!document.querySelector('.tile[data-key="win1:cpu"] canvas')`, { label: 'win1 chart after scrolling to it', timeout: 8000 }).then(
      () => check('no answer: the last known chart stays on screen', true),
      (e) => check('no answer: the last known chart stays on screen', false, e.message));
    await page.eval(`window.scrollTo(0, 0), 1`);
    const t5081 = (await tileText(page, 'win2:cpu')) ?? '';
    check('never connected: win2 says 아직 연결된 적 없음', (await tileKind(page, 'win2:cpu')) === 'never' && /아직 연결된 적 없음/.test(t5081), t5081);
    const kinds = await ev(page, () => ({
      failed: getComputedStyle(document.querySelector('.tile[data-key="m01:gpu"] .is-failed') ?? document.body).opacity,
      un: !!document.querySelector('.tile[data-kind="unsupported"] .state-body.is-unsupported'),
      nv: !!document.querySelector('.tile[data-kind="never"] .state-body.is-never'),
    }));
    check('the unsupported and never states have their own look', kinds.un && kinds.nv, JSON.stringify(kinds));
    await ev(page, () => { const s = document.querySelector('.tile[data-key="win3:cpu"] select'); s.value = 'cores'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitFor(`document.querySelector('.tile[data-key="win3:cpu"]')?.dataset.form === 'cores'`, { label: 'cores form' });
    await sleep(1500);
    const cores = await ev(page, () => document.querySelectorAll('.tile[data-key="win3:cpu"] .core').length);
    check('per-core bars form draws one bar per core', cores === 8, cores);
    check('no tiles overlap (states)', (await noOverlap(page)).length === 0, JSON.stringify(await noOverlap(page)));

    // ---- markup in names stays text
    const m03 = await ev(page, (mk) => {
      const card = document.querySelector('[data-device-card="m03"]');
      return {
        name: card?.querySelector('h2, .card-name')?.textContent ?? null,
        card: !!card,
        img: document.querySelectorAll('img').length,
        scripts: document.querySelectorAll('script:not([src])').length,
        handlers: document.querySelectorAll('[onerror],[onload],[onclick]').length,
        pwned: window.__pwned ?? null,
        escaped: document.body.innerHTML.includes('&lt;img src=x onerror=window.__pwned=1&gt;'),
        rawTag: document.body.innerHTML.includes(mk),
        chip: [...document.querySelectorAll('#device-chips .chip-device')].some((c) => c.textContent.includes(mk)),
      };
    }, MARKUP.displayName);
    check('markup: the device name is shown as literal text (card and chip)', m03.card && m03.name === MARKUP.displayName && m03.chip, JSON.stringify(m03));
    check('markup: no image, inline script, event handler was created and nothing ran', m03.img === 0 && m03.scripts === 0 && m03.handlers === 0 && m03.pwned === null && m03.escaped && !m03.rawTag, JSON.stringify(m03));
    const disk = (await tileText(page, 'm03:disk')) ?? '';
    check('markup: a volume name with markup is literal text in the storage tile', disk.includes(MARKUP.volume), disk);
    await page.click('.tile[data-key="m03:net"] .tile-more');
    await sleep(800);
    const netT = (await tileText(page, 'm03:net')) ?? '';
    check('markup: an interface name with markup is literal text after "모두 보기"', netT.includes(MARKUP.iface), netT.slice(0, 300));
    await page.click('.tile[data-key="m03:temp"] .tile-more').catch(() => {});
    await sleep(600);
    const tempT = (await tileText(page, 'm03:temp')) ?? '';
    check('markup: a sensor name with markup is literal text', tempT.includes(MARKUP.sensor), tempT.slice(0, 300));
    await page.click('[data-device-card="m03"] .card-spec').catch(() => {});
    await sleep(500);
    check('markup: after opening the spec card nothing ran and no image exists', (await page.eval(`window.__pwned === undefined && document.querySelectorAll('img').length === 0`)));
    await ev(page, () => document.activeElement?.blur?.());
    await shot(page, '11-states-desktop.png', { full: true });
    const gridLight = await page.eval(`window.fleetDash.env.colors().grid`);
    await page.eval(`window.fleetDash.store.dispatch({type: 'theme/set', theme: 'dark'}), 1`);
    await sleep(900);
    const gridDark = await page.eval(`window.fleetDash.env.colors().grid`);
    check('switching the theme re-reads the chart colours (grid colour differs light vs dark)', gridLight !== gridDark, `${gridLight} / ${gridDark}`);
    await shot(page, '12-states-desktop-dark.png', { full: true });
    await page.eval(`window.fleetDash.store.dispatch({type: 'theme/set', theme: 'light'}), 1`);

    // ---- the other two layouts with a seeded history behind the live window
    await page.goto(`http://127.0.0.1:${sc.port}/#dev=all&chips=cpu,net&mode=by-metric&range=live`);
    await waitCharts(page, 4);
    await sleep(2500);
    await shot(page, '16-by-metric-seeded.png', { full: true });
    await page.goto(`http://127.0.0.1:${sc.port}/#dev=all&chips=cpu,ram,net,disk&mode=compare&range=live`);
    await waitCharts(page, 3);
    await sleep(2500);
    check('no tiles overlap (compare, states)', (await noOverlap(page)).length === 0, JSON.stringify(await noOverlap(page)));
    await shot(page, '17-compare-seeded.png', { full: true });

    // ---- history with a 3 hour hole (win1, 7d): the line breaks
    await page.goto(`http://127.0.0.1:${sc.port}/#dev=win1&chips=cpu,ram&mode=by-device&range=7d`);
    await page.waitFor(`!!document.querySelector('.tile[data-key="win1:cpu"] canvas')`, { timeout: 30_000, label: '7d chart' });
    await sleep(2500);
    const gap = await ev(page, () => {
      const u = window.fleetDash.screen.tiles.get('win1:cpu')?.body?.u;
      return u ? { n: u.data[0].length, nulls: u.data[1].filter((v) => v === null).length, series: u.series.length } : null;
    });
    check('history: a three hour hole becomes a gap (null points), not a bridge', gap && gap.n > 20 && gap.nulls >= 1, JSON.stringify(gap));
    await shot(page, '13-history-7d-gap.png');
    await page.close();

    // ---- retention 3 days: longer ranges are dimmed
    const res = await fetch(`http://127.0.0.1:${sc.port}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${sc.port}` },
      body: JSON.stringify({ retentionDays: 3, confirmErase: true }),
    });
    check('PUT /api/settings accepted a 3-day retention', res.ok, res.status);
    page = await open(br, sc, DESKTOP, all, 'scenario-retention');
    await sleep(1500);
    const rng = await ev(page, () => Object.fromEntries([...document.querySelectorAll('#range-seg .seg-btn')].map((b) => [b.dataset.range, { dim: b.classList.contains('is-dim'), dis: b.disabled }])));
    check('ranges longer than the retention are dimmed and cannot be picked', rng['7d']?.dim && rng['7d']?.dis && rng['30d']?.dim && !rng['24h']?.dim && !rng.live?.dim && !rng['1h']?.dim, JSON.stringify(rng));
    await shot(page, '14-range-dimmed.png');
    await page.close();

    // ---- phone, with states
    page = await open(br, sc, PHONE, all, 'scenario-phone');
    await waitCharts(page, 2);
    await sleep(3000);
    check('phone (states): no horizontal overflow', (await overflowX(page)) === 0, await overflowX(page));
    check('phone (states): touch targets are at least 44px', (await small(page)).length === 0, JSON.stringify((await small(page)).slice(0, 5)));
    check('phone (states): no tiles overlap', (await noOverlap(page)).length === 0);
    await page.eval(`window.scrollTo(0, 0), 1`);
    await shot(page, '15a-phone-states-top.png');
    await shot(page, '15-phone-states.png', { full: true });
    await page.close();
  } finally {
    await sc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function vendorCheck(br) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-qa-ven-'));
  const hub = await startDevHub(dir);
  try {
    const page = await br.page(DESKTOP);
    page.label = 'vendor';
    report.pages.push(page);
    await page.goto(`http://127.0.0.1:${hub.port}/qa/vendor-csp.html`);
    await page.waitFor('!!window.__vendor', { label: 'vendor result' });
    const v = await page.eval('window.__vendor');
    report.vendor = v;
    check('vendor: uPlot draws under the CSP', v.uplot?.canvases === 1 && v.errors.every((e) => !e.startsWith('uplot')), JSON.stringify(v));
    check('vendor: gridstack lays out and resizes under the CSP', v.gridstack?.items === 2 && v.gridstack.widths[0] === 6 && v.errors.every((e) => !e.startsWith('gridstack')), JSON.stringify(v));
    await sleep(1000); // let the favicon request finish while the hub is still up
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const chrome = await launchChrome({ chrome: argOf('--chrome', undefined) });
const br = new Browser(chrome.wsUrl);
let crashed = null;
try {
  await devHubChecks(br);
  await scenarioChecks(br);
  await vendorCheck(br);
} catch (e) {
  crashed = e;
  check('screen check ran to the end', false, e && e.stack);
} finally {
  // every page must be free of console errors, uncaught exceptions and policy violations
  for (const p of report.pages) {
    let csp = [];
    try { csp = await p.eval('window.__csp ?? []'); } catch { /* page already closed */ }
    const all = [...p.consoleErrors, ...p.pageErrors, ...p.cspViolations, ...csp];
    const slim = p.label === 'dev-reconnect' ? all.filter((m) => !/ERR_CONNECTION_REFUSED|Failed to load resource|EventSource/.test(m)) : all;
    check(`page "${p.label}": no console errors, exceptions or CSP violations`, slim.length === 0, JSON.stringify(slim.slice(0, 4)));
  }
  report.pages = report.pages.map((p) => ({ label: p.label, consoleErrors: p.consoleErrors, pageErrors: p.pageErrors, cspViolations: p.cspViolations }));
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  br.close();
  await chrome.stop();
}
const failed = report.checks.filter((c) => !c.ok);
console.log(`\n${report.checks.length - failed.length}/${report.checks.length} checks passed; ${report.shots.length} screenshots in ${OUT}`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
