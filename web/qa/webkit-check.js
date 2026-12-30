#!/usr/bin/env node
// Safari-engine check: opens the real page of the scenario hub (fake devices) in Playwright's WebKit, as a desktop
// window and as an iPhone. It is NOT Safari itself (no iOS toolbar, no on-screen keyboard, no focus zoom), and it is
// not part of the other checks: this repository has no packages, so Playwright has to be installed somewhere else.
//
//   mkdir /tmp/pw && cd /tmp/pw && npm i playwright && npx playwright install webkit
//   node web/qa/webkit-check.js --playwright /tmp/pw [--out DIR]
//
// Exit code 0 only when every check passed and no page printed an error.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startScenarioHub } from './scenario-hub.js';

const argv = process.argv.slice(2);
const argOf = (name, dflt) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : dflt);
const from = argOf('--playwright', null);
if (!from) {
  console.error('usage: node web/qa/webkit-check.js --playwright DIR (a folder where `npm i playwright` was run) [--out DIR]');
  process.exit(2);
}
const { webkit, devices } = createRequire(join(resolve(from), 'x.js'))('playwright');
const OUT = argOf('--out', join(tmpdir(), 'fleet-dash-webkit-shots'));
mkdirSync(OUT, { recursive: true });

let failed = 0;
let total = 0;
const check = (name, ok, detail = '') => {
  total++;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  -- ${String(detail).slice(0, 500)}`}`);
};

const HASH = '#dev=all&chips=cpu,gpu,ram,disk,net,temp&mode=by-device&range=live';
const VIEWS = [['desktop', { viewport: { width: 1440, height: 900 } }], ['iphone', devices['iPhone 15']]];

