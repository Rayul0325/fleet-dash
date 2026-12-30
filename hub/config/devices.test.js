import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open, expectCode, HOSTS } from './testkit.js';
import { DEFAULT_DEVICE_IDS, DEVICE_PALETTE, DEFAULT_RULES } from '../contract.js';

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

// ------------------------------------------------------------------ first run

test('first run: a missing file is created with defaults and the six default devices', (t) => {
  const { cfg, path } = open(t);
  const list = cfg.listDevices();
  assert.deepEqual(list.map((d) => d.id), [...DEFAULT_DEVICE_IDS]);
  assert.deepEqual(list.map((d) => d.order), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(list.map((d) => d.color), DEVICE_PALETTE.slice(0, 6));
  for (const d of list) {
    assert.equal(d.displayName, d.id);
    assert.equal(d.kind, 'unknown');
    assert.equal(d.series, null);
    assert.equal(d.spec, null);
    assert.equal(d.lastSeenAt, null);
    assert.equal(d.statusReason, null);
    assert.equal(d.removedAt, null);
    assert.deepEqual(d.helper, { state: 'pending', reason: null, leftover: false });
    assert.equal('status' in d, false, 'status is runtime-only and never part of this module');
  }
  assert.deepEqual(list.filter((d) => d.local).map((d) => d.id), ['m02']);
  assert.equal(cfg.selfDeviceId, 'm02');
  assert.deepEqual(cfg.getSettings(), { warningRules: DEFAULT_RULES.map((r) => ({ ...r })), retentionDays: 30 });
  const onDisk = readJson(path);
  assert.equal(onDisk.devices.length, 6);
  assert.equal(onDisk.selfDeviceId, 'm02');
});

test('first run: selfDeviceId option applies to a new file only; an existing file wins', (t) => {
  const e = open(t, { selfDeviceId: 'm03' });
  assert.equal(e.cfg.selfDeviceId, 'm03');
  assert.deepEqual(e.cfg.listDevices().filter((d) => d.local).map((d) => d.id), ['m03']);
  e.cfg.close();
  const again = e.reopen({ selfDeviceId: 'm01' });
  assert.equal(again.selfDeviceId, 'm03');
  again.close();
});

test('the default devices are seeded once, not again on every start', (t) => {
  const e = open(t);
  e.cfg.patchDevice('m01', { displayName: '내 맥북' });
  e.cfg.removeDevice('win2');
  e.cfg.close();
  const again = e.reopen();
  assert.equal(again.getDevice('m01').displayName, '내 맥북');
  assert.equal(again.getDevice('win2'), null);
  assert.equal(again.listDevices().length, 5);
  again.close();
});

// ------------------------------------------------------------------ add: name rule

test('add: invalid names are refused with invalid_name and never reach the SSH name list', (t) => {
  let calls = 0;
  const { cfg } = open(t, { hostNames: () => { calls++; return [...HOSTS, 'a b', 'a;rm', '-x', '', 'x'.repeat(65), '*', 'a/b']; } });
  const bad = ['', ' ', '-x', '.x', 'a b', 'a;rm -rf', 'a/b', '*', 'x'.repeat(65), 'a\nb', '한글', 'm01\n', 5, null, undefined, {}];
  for (const name of bad) {
    expectCode(() => cfg.addDevice(name), 'invalid_name');
  }
  assert.equal(calls, 0, 'hostNames() is not consulted for a name that already breaks the rule');
  assert.equal(cfg.listDevices().length, 6);
});

test('add: a name that the SSH configuration does not define is refused with unknown_host_name', (t) => {
  const { cfg, path } = open(t, { hostNames: () => ['m01', 'm02', 'm03', 'win1', 'win2', 'win3', 'newbox'] });
  const before = readFileSync(path, 'utf8');
  expectCode(() => cfg.addDevice('prod-server'), 'unknown_host_name');
  assert.equal(readFileSync(path, 'utf8'), before, 'a refused add writes nothing');
  assert.equal(cfg.getDevice('prod-server'), null);
  // A removed device is only revived while the SSH configuration still defines its name.
  const e2 = open(t, { hostNames: () => ['m01'] });
  e2.cfg.removeDevice('m03');
  expectCode(() => e2.cfg.addDevice('m03'), 'unknown_host_name');
  assert.equal(e2.cfg.getDevice('m03'), null, 'still removed');
  // The name must match exactly: no wildcard definitions, no case folding.
  const e3 = open(t, { hostNames: () => ['NewBox', 'build-*'] });
  expectCode(() => e3.cfg.addDevice('newbox'), 'unknown_host_name');
  expectCode(() => e3.cfg.addDevice('build-1'), 'unknown_host_name');
});

test('add: hostNames() must return an array; a thrown error or a promise fails closed', (t) => {
  const a = open(t, { hostNames: () => { throw new Error('ssh config unreadable'); } });
  assert.throws(() => a.cfg.addDevice('newbox'), /ssh config unreadable/);
  assert.equal(a.cfg.getDevice('newbox'), null);
  const b = open(t, { hostNames: () => Promise.resolve(HOSTS) });
  assert.throws(() => b.cfg.addDevice('newbox'), TypeError);
  assert.equal(b.cfg.getDevice('newbox'), null);
  const c = open(t, { hostNames: () => 'newbox' });
  assert.throws(() => c.cfg.addDevice('newbox'), TypeError);
});

test('add: openConfig requires a hostNames function', (t) => {
  assert.throws(() => open(t, { hostNames: undefined }), TypeError);
});

test('add: an id that is already listed is refused with duplicate', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.addDevice('m01'), 'duplicate');
  cfg.addDevice('newbox');
  expectCode(() => cfg.addDevice('newbox'), 'duplicate');
  assert.equal(cfg.listDevices().length, 7);
});

