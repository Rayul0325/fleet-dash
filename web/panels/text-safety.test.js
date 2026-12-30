// Text that comes from a device or from saved data (device names, process names, volume names, series
// names) must never be parsed as markup. A DOM-free guard over web/panels/: no source may use an API that
// parses markup or runs text as code, the check page carries nothing the CSP refuses, and the style sheet
// loads nothing from outside. (The screen check proves it in a real browser with names that contain markup.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

// The same list as web/app/text-safety.test.js (kept here so the two files stay independent).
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
];

/** @param {RegExp} pattern @param {string} dir @param {string[]} out */
function files(pattern, dir = root, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(pattern, p, out);
    else if (pattern.test(name) && !/\.test\.js$/.test(name)) out.push(p);
  }
  return out;
}

test('there are panel sources to check (the guard is not vacuous)', () => {
  const found = files(/\.js$/);
  assert.ok(found.length >= 8, `only ${found.length} files found`);
  assert.ok(found.some((f) => f.endsWith('warnings-ui.js')));
  assert.ok(found.some((f) => f.endsWith(join('check', 'screen-check.js'))), 'the screen check is scanned too');
});

test('no markup-parsing or code-running API appears in the panel sources', () => {
  const hits = [];
  for (const file of files(/\.(js|mjs)$/)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      for (const [re, name] of FORBIDDEN) if (re.test(code)) hits.push(`${relative(root, file)}:${i + 1} ${name}`);
    });
  }
  assert.deepEqual(hits, []);
});

test('the check page has no inline script, no <style> element, no style attribute and no outside address', () => {
  for (const file of files(/\.html$/)) {
    const html = readFileSync(file, 'utf8');
    const name = relative(root, file);
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${name}: inline <script>`);
    assert.ok(!/<style[\s>]/i.test(html), `${name}: <style>`);
    assert.ok(!/\sstyle\s*=/i.test(html), `${name}: style attribute`);
    assert.ok(!/\son[a-z]+\s*=/i.test(html), `${name}: inline event handler`);
    assert.ok(!/https?:\/\//i.test(html), `${name}: external address`);
  }
});

test('the style sheet loads nothing from outside (no @import, no url(), no web font)', () => {
  const sheets = files(/\.css$/);
  assert.ok(sheets.length >= 1);
  for (const file of sheets) {
    const css = readFileSync(file, 'utf8');
    assert.ok(!/@import/i.test(css), 'an @import');
    assert.ok(!/url\(/i.test(css), 'a url()');
    assert.ok(!/@font-face/i.test(css), 'a web font');
    assert.ok(!/https?:\/\//i.test(css), 'an address');
  }
});

test('the guard itself detects what it should (self-test)', () => {
  const sample = 'el.innerHTML = x; new Function("a"); eval(y); el.setAttribute("onclick", z)';
  const found = FORBIDDEN.filter(([re]) => re.test(sample)).map(([, n]) => n);
  assert.deepEqual(found, ['innerHTML', 'eval', 'new Function', 'inline event attribute']);
});