/** @param {any} browser @param {number} port @param {string} name @param {any} view */
async function checkView(browser, port, name, view) {
  const phone = name === 'iphone';
  const ctx = await browser.newContext({ ...view });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  let shooting = false; // Playwright puts a <style> into the page for a screenshot, and the page's policy refuses it
  page.on('console', (m) => { if (m.type() === 'error' && !(shooting && /style/i.test(m.text()))) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP ${e.violatedDirective} ${e.blockedURI}`)));
  const shot = async (n) => {
    shooting = true;
    await page.screenshot({ path: join(OUT, `${name}-${n}.png`) });
    await page.waitForTimeout(100);
    shooting = false;
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`[${name}] ${n}: no horizontal overflow`, over <= 0, `${over}px`);
  };
  const tap = (sel) => (phone ? page.tap(sel) : page.click(sel));

  await page.goto(`http://127.0.0.1:${port}/${HASH}`);
  await page.waitForFunction(() => window.fleetDash?.modules && document.querySelectorAll('.tile canvas').length > 0);
  await page.waitForFunction(() => window.fleetDash.store.getState().connection === 'connected');
  check(`[${name}] all four modules are installed`, await page.evaluate(() => window.fleetDash.modules.failed.length === 0 && window.fleetDash.modules.installed.length === 4));
  const inked = () => page.evaluate(() => {
    const c = [...document.querySelectorAll('.tile canvas')].find((e) => e.getBoundingClientRect().top < window.innerHeight);
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return n;
  });
  await page.waitForTimeout(2500);
  check(`[${name}] a chart is really drawn`, (await inked()) > 200, await inked());
  await shot('1-top');

  // the header stays on screen while the page scrolls
  await page.evaluate(() => window.scrollTo(0, 700));
  await page.waitForTimeout(300);
  const top = await page.evaluate(() => ({ y: window.scrollY, top: document.getElementById('topbar').getBoundingClientRect().top }));
  check(`[${name}] the header stays at the top while scrolling`, top.y > 300 && Math.abs(top.top) <= 1, JSON.stringify(top));
  await shot('2-scrolled');

  // settings: fills the window, the page behind does not scroll, the last part can be reached
  await tap('[data-slot="settings"] button');
  await page.waitForSelector('dialog.fd-set-dialog[open] li.fd-set-row');
  const y0 = await page.evaluate(() => window.scrollY);
  const box = await page.evaluate(() => {
    const r = document.querySelector('dialog.fd-set-dialog[open]').getBoundingClientRect();
    const b = document.querySelector('.fd-set-body');
    b.scrollTop = b.scrollHeight;
    return { inside: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5, scrolls: b.scrollTop > 0, locked: getComputedStyle(document.documentElement).overflowY === 'hidden' };
  });
  check(`[${name}] settings: inside the window, its body scrolls`, box.inside && box.scrolls, JSON.stringify(box));
  if (!phone) { // a finger drag cannot be made here: on the phone only the lock itself is looked at
    await page.mouse.move(20, 450);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(300);
  }
  check(`[${name}] settings: the page behind is locked and stays where it was`, box.locked && Math.abs((await page.evaluate(() => window.scrollY)) - y0) <= 1, `${y0} -> ${await page.evaluate(() => window.scrollY)}`);
  await shot('3-settings');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.fd-set-dialog[open]'));

  // warnings and the views list open inside the window
  await tap('[data-slot="bell"] button');
  await page.waitForSelector('.pn-warnings');
  await shot('4-warnings');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.pn-warnings'));
  await tap('[data-slot="views"] button');
  await page.waitForSelector('.fv-pop');
  const pop = await page.evaluate(() => { const r = document.querySelector('.fv-pop').getBoundingClientRect(); return { l: r.left, r: r.right, w: window.innerWidth }; });
  check(`[${name}] the views list is inside the window`, pop.l >= 0 && pop.r <= pop.w + 0.5, JSON.stringify(pop));
  await shot('5-views');
  await page.keyboard.press('Escape');

  // spec card
  await page.evaluate(() => window.scrollTo(0, 0));
  await tap('[data-device-card="m01"] .card-spec');
  await page.waitForSelector('.pn-spec');
  await shot('6-spec-card');
  await page.keyboard.press('Escape');

  // edit: drag a tile (desktop only; a phone has no edit button)
  if (phone) check(`[${name}] no edit button`, (await page.locator('.fe-toggle').count()) === 0);
  else {
    await page.click('.fe-toggle');
    await page.waitForSelector('.fe-frame');
    const key = await page.evaluate(() => {
      window.scrollTo(0, 0);
      return [...document.querySelectorAll('.fe-frame')].map((e) => ({ k: e.dataset.key, r: e.getBoundingClientRect() })).filter((x) => x.r.bottom < window.innerHeight - 60)[0].k;
    });
    const at = (sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, sel);
    const frame = `.fe-frame[data-key="${key}"]`;
    // the edit hint pushes the tiles down once: wait until the frame has followed
    await page.waitForFunction(([f, k]) => Math.abs(document.querySelector(f).getBoundingClientRect().y - document.querySelector(`.tile[data-key="${k}"]`).getBoundingClientRect().y) <= 1 && !!document.querySelector('.fe-banner')?.getClientRects().length, [frame, key]);
    const a = await at(frame);
    await page.mouse.move(a.x + a.w / 2, a.y + 30);
    await page.mouse.down();
    await page.mouse.move(a.x + a.w / 2 + 500, a.y + 60, { steps: 14 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const b = await at(frame);
    const t = await at(`.tile[data-key="${key}"]`);
    check(`[${name}] edit: a dragged tile moves and its frame lies over it`, b.x - a.x > 100 && ['x', 'y', 'w', 'h'].every((k) => Math.abs(b[k] - t[k]) <= 2), JSON.stringify({ a, b, t }));
    await shot('7-edit-after-drag');
    await page.getByRole('button', { name: '버리기' }).click();
    await page.waitForFunction(() => !document.querySelector('.fe-frame'));
  }

  // dark, and the other two modes
  await page.evaluate(() => window.scrollTo(0, 0));
  await tap('#theme-toggle');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  for (const mode of ['by-metric', 'compare']) {
    await page.evaluate((m) => window.fleetDash.store.dispatch({ type: 'selection/setMode', mode: m }), mode);
    await page.waitForFunction(() => document.querySelectorAll('.tile canvas').length > 0);
    await page.waitForTimeout(1000);
    await shot(`8-dark-${mode}`);
  }
  check(`[${name}] no console error, page error or policy violation`, errors.length === 0, errors.slice(0, 4).join(' | '));
  await ctx.close();
}

const dir = mkdtempSync(join(tmpdir(), 'fd-webkit-'));
const hub = await startScenarioHub(join(dir, 'hub'));
const browser = await webkit.launch();
console.log(`WebKit ${browser.version()}`);
try {
  await Promise.all(VIEWS.map(([name, view]) => checkView(browser, hub.port, /** @type {string} */ (name), view)
    .catch((e) => check(`[${name}] ran to the end`, false, e && e.stack))));
} finally {
  await browser.close();
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${total - failed}/${total} checks passed; screenshots in ${OUT}`);
process.exit(failed === 0 ? 0 : 1);
