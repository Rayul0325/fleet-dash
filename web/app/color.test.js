import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hexToRgb, withAlpha, mix, variantColor, VARIANT_DASH } from './color.js';

test('hexToRgb and withAlpha', () => {
  assert.deepEqual(hexToRgb('#2f6fed'), [47, 111, 237]);
  assert.equal(hexToRgb('red'), null);
  assert.equal(withAlpha('#ffffff', 0.5), 'rgba(255,255,255,0.5)');
  assert.equal(withAlpha('nonsense', 2), 'rgba(120,120,120,1)');
});

test('mix goes from a to b', () => {
  assert.equal(mix('#000000', '#ffffff', 0), '#000000');
  assert.equal(mix('#000000', '#ffffff', 1), '#ffffff');
  assert.equal(mix('#000000', '#ffffff', 0.5), '#808080');
});

test('variants: the first keeps the device colour, the others are paler and dashed differently', () => {
  assert.equal(variantColor('#2f6fed', 0, '#ffffff'), '#2f6fed');
  assert.notEqual(variantColor('#2f6fed', 1, '#ffffff'), '#2f6fed');
  assert.notEqual(variantColor('#2f6fed', 1, '#ffffff'), variantColor('#2f6fed', 2, '#ffffff'));
  assert.equal(new Set(VARIANT_DASH.map((d) => d.join())).size, 3);
});

import { readFileSync } from 'node:fs';
import { contrastRatio, readableOn, deviceInk, SURFACES, MIN_INK_CONTRAST } from './color.js';
import { DEVICE_PALETTE } from '../../hub/contract.js';

test('contrast ratio: black on white is 21, a colour with itself is 1', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff')), 21);
  assert.equal(contrastRatio('#d19a10', '#d19a10'), 1);
});

test('readableOn leaves a colour with enough contrast alone and darkens the weak ochre on a light card (T16)', () => {
  assert.equal(readableOn('#2f6fed', '#ffffff'), '#2f6fed');
  assert.ok(contrastRatio('#d19a10', '#ffffff') < MIN_INK_CONTRAST, 'the palette ochre is weak on white');
  const ink = readableOn('#d19a10', '#ffffff');
  assert.notEqual(ink, '#d19a10');
  assert.ok(contrastRatio(ink, '#ffffff') >= MIN_INK_CONTRAST);
  assert.ok(contrastRatio(ink, '#ffffff') < 4.5, 'moved only as far as needed, still a recognisable ochre');
  assert.equal(readableOn('#d19a10', SURFACES.dark), '#d19a10', 'on the dark card the ochre is fine');
  assert.equal(readableOn('not a colour', '#ffffff'), 'not a colour');
});

test('every palette colour is readable on both card colours, and devices stay distinguishable (T16)', () => {
  for (const theme of ['light', 'dark']) {
    const inks = DEVICE_PALETTE.map((c) => deviceInk(c, theme));
    for (const ink of inks) assert.ok(contrastRatio(ink, SURFACES[theme]) >= MIN_INK_CONTRAST, `${theme} ${ink}`);
    assert.equal(new Set(inks).size, DEVICE_PALETTE.length, 'no two palette colours collapse into one');
  }
});

test('SURFACES match the --card token of both themes', () => {
  const css = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
  const light = /:root \{[^}]*--card: (#[0-9a-f]{6});/s.exec(css)?.[1];
  const dark = /:root\[data-theme="dark"\] \{[^}]*--card: (#[0-9a-f]{6});/s.exec(css)?.[1];
  assert.equal(light, SURFACES.light);
  assert.equal(dark, SURFACES.dark);
});

test('variantColor starts from the readable colour', () => {
  assert.equal(variantColor('#d19a10', 0, '#ffffff'), readableOn('#d19a10', '#ffffff'));
  assert.equal(variantColor('#2f6fed', 0, '#ffffff'), '#2f6fed');
});
