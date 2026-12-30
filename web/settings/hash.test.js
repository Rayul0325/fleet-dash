import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectionFromHash, selectionToHash, defaultSelection } from '../app/selection.js';
import { addSettingsKey, hasSettingsKey, removeSettingsKey } from './hash.js';

test('the key is recognised alone and next to the selection keys', () => {
  assert.equal(hasSettingsKey('#settings'), true);
  assert.equal(hasSettingsKey('#settings=1'), true);
  assert.equal(hasSettingsKey('#dev=all&chips=cpu&settings=1'), true);
  assert.equal(hasSettingsKey('#dev=all&chips=cpu'), false);
  assert.equal(hasSettingsKey(''), false);
  assert.equal(hasSettingsKey(undefined), false);
});

test('adding keeps the selection keys, removing gives the selection hash back', () => {
  const base = selectionToHash(defaultSelection());
  const withKey = addSettingsKey(base);
  assert.match(withKey, /settings=1$/);
  assert.equal(removeSettingsKey(withKey), base);
  assert.equal(addSettingsKey(withKey), withKey, 'adding twice changes nothing');
  assert.equal(addSettingsKey(''), '#settings=1');
  assert.equal(removeSettingsKey('#settings'), '');
  assert.equal(removeSettingsKey(''), '');
});

test('the screen selection still reads the same selection from a hash that carries the settings key', () => {
  const sel = { ...defaultSelection(), chips: ['cpu', 'net'], mode: 'compare' };
  const hash = addSettingsKey(selectionToHash(sel));
  assert.deepEqual(selectionFromHash(hash), sel);
  assert.equal(selectionFromHash('#settings'), null, 'the bare settings hash carries no selection');
});
