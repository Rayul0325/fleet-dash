// Spec 9: text that comes from a device or from saved data must never be parsed as markup.
// A DOM-free guard: no source file of the screen may use an API that parses markup or runs text
// as code. (The screen check proves it in a real browser with a fake device whose names contain markup.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

/** All .js and .html files of web/ except the vendored libraries, the screen-check script and tests. */
function sources(dir = webRoot, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = relative(webRoot, p);
    if (rel === 'vendor' || rel === 'qa') continue;
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(js|mjs|html)$/.test(name) && !/\.test\.js$/.test(name)) out.push(p);
  }
  return out;
}

export const FORBIDDEN = [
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
];

test('there are source files to check (the guard is not vacuous)', () => {
  const files = sources();
  assert.ok(files.length >= 10, `only ${files.length} files found`);
  assert.ok(files.some((f) => f.endsWith('dom.js')));
});

test('no markup-parsing or code-running API appears in the screen sources', () => {
  const hits = [];
  for (const file of sources()) {
    const text = readFileSync(file, 'utf8').split('\n');
    text.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, ''); // comments may mention the APIs
      for (const [re, name] of FORBIDDEN) if (re.test(code)) hits.push(`${relative(webRoot, file)}:${i + 1} ${name}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('index.html has no inline script, no <style> element and no style attribute (the CSP forbids them)', () => {
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'inline <script>');
  assert.ok(!/<style[\s>]/i.test(html), '<style>');
  assert.ok(!/\sstyle\s*=/i.test(html), 'style attribute');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'inline event handler');
  assert.ok(!/https?:\/\//i.test(html), 'external address');
});

test('the guard itself detects what it should (self-test)', () => {
  const sample = 'el.innerHTML = x; new Function("a"); eval(y); el.setAttribute("onclick", z)';
  const found = FORBIDDEN.filter(([re]) => re.test(sample)).map(([, n]) => n);
  assert.deepEqual(found, ['innerHTML', 'eval', 'new Function', 'inline event attribute']);
});
