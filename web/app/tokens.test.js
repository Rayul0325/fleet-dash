// Design tokens (styles/tokens.css): contrast of the quiet text colours, and no colour or type size
// written by hand outside the token file. Reads the stylesheet as text: no DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrastRatio } from './color.js';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const tokensCss = readFileSync(join(WEB, 'styles/tokens.css'), 'utf8');

/** The custom properties declared in the block that starts with `selector {`. @param {string} selector @returns {Record<string,string>} */
function block(selector) {
  const start = tokensCss.indexOf(`${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const body = tokensCss.slice(start, tokensCss.indexOf('}', start));
  const out = {};
  for (const m of body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const LIGHT = block(':root');
const DARK = { ...LIGHT, ...block(':root[data-theme="dark"]') };
/** The surfaces the quiet text sits on: the card, the page, and a tile inside a card. */
const SURFACES = ['--card', '--bg', '--inset'];

for (const [theme, tokens] of [['light', LIGHT], ['dark', DARK]]) {
  for (const name of ['--text-3', '--axis']) {
    test(`${theme}: ${name} has at least 4.5:1 contrast on the card, the page and the tile surface`, () => {
      for (const surface of SURFACES) {
        const ratio = contrastRatio(tokens[name], tokens[surface]);
        assert.ok(ratio >= 4.5, `${name} ${tokens[name]} on ${surface} ${tokens[surface]} is ${ratio.toFixed(2)}:1`);
      }
    });
  }
}

test('the ordinary text colours stay at least as strong as the quiet one', () => {
  for (const tokens of [LIGHT, DARK]) {
    assert.ok(contrastRatio(tokens['--text-2'], tokens['--card']) >= contrastRatio(tokens['--text-3'], tokens['--card']));
    assert.ok(contrastRatio(tokens['--text'], tokens['--card']) >= contrastRatio(tokens['--text-2'], tokens['--card']));
  }
});

/** @param {string} dir @returns {string[]} stylesheets of the screen (not the vendored ones) */
function cssFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'vendor' || name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...cssFiles(p));
    else if (name.endsWith('.css')) out.push(p);
  }
  return out;
}

test('no stylesheet but tokens.css writes a colour or a font size by hand', () => {
  const files = cssFiles(WEB).filter((f) => !f.endsWith('styles/tokens.css'));
  assert.ok(files.length >= 5, 'the screen has its stylesheets');
  const bad = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    text.split('\n').forEach((line, i) => {
      if (/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(line)) bad.push(`${relative(WEB, f)}:${i + 1} colour: ${line.trim().slice(0, 80)}`);
      if (/font-size:\s*[0-9.]+px|font:\s*[^;/]*\b[0-9.]+px/.test(line)) bad.push(`${relative(WEB, f)}:${i + 1} font size: ${line.trim().slice(0, 80)}`);
    });
  }
  assert.deepEqual(bad, []);
});

test('the named tokens the screen needs exist in both themes', () => {
  for (const tokens of [LIGHT, DARK]) {
    for (const name of ['--on-primary', '--on-warn', '--on-color', '--scrim', '--stripe', '--fs-xs', '--fs-s', '--fs-m', '--fs-l', '--fs-xl', '--fs-num', '--radius-xs', '--radius-s', '--radius']) {
      assert.ok(tokens[name], `${name} is declared`);
    }
  }
});