test('add: success creates a device with the next order and the first unused palette colour', (t) => {
  const { cfg, path } = open(t);
  const events = [];
  cfg.on('devices', () => events.push('devices'));
  const d = cfg.addDevice('newbox');
  assert.equal(d.id, 'newbox');
  assert.equal(d.displayName, 'newbox');
  assert.equal(d.order, 6);
  assert.equal(d.color, DEVICE_PALETTE[6]);
  assert.equal(d.kind, 'unknown');
  assert.equal(d.removedAt, null);
  assert.equal(d.local, false);
  assert.deepEqual(events, ['devices']);
  assert.equal(readJson(path).devices.at(-1).id, 'newbox');
  assert.equal(cfg.listDevices().at(-1).id, 'newbox');
});

test('colour auto-assignment: first palette colour not used by a currently listed device', (t) => {
  const { cfg } = open(t);
  cfg.patchDevice('m01', { color: DEVICE_PALETTE[9] }); // frees palette[0]
  cfg.removeDevice('m03'); // frees palette[2]
  assert.equal(cfg.addDevice('newbox').color, DEVICE_PALETTE[0]);
  assert.equal(cfg.addDevice('otherbox').color, DEVICE_PALETTE[2]);
});

test('colour auto-assignment still gives a colour when the whole palette is in use', (t) => {
  const { cfg } = open(t, { hostNames: () => Array.from({ length: 20 }, (_, i) => `h${i}`) });
  for (let i = 0; i < 20; i++) cfg.addDevice(`h${i}`);
  for (const d of cfg.listDevices()) assert.match(d.color, /^#[0-9a-f]{6}$/);
});

// ------------------------------------------------------------------ remove / revive / purge

test('remove: marks removedAt, hides the device from the listing, keeps the record in the file', (t) => {
  const { cfg, path, clock } = open(t);
  const events = [];
  cfg.on('devices', () => events.push(1));
  clock.advance(5000);
  const removed = cfg.removeDevice('win2');
  assert.equal(removed.removedAt, clock());
  assert.equal(cfg.listDevices().some((d) => d.id === 'win2'), false);
  assert.equal(cfg.getDevice('win2'), null);
  assert.equal(cfg.getDevice('win2', { includeRemoved: true }).removedAt, clock());
  assert.equal(cfg.listDevices({ includeRemoved: true }).length, 6);
  assert.equal(readJson(path).devices.find((d) => d.id === 'win2').removedAt, clock());
  assert.equal(events.length, 1);
});

test('remove: unknown id is not_found, and so is removing twice', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.removeDevice('nope'), 'not_found');
  cfg.removeDevice('win2');
  expectCode(() => cfg.removeDevice('win2'), 'not_found');
});

