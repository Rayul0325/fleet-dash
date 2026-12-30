import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, expectCode } from './testkit.js';
import { DEFAULT_RULES, settingNames } from '../contract.js';

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const rule = (cfg, id) => cfg.getSettings().warningRules.find((r) => r.id === id);

test('settings: defaults are the five fixed rules and 30 days', (t) => {
  const { cfg } = open(t);
  const s = cfg.getSettings();
  assert.equal(s.retentionDays, 30);
  assert.deepEqual(s.warningRules, DEFAULT_RULES.map((r) => ({ ...r })));
  assert.deepEqual(s.warningRules.map((r) => r.id), ['gpu-temp', 'sensor-temp', 'disk-full', 'ram-full', 'ssd-health']);
  assert.deepEqual(Object.keys(s).sort(), ['retentionDays', 'warningRules']);
});

test('settings: retentionDays must be an integer from 1 to 365', (t) => {
  const { cfg, path } = open(t);
  for (const ok of [1, 7, 365]) {
    cfg.setSettings({ retentionDays: ok });
    assert.equal(cfg.getSettings().retentionDays, ok);
  }
  assert.equal(readJson(path).retentionDays, 365);
  for (const bad of [0, -1, 366, 1000, 1.5, NaN, Infinity, '30', null, true]) {
    expectCode(() => cfg.setSettings({ retentionDays: bad }), 'bad_request');
  }
  assert.equal(cfg.getSettings().retentionDays, 365);
});

test('settings: only threshold and sustainSec of a rule may change', (t) => {
  const { cfg, path } = open(t);
  const s = cfg.setSettings({ warningRules: [{ id: 'gpu-temp', threshold: 80, sustainSec: 10 }, { id: 'disk-full', threshold: 95 }] });
  assert.equal(rule(cfg, 'gpu-temp').threshold, 80);
  assert.equal(rule(cfg, 'gpu-temp').sustainSec, 10);
  assert.equal(rule(cfg, 'disk-full').threshold, 95);
  assert.equal(rule(cfg, 'disk-full').sustainSec, 0, 'sustainSec not given: unchanged');
  assert.equal(rule(cfg, 'ram-full').threshold, 92, 'rules not mentioned are untouched');
  assert.deepEqual(s, cfg.getSettings());
  assert.equal(readJson(path).warningRules.find((r) => r.id === 'gpu-temp').threshold, 80);
  // repeating the fixed target/op unchanged is tolerated (a client may send the whole rule back)
  cfg.setSettings({ warningRules: [{ ...rule(cfg, 'ram-full'), threshold: 90 }] });
  assert.equal(rule(cfg, 'ram-full').threshold, 90);
});

test('settings: changing a rule\'s target, op or id, adding or unknown rules, is bad_request', (t) => {
  const { cfg, path } = open(t);
  const before = readFileSync(path, 'utf8');
  expectCode(() => cfg.setSettings({ warningRules: [{ id: 'gpu-temp', target: 'gpu/*/power' }] }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: [{ id: 'gpu-temp', op: '!=' }] }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: [{ id: 'my-rule', target: 'cpu/total/usage', op: '>=', threshold: 1, sustainSec: 1 }] }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: [{ threshold: 5 }] }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: [{ id: 'gpu-temp', color: 'red' }] }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: [{ id: 'gpu-temp' }, { id: 'gpu-temp' }] }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: {} }), 'bad_request');
  expectCode(() => cfg.setSettings({ warningRules: [null] }), 'bad_request');
  expectCode(() => cfg.setSettings({ nothing: 1 }), 'bad_request');
  expectCode(() => cfg.setSettings(null), 'bad_request');
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('settings: threshold must be a finite number, sustainSec a non-negative integer', (t) => {
  const { cfg } = open(t);
  for (const bad of [NaN, Infinity, '80', null, true]) {
    expectCode(() => cfg.setSettings({ warningRules: [{ id: 'gpu-temp', threshold: bad }] }), 'bad_request');
  }
  for (const bad of [-1, 1.5, NaN, '5', null, Infinity]) {
    expectCode(() => cfg.setSettings({ warningRules: [{ id: 'gpu-temp', sustainSec: bad }] }), 'bad_request');
  }
  cfg.setSettings({ warningRules: [{ id: 'gpu-temp', threshold: -5.5, sustainSec: 0 }] });
  assert.equal(rule(cfg, 'gpu-temp').threshold, -5.5);
});

