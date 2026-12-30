import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTheme, loadTheme, saveTheme } from './theme.js';

test('resolveTheme: a stored choice wins, otherwise light whatever the system prefers', () => {
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('dark', true), 'dark');
  assert.equal(resolveTheme('light', true), 'light');
  // The owner decided light is the default: the system preference (second argument) is ignored.
  assert.equal(resolveTheme(null, true), 'light');
  assert.equal(resolveTheme(undefined, true), 'light');
  assert.equal(resolveTheme(null, false), 'light');
  assert.equal(resolveTheme('purple', true), 'light');
});

test('loadTheme / saveTheme round trip and tolerate a missing or throwing storage', () => {
  const mem = new Map();
  const st = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(loadTheme(st, () => ({ matches: false })), 'light');
  assert.equal(loadTheme(st, () => ({ matches: true })), 'light', 'a dark system preference alone does not make the first visit dark');
  assert.equal(loadTheme(st), 'light');
  saveTheme(st, 'dark');
  assert.equal(loadTheme(st, () => ({ matches: false })), 'dark', 'a remembered dark choice is honoured');
  saveTheme(st, 'light');
  assert.equal(loadTheme(st, () => ({ matches: true })), 'light', 'a remembered choice beats the system preference');
  assert.equal(loadTheme(null, undefined), 'light');
  assert.doesNotThrow(() => saveTheme({ setItem() { throw new Error('x'); } }, 'dark'));
  assert.equal(loadTheme({ getItem() { throw new Error('x'); } }, undefined), 'light');
});