test('remove: the hub\'s own device cannot be removed (cannot_remove_self)', (t) => {
  const { cfg, path } = open(t);
  const before = readFileSync(path, 'utf8');
  expectCode(() => cfg.removeDevice('m02'), 'cannot_remove_self');
  assert.equal(cfg.getDevice('m02').removedAt, null);
  assert.equal(readFileSync(path, 'utf8'), before);
  const e2 = open(t, { selfDeviceId: 'm03' });
  expectCode(() => e2.cfg.removeDevice('m03'), 'cannot_remove_self');
  e2.cfg.removeDevice('m02'); // not self there, so it may go
});

test('remove then add again revives: same displayName, same colour, same history identity, removedAt cleared', (t) => {
  const { cfg } = open(t);
  cfg.patchDevice('win2', { displayName: '창고 PC', color: DEVICE_PALETTE[10] });
  cfg.updateRuntime('win2', { kind: 'windows', series: ['cpu/total/usage'], lastSeenAt: 123, statusReason: 'key_rejected' });
  cfg.removeDevice('win2');
  const revived = cfg.addDevice('win2');
  assert.equal(revived.displayName, '창고 PC');
  assert.equal(revived.color, DEVICE_PALETTE[10]);
  assert.equal(revived.removedAt, null);
  assert.equal(revived.kind, 'windows');
  assert.deepEqual(revived.series, ['cpu/total/usage']);
  assert.equal(revived.statusReason, null, 'status is runtime-only; a stale reason does not survive a revival');
  assert.equal(cfg.listDevices().filter((d) => d.id === 'win2').length, 1, 'no second record is created');
  assert.equal(cfg.listDevices({ includeRemoved: true }).length, 6);
});

test('revival keeps its colour even when another device now uses it', (t) => {
  const { cfg } = open(t);
  const old = cfg.getDevice('win1').color;
  cfg.removeDevice('win1');
  cfg.patchDevice('m01', { color: old });
  assert.equal(cfg.addDevice('win1').color, old);
});

test('purge: deletes a removed device\'s record entirely', (t) => {
  const { cfg, path } = open(t);
  cfg.removeDevice('win2');
  cfg.purgeDevice('win2');
  assert.equal(cfg.getDevice('win2', { includeRemoved: true }), null);
  assert.equal(readJson(path).devices.some((d) => d.id === 'win2'), false);
  const fresh = cfg.addDevice('newbox');
  assert.ok(fresh);
});

test('purge: a device that is not removed is refused, an unknown id is not_found', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.purgeDevice('m01'), 'bad_request');
  assert.ok(cfg.getDevice('m01'));
  expectCode(() => cfg.purgeDevice('nope'), 'not_found');
});

test('a purged device that is added again starts as a new device', (t) => {
  const { cfg } = open(t, { hostNames: () => HOSTS });
  cfg.patchDevice('win2', { displayName: '옛 이름' });
  cfg.removeDevice('win2');
  cfg.purgeDevice('win2');
  const d = cfg.addDevice('win2');
  assert.equal(d.displayName, 'win2');
  assert.equal(d.series, null);
});

// ------------------------------------------------------------------ patch

test('patch: displayName 1..40 characters (Korean and emoji count as one each)', (t) => {
  const { cfg } = open(t);
  assert.equal(cfg.patchDevice('m01', { displayName: 'a' }).displayName, 'a');
  assert.equal(cfg.patchDevice('m01', { displayName: '가'.repeat(40) }).displayName, '가'.repeat(40));
  assert.equal(cfg.patchDevice('m01', { displayName: '😀'.repeat(40) }).displayName.length, 80);
  for (const bad of ['', '   ', 'x'.repeat(41), '가'.repeat(41), '😀'.repeat(41), 5, null, {}]) {
    expectCode(() => cfg.patchDevice('m01', { displayName: bad }), 'bad_request');
  }
});

test('patch: displayName is stored trimmed and in NFC form', (t) => {
  const { cfg } = open(t);
  const nfd = '한글'.normalize('NFD');
  assert.equal(cfg.patchDevice('m01', { displayName: `  ${nfd}  ` }).displayName, '한글'.normalize('NFC'));
});

test('patch: color must be a #rrggbb hex string', (t) => {
  const { cfg } = open(t);
  assert.equal(cfg.patchDevice('m01', { color: '#AABBCC' }).color, '#aabbcc');
  for (const bad of ['red', '#abc', '#gggggg', '#12345678', '', 7, null]) {
    expectCode(() => cfg.patchDevice('m01', { color: bad }), 'bad_request');
  }
});

