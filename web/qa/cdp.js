// Minimal Chrome DevTools Protocol driver for the screen check: starts the installed Google Chrome in
// headless mode with its OWN temporary profile, talks to it over the built-in WebSocket of Node 22+,
// and stops only the process it started (by PID). No downloads, no packages.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Start headless Chrome. Resolves when its DevTools port is known.
 * @param {{chrome?: string, extraArgs?: string[]}} [o] `chrome` default: the CHROME environment variable, else the installed Chrome
 * @returns {Promise<{pid:number, port:number, wsUrl:string, profileDir:string, stop():Promise<void>}>}
 */
export async function launchChrome(o = {}) {
  const chrome = o.chrome ?? (process.env.CHROME || DEFAULT_CHROME);
  if (!existsSync(chrome)) throw new Error(`Chrome not found at ${chrome}`);
  const profileDir = mkdtempSync(join(tmpdir(), 'fd-qa-chrome-'));
  const child = spawn(chrome, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-sync', '--hide-scrollbars', '--force-color-profile=srgb', '--disable-features=Translate',
    ...(o.extraArgs ?? []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const file = join(profileDir, 'DevToolsActivePort');
  let port = 0;
  let path = '';
  for (let i = 0; i < 200 && !port; i++) {
    if (exited) throw new Error(`Chrome exited early: ${stderr.slice(0, 400)}`);
    if (existsSync(file)) {
      const [p, pth] = readFileSync(file, 'utf8').split('\n');
      if (p && pth) { port = Number(p); path = pth.trim(); }
    }
    if (!port) await sleep(50);
  }
  if (!port) throw new Error('Chrome did not publish its DevTools port');
  return {
    pid: /** @type {number} */ (child.pid),
    port,
    wsUrl: `ws://127.0.0.1:${port}${path}`,
    profileDir,
    async stop() {
      if (!exited) {
        child.kill('SIGTERM'); // this child only, by handle (never by name)
        for (let i = 0; i < 60 && !exited; i++) await sleep(50);
        if (!exited) child.kill('SIGKILL');
      }
      rmSync(profileDir, { recursive: true, force: true });
    },
  };
}

/** A DevTools connection to the browser; `page()` opens a tab. */
export class Browser {
  /** @param {string} wsUrl */
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    /** @type {Map<number, {resolve:Function, reject:Function}>} */
    this.pending = new Map();
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(undefined));
      this.ws.addEventListener('error', (e) => reject(new Error(`DevTools socket error: ${e.message ?? e}`)));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data ?? '')})`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        const key = `${msg.sessionId ?? ''}|${msg.method}`;
        for (const fn of this.listeners.get(key) ?? []) fn(msg.params);
      }
    });
  }

  /** @param {string} method @param {any} [params] @param {string} [sessionId] */
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`DevTools call timed out: ${method}`));
      }, 30_000).unref();
    });
  }

  /** @param {string} sessionId @param {string} method @param {Function} fn */
  on(sessionId, method, fn) {
    const key = `${sessionId}|${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    /** @type {Set<Function>} */ (this.listeners.get(key)).add(fn);
  }

  /** Open a new tab with the given viewport. @param {{width:number,height:number,mobile?:boolean}} viewport */
  async page(viewport) {
    await this.opened;
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, sessionId, targetId);
    await page.init(viewport);
    return page;
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

/** One tab. Collects console errors, page errors and Content-Security-Policy violations. */
export class Page {
  constructor(browser, sessionId, targetId) {
    this.b = browser;
    this.sid = sessionId;
    this.targetId = targetId;
    /** @type {string[]} */ this.consoleErrors = [];
    /** @type {string[]} */ this.pageErrors = [];
    /** @type {string[]} */ this.cspViolations = [];
    /** @type {string[]} */ this.failedRequests = [];
    /** @type {string[]} */ this.requests = [];
  }

  send(method, params) {
    return this.b.send(method, params, this.sid);
  }

