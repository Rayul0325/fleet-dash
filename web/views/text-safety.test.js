// Spec 9: text from devices or from saved data (view names, device names) must never be parsed as
// markup. A DOM-free guard over the sources of THIS folder, like web/app/text-safety.test.js does for
// the skeleton (the screen check proves it in a real browser with a view whose name is markup).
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
  [/document\.write\b/, 'document.write'],
  [/\bDOMParser\b/, 'DOMParser'],
  [/createContextualFragment/, 'createContextualFragment'],
  [/\beval\s*\(/, 'eval'],
  [/new\s+Function\b/, 'new Function'],
  [/setAttribute\(\s*['"]on/i, 'inline event attribute'],
  [/\bsrcdoc\b/, 'srcdoc'],
  [/\.content\s*=\s*['"`]/, 'gridstack content string (it is set as markup)'],
  [/\bcontent\s*:\s*['"`]/, 'gridstack content string (it is set as markup)'],
];

const files = () => readdirSync(dir).filter((n) => /\.(js|html|css)$/.test(n) && !/\.test\.js$/.test(n)).map((n) => join(dir, n));

test('this folder has source files to check (the guard is not vacuous)', () => {
  const f = files();
  assert.ok(f.length >= 4, `only ${f.length} files`);
  assert.ok(f.some((p) => p.endsWith('index.js')));
});

test('no markup-parsing or code-running API appears in the sources of this folder', () => {
  const hits = [];
  for (const file of files().filter((p) => p.endsWith('.js'))) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      for (const [re, name] of FORBIDDEN) if (re.test(code)) hits.push(`${file.slice(dir.length)}:${i + 1} ${name}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('the check page has no inline script, no <style> element, no style attribute, no inline handler and no external address', () => {
  const html = readFileSync(join(dir, 'check.html'), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'inline <script>');
  assert.ok(!/<style[\s>]/i.test(html), '<style>');
  assert.ok(!/\sstyle\s*=/i.test(html), 'style attribute');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'inline event handler');
  assert.ok(!/https?:\/\//i.test(html), 'external address');
});

test('the stylesheet loads nothing from outside (no url(), no @import)', () => {
  for (const file of files().filter((p) => p.endsWith('.css'))) {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/url\(|@import/i.test(css), `${file.slice(dir.length)} loads something`);
  }
});

test('the guard detects what it should (self-test)', () => {
  const sample = 'el.innerHTML = x; new Function("a"); eval(y); el.setAttribute("onclick", z); w.content = "<b>"';
  const found = FORBIDDEN.filter(([re]) => re.test(sample)).map(([, n]) => n);
  assert.deepEqual(found, ['innerHTML', 'eval', 'new Function', 'inline event attribute', 'gridstack content string (it is set as markup)']);
});