test('patch: order must be an integer', (t) => {
  const { cfg } = open(t);
  assert.equal(cfg.patchDevice('m01', { order: 10 }).order, 10);
  assert.equal(cfg.patchDevice('m01', { order: -3 }).order, -3);
  for (const bad of [1.5, '2', NaN, Infinity, null, 2 ** 60]) {
    expectCode(() => cfg.patchDevice('m01', { order: bad }), 'bad_request');
  }
});

test('patch: listing follows order, ties by position', (t) => {
  const { cfg } = open(t);
  cfg.patchDevice('win3', { order: -1 });
  assert.equal(cfg.listDevices()[0].id, 'win3');
  cfg.patchDevice('m01', { order: 2 }); // ties with m03 (2): m01 comes first in the file
  const ids = cfg.listDevices().map((d) => d.id);
  assert.deepEqual(ids.slice(0, 4), ['win3', 'm02', 'm01', 'm03']);
});

test('patch: unknown id (or a removed one) is not_found; unknown or immutable fields are bad_request', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.patchDevice('nope', { displayName: 'x' }), 'not_found');
  cfg.removeDevice('win2');
  expectCode(() => cfg.patchDevice('win2', { displayName: 'x' }), 'not_found');
  expectCode(() => cfg.patchDevice('m01', { id: 'other' }), 'bad_request');
  expectCode(() => cfg.patchDevice('m01', { kind: 'mac' }), 'bad_request');
  expectCode(() => cfg.patchDevice('m01', { removedAt: null }), 'bad_request');
  expectCode(() => cfg.patchDevice('m01', null), 'bad_request');
  expectCode(() => cfg.patchDevice('m01', 'x'), 'bad_request');
  expectCode(() => cfg.patchDevice('m01', [1]), 'bad_request');
});