  async init({ width, height, mobile = false }) {
    for (const d of ['Page', 'Runtime', 'Log', 'Network']) await this.send(`${d}.enable`);
    await this.setViewport(width, height, mobile);
    this.b.on(this.sid, 'Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'assert') this.consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
    });
    this.b.on(this.sid, 'Runtime.exceptionThrown', (p) => {
      this.pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'exception');
    });
    this.b.on(this.sid, 'Log.entryAdded', (p) => {
      const e = p.entry;
      if (e.level !== 'error') return;
      // Chrome reports CSP refusals as log entries ("Refused to ...") and failed loads as network errors.
      if (/content security policy|Refused to/i.test(e.text)) this.cspViolations.push(e.text);
      else this.consoleErrors.push(`${e.source}: ${e.text}${e.url ? ` (${e.url})` : ''}`);
    });
    this.b.on(this.sid, 'Network.requestWillBeSent', (p) => this.requests.push(p.request.url));
    this.b.on(this.sid, 'Network.loadingFailed', (p) => { if (!p.canceled) this.failedRequests.push(`${p.errorText} ${p.requestId}`); });
    // Also collect DOM-level violation events, which carry the directive.
    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`,
    });
  }

  async setViewport(width, height, mobile = false, remember = true) {
    if (remember) this.viewport = { width, height, mobile };
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (mobile) await this.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  }

  async goto(url) {
    const loaded = new Promise((resolve) => this.b.on(this.sid, 'Page.loadEventFired', () => resolve(undefined)));
    await this.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(15_000)]);
  }

  /** Evaluate an expression in the page; promises are awaited; the value is returned (JSON). @param {string} expression */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text} in ${expression.slice(0, 120)}`);
    return r.result.value;
  }

  /** Poll an expression until truthy. @param {string} expression @param {{timeout?:number, label?:string}} [o] */
  async waitFor(expression, o = {}) {
    const t0 = Date.now();
    const timeout = o.timeout ?? 15_000;
    let last;
    for (;;) {
      try { last = await this.eval(expression); } catch (e) { last = e.message; }
      if (last && typeof last !== 'string') return last;
      if (last === true) return last;
      if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${o.label ?? expression.slice(0, 100)} (last: ${String(last).slice(0, 200)})`);
      await sleep(100);
    }
  }

  /**
   * Save a PNG screenshot of the viewport, or of the whole page: for that the viewport is made as tall as the
   * page for a moment (tiles outside the viewport are not drawn, so a capture beyond it would show empty tiles).
   * @param {string} file @param {{full?:boolean}} [o]
   */
  async screenshot(file, o = {}) {
    let restore = null;
    if (o.full) {
      const m = await this.send('Page.getLayoutMetrics');
      const h = Math.min(6000, Math.ceil(m.cssContentSize?.height ?? m.contentSize.height));
      const w = Math.ceil(m.cssVisualViewport?.clientWidth ?? 1440);
      restore = this.viewport;
      await this.setViewport(w, h, restore?.mobile ?? false, false);
      await sleep(1500); // visibility is decided by an observer; the tiles then draw
    }
    try {
      const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(data, 'base64'));
    } finally {
      if (restore) await this.setViewport(restore.width, restore.height, restore.mobile ?? false, false);
    }
  }

  /** Click the centre of an element found by selector (real mouse events). @param {string} selector */
  async click(selector) {
    const box = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2}; })()`);
    if (!box) throw new Error(`no element for ${selector}`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
    }
  }

  /** Move the mouse to a point of an element given as fractions of its box. @param {string} selector */
  async hover(selector, fx = 0.5, fy = 0.5) {
    const box = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return {x: r.x + r.width * ${fx}, y: r.y + r.height * ${fy}}; })()`);
    if (!box) throw new Error(`no element for ${selector}`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  }

  async close() {
    try { await this.b.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* browser may be gone */ }
  }
}

export { sleep };