test('settings: one bad rule in the list changes none of them', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.setSettings({ retentionDays: 10, warningRules: [{ id: 'gpu-temp', threshold: 70 }, { id: 'ram-full', threshold: 'x' }] }), 'bad_request');
  assert.equal(rule(cfg, 'gpu-temp').threshold, 85);
  assert.equal(cfg.getSettings().retentionDays, 30);
});

test('settings: "settings changed" is announced once per real change, not for a no-op', (t) => {
  const { cfg, path } = open(t);
  let n = 0;
  cfg.on('settings', () => n++);
  cfg.setSettings({ retentionDays: 60 });
  assert.equal(n, 1);
  const before = readFileSync(path, 'utf8');
  cfg.setSettings({ retentionDays: 60 });
  cfg.setSettings({ warningRules: [{ id: 'gpu-temp', threshold: 85 }] });
  cfg.setSettings({});
  assert.equal(n, 1);
  assert.equal(readFileSync(path, 'utf8'), before);
  cfg.setSetting('rule.gpu-temp.threshold', '84');
  assert.equal(n, 2);
});

test('settings by name: every name from the contract can be read as a number', (t) => {
  const { cfg } = open(t);
  const names = settingNames();
  assert.equal(names.length, 11);
  for (const name of names) assert.equal(typeof cfg.getSetting(name), 'number', name);
  assert.equal(cfg.getSetting('retentionDays'), 30);
  assert.equal(cfg.getSetting('rule.ram-full.threshold'), 92);
  assert.equal(cfg.getSetting('rule.ram-full.sustainSec'), 60);
});

test('settings by name: string values from a command line are parsed strictly', (t) => {
  const { cfg } = open(t);
  cfg.setSetting('retentionDays', '45');
  assert.equal(cfg.getSetting('retentionDays'), 45);
  cfg.setSetting('rule.gpu-temp.threshold', '82.5');
  assert.equal(rule(cfg, 'gpu-temp').threshold, 82.5);
  cfg.setSetting('rule.gpu-temp.sustainSec', '15');
  assert.equal(rule(cfg, 'gpu-temp').sustainSec, 15);
  cfg.setSetting('rule.ssd-health.threshold', 1); // a number is fine too
  assert.equal(rule(cfg, 'ssd-health').threshold, 1);
  for (const [name, value] of [
    ['retentionDays', ''], ['retentionDays', 'abc'], ['retentionDays', '0'], ['retentionDays', '366'], ['retentionDays', '12.5'], ['retentionDays', '1e2'], ['retentionDays', ' 30'],
    ['rule.gpu-temp.threshold', 'hot'], ['rule.gpu-temp.threshold', ''], ['rule.gpu-temp.threshold', '1e3'], ['rule.gpu-temp.threshold', 'NaN'], ['rule.gpu-temp.threshold', 'Infinity'], ['rule.gpu-temp.threshold', '0x10'],
    ['rule.gpu-temp.sustainSec', '-1'], ['rule.gpu-temp.sustainSec', '2.5'], ['rule.gpu-temp.sustainSec', 'x'],
  ]) {
    expectCode(() => cfg.setSetting(name, value), 'bad_request');
  }
  assert.equal(cfg.getSetting('retentionDays'), 45);
});

test('settings by name: unknown names are bad_request, for get as well as set', (t) => {
  const { cfg } = open(t);
  for (const name of ['', 'retention', 'rule.nope.threshold', 'rule.gpu-temp.op', 'rule.gpu-temp.target', 'rule.gpu-temp', 'selfDeviceId', 'toString', '__proto__', 5]) {
    expectCode(() => cfg.setSetting(name, '5'), 'bad_request');
    expectCode(() => cfg.getSetting(name), 'bad_request');
  }
});

test('settings survive a restart', (t) => {
  const e = open(t);
  e.cfg.setSetting('retentionDays', '90');
  e.cfg.setSetting('rule.disk-full.threshold', '88');
  e.cfg.close();
  const again = e.reopen();
  assert.equal(again.getSettings().retentionDays, 90);
  assert.equal(again.getSetting('rule.disk-full.threshold'), 88);
  again.close();
});

test('settings: results are copies', (t) => {
  const { cfg } = open(t);
  cfg.getSettings().warningRules[0].threshold = 1;
  assert.equal(cfg.getSetting('rule.gpu-temp.threshold'), 85);
});

test('settings: a confirmErase key in the body (spec 10.1) is ignored here', (t) => {
  const { cfg } = open(t);
  cfg.setSettings({ retentionDays: 10, confirmErase: true });
  assert.equal(cfg.getSettings().retentionDays, 10);
});