test('patch: one bad field changes nothing (all or nothing) and writes nothing', (t) => {
  const { cfg, path } = open(t);
  const before = readFileSync(path, 'utf8');
  expectCode(() => cfg.patchDevice('m01', { displayName: 'ok', color: 'bad' }), 'bad_request');
  assert.equal(cfg.getDevice('m01').displayName, 'm01');
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('patch: an empty patch is a no-op that writes nothing and notifies nobody', (t) => {
  const { cfg, path } = open(t);
  const before = readFileSync(path, 'utf8');
  let n = 0;
  cfg.on('devices', () => n++);
  assert.equal(cfg.patchDevice('m01', {}).id, 'm01');
  assert.equal(n, 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});

// ------------------------------------------------------------------ runtime fields

test('updateRuntime: stores kind, spec, series, helper, lastSeenAt, statusReason', (t) => {
  const { cfg } = open(t);
  cfg.updateRuntime('m01', {
    kind: 'mac',
    spec: { model: 'MacBook Pro', chip: 'M1 Max', cores: 10, ramTotal: 34359738368, gpus: [{ name: 'M1 Max', memory: null }], osName: 'macOS', osVersion: '26', hostname: 'm01' },
    series: ['cpu/total/usage', 'ram/main/used'],
    helper: { state: 'failed', reason: 'build_failed', leftover: true },
    lastSeenAt: 1_700_000_000_123,
    statusReason: 'host_key_unknown',
  });
  const d = cfg.getDevice('m01');
  assert.equal(d.kind, 'mac');
  assert.equal(d.spec.chip, 'M1 Max');
  assert.equal(d.spec.hostname, 'm01');
  assert.deepEqual(d.series, ['cpu/total/usage', 'ram/main/used']);
  assert.deepEqual(d.helper, { state: 'failed', reason: 'build_failed', leftover: true });
  assert.equal(d.lastSeenAt, 1_700_000_000_123);
  assert.equal(d.statusReason, 'host_key_unknown');
  cfg.updateRuntime('m01', { series: null, spec: null, statusReason: null, lastSeenAt: null });
  const e = cfg.getDevice('m01');
  assert.equal(e.series, null);
  assert.equal(e.spec, null);
  assert.equal(e.statusReason, null);
  assert.equal(e.lastSeenAt, null);
});

test('updateRuntime: a helper reason outside the failed state is normalised to null (spec 3.1)', (t) => {
  const { cfg } = open(t);
  cfg.updateRuntime('m01', { helper: { state: 'installed', reason: 'stale', leftover: false } });
  assert.deepEqual(cfg.getDevice('m01').helper, { state: 'installed', reason: null, leftover: false });
});

test('updateRuntime: bad values are bad_request, unknown ids not_found, unknown fields bad_request', (t) => {
  const { cfg } = open(t);
  expectCode(() => cfg.updateRuntime('nope', { lastSeenAt: 1 }), 'not_found');
  expectCode(() => cfg.updateRuntime('m01', { kind: 'linux' }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { series: ['not a series'] }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { series: ['ram/main/usedPct'] }), 'bad_request'); // derived: a device never lists it
  expectCode(() => cfg.updateRuntime('m01', { series: 'cpu/total/usage' }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { helper: { state: 'odd', reason: null, leftover: false } }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { helper: { state: 'failed', reason: null } }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { lastSeenAt: -1 }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { lastSeenAt: '5' }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { statusReason: 'whatever' }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { displayName: 'x' }), 'bad_request');
  expectCode(() => cfg.updateRuntime('m01', { status: 'online' }), 'bad_request'); // status is not stored here
  expectCode(() => cfg.updateRuntime('m01', null), 'bad_request');
  assert.equal(cfg.getDevice('m01').kind, 'unknown');
});

test('updateRuntime: still works for a removed device (the hub records a helper leftover after removal)', (t) => {
  const { cfg } = open(t);
  cfg.removeDevice('m01');
  cfg.updateRuntime('m01', { helper: { state: 'installed', reason: null, leftover: true } });
  assert.equal(cfg.getDevice('m01', { includeRemoved: true }).helper.leftover, true);
});

test('updateRuntime: "devices changed" fires only when kind, spec or series changed', (t) => {
  const { cfg } = open(t);
  let n = 0;
  cfg.on('devices', () => n++);
  cfg.updateRuntime('m01', { lastSeenAt: 5 });
  cfg.updateRuntime('m01', { statusReason: 'key_rejected' });
  cfg.updateRuntime('m01', { helper: { state: 'installed', reason: null, leftover: false } });
  assert.equal(n, 0, 'status-type fields travel on the status event, not the devices event');
  cfg.updateRuntime('m01', { kind: 'mac' });
  assert.equal(n, 1);
  cfg.updateRuntime('m01', { kind: 'mac' });
  assert.equal(n, 1, 'same value again: nothing changed');
  cfg.updateRuntime('m01', { series: ['cpu/total/usage'] });
  assert.equal(n, 2);
  cfg.updateRuntime('m01', { series: ['cpu/total/usage'] });
  assert.equal(n, 2);
  cfg.updateRuntime('m01', { spec: { model: 'x' } });
  assert.equal(n, 3);
});

// ------------------------------------------------------------------ isolation and subscriptions

test('returned objects are copies: changing them does not change the configuration', (t) => {
  const { cfg } = open(t);
  const d = cfg.getDevice('m01');
  d.displayName = 'hacked';
  d.helper.state = 'installed';
  cfg.listDevices()[0].color = '#000000';
  assert.equal(cfg.getDevice('m01').displayName, 'm01');
  assert.equal(cfg.getDevice('m01').helper.state, 'pending');
  assert.notEqual(cfg.listDevices()[0].color, '#000000');
});

test('on(): subscribe, unsubscribe, unknown event names are refused, a failing listener does not break the change', (t) => {
  const { cfg, errors } = open(t);
  const seen = [];
  const off = cfg.on('devices', () => seen.push('a'));
  cfg.on('devices', () => { throw new Error('boom'); });
  cfg.on('devices', () => seen.push('c'));
  cfg.patchDevice('m01', { displayName: 'x' });
  assert.deepEqual(seen, ['a', 'c']);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /boom/);
  off();
  cfg.patchDevice('m01', { displayName: 'y' });
  assert.deepEqual(seen, ['a', 'c', 'c']);
  assert.throws(() => cfg.on('sample', () => {}), TypeError);
  assert.throws(() => cfg.on('devices', 'nope'), TypeError);
});

test('closed configuration refuses further changes', (t) => {
  const { cfg } = open(t);
  cfg.close();
  cfg.close(); // idempotent
  assert.throws(() => cfg.patchDevice('m01', { displayName: 'x' }), /닫/);
  assert.throws(() => cfg.updateRuntime('m01', { lastSeenAt: 1 }), /닫/);
});
