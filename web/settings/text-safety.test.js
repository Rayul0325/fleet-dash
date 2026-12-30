// Spec 9: names that came from a device or a person must never be parsed as markup. A DOM-free guard for this
// folder: no source file here may use an API that parses markup or runs text as code, and the check page has
// no inline script, style, event handler or external address (the hub's CSP would refuse them anyway).
// The list is restated here on purpose (it is not imported from web/app/text-safety.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));

const FORBIDDEN = [
  [/\.innerHTML\b/, 'innerHTML'],
  [/\.outerHTML\b/, 'outerHTML'],
  [/insertAdjacentHTML/, 'insertAdjacentHTML'],
  [/insertAdjacentText\b.*<[a-z]/i, 'markup passed to insertAdjacentText'],
  [/document\.write(ln)?\b/, 'document.write'],
  [/\bDOMParser\b/, 'DOMParser'],
  [/createContextualFragment/, 'createContextualFragment'],
  [/\.setHTML\b|\bsetHTMLUnsafe\b/, 'setHTML / setHTMLUnsafe'],
  [/\beval\s*\(/, 'eval'],
  [/new\s+Function\b/, 'new Function'],
  [/\bsetTimeout\(\s*['"`]/, 'setTimeout with a string'],
  [/\bsetInterval\(\s*['"`]/, 'setInterval with a string'],
  [/setAttribute\(\s*['"]on/i, 'inline event attribute'],
  [/setAttribute\(\s*['"]style['"]/i, 'style attribute set as text'],
  [/\bsrcdoc\b/, 'srcdoc'],
  [/\bfetch\(\s*['"`]https?:/, 'fetch of an external address'],
];

const sources = readdirSync(dir).filter((n) => /\.(js|html)$/.test(n) && !/\.test\.js$/.test(n));

test('there are source files to check (the guard is not vacuous)', () => {
  assert.ok(sources.length >= 15, `only ${sources.length} files found`);
  for (const must of ['index.js', 'model.js', 'devices-view.js', 'check.html']) assert.ok(sources.includes(must), must);
});

test('no markup-parsing or code-running API appears in the settings sources', () => {
  const hits = [];
  for (const name of sources) {
    readFileSync(join(dir, name), 'utf8').split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, ''); // comments may name the APIs
      for (const [re, what] of FORBIDDEN) if (re.test(code)) hits.push(`${name}:${i + 1} ${what}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('the guard itself catches what it names (each pattern matches a sample)', () => {
  const samples = ['a.innerHTML = x', 'a.outerHTML', 'a.insertAdjacentHTML("x", y)', 'new DOMParser()', 'eval(x)', 'new Function("a")',
    'setTimeout("x()", 5)', "el.setAttribute('onclick', 'x')", "el.setAttribute('style', 'x')", 'document.write(x)', 'el.setHTML(x)', "fetch('https://x')"];
  for (const s of samples) assert.ok(FORBIDDEN.some(([re]) => re.test(s)), s);
});

test('check.html has no inline script, <style>, style attribute, inline handler or external address', () => {
  const html = readFileSync(join(dir, 'check.html'), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'inline <script>');
  assert.ok(!/<style[\s>]/i.test(html), '<style>');
  assert.ok(!/\sstyle\s*=/i.test(html), 'style attribute');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'inline event handler');
  assert.ok(!/(src|href)\s*=\s*["']https?:/i.test(html), 'external address');
  assert.match(html, /\/settings\/settings\.css/);
  assert.match(html, /\/settings\/check\.js/);
});
