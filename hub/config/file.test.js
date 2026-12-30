import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { openConfig, ConfigFileError } from './index.js';
import { open, tempDir, fakeClock, fakeTimers, HOSTS } from './testkit.js';
import { DEFAULT_RULES } from '../contract.js';

const base = (cfgOver = {}) => ({ hostNames: () => HOSTS, now: fakeClock(), timers: fakeTimers(), onError: () => {}, ...cfgOver });
const tmpLeftovers = (dir) => readdirSync(dir).filter((n) => n.includes('.tmp'));

function goodFileObject() {
  return {
    version: 1,
    selfDeviceId: 'm02',
    retentionDays: 30,
    warningRules: DEFAULT_RULES.map((r) => ({ ...r })),
    devices: [{
      id: 'm02', displayName: 'm02', color: '#2f6fed', order: 0, kind: 'mac', spec: null, series: null,
      helper: { state: 'pending', reason: null, leftover: false }, lastSeenAt: null, statusReason: null, removedAt: null,
    }],
    views: [],
  };
}

// ------------------------------------------------------------------ corrupt files are refused, untouched

const CORRUPT_CASES = {
  'empty file': () => '',
  'only whitespace': () => '  \n',
  'not json at all': () => 'this is not json',
  'truncated json': () => JSON.stringify(goodFileObject(), null, 2).slice(0, 120),
  'a json array': () => '[]',
  'json null': () => 'null',
  'unknown version': () => JSON.stringify({ ...goodFileObject(), version: 2 }),
  'missing version': () => JSON.stringify({ ...goodFileObject(), version: undefined }),
  'unknown top-level key': () => JSON.stringify({ ...goodFileObject(), surprise: true }),
  'retentionDays 0': () => JSON.stringify({ ...goodFileObject(), retentionDays: 0 }),
  'retentionDays 400': () => JSON.stringify({ ...goodFileObject(), retentionDays: 400 }),
  'bad selfDeviceId': () => JSON.stringify({ ...goodFileObject(), selfDeviceId: 'a b' }),
  'rule with changed op': () => {
    const o = goodFileObject();
    o.warningRules[0].op = '!=';
    return JSON.stringify(o);
  },
  'rule list missing a rule': () => {
    const o = goodFileObject();
    o.warningRules.pop();
    return JSON.stringify(o);
  },
  'device with invalid id': () => {
    const o = goodFileObject();
    o.devices[0].id = 'bad id';
    return JSON.stringify(o);
  },
  'duplicate device ids': () => {
    const o = goodFileObject();
    o.devices.push({ ...o.devices[0] });
    return JSON.stringify(o);
  },
  'device with bad colour': () => {
    const o = goodFileObject();
    o.devices[0].color = 'blue';
    return JSON.stringify(o);
  },
  'device with an extra key': () => {
    const o = goodFileObject();
    o.devices[0].status = 'online';
    return JSON.stringify(o);
  },
  'device with a missing key': () => {
    const o = goodFileObject();
    delete o.devices[0].helper;
    return JSON.stringify(o);
  },
  'device with a bad series name': () => {
    const o = goodFileObject();
    o.devices[0].series = ['nonsense'];
    return JSON.stringify(o);
  },
  'view with a bad mode': () => {
    const o = goodFileObject();
    o.views = [{ id: 'v1', name: 'x', deviceIds: 'all', chips: [], mode: 'nope', range: 'live', forms: {}, updatedAt: 1 }];
    return JSON.stringify(o);
  },
  'two views with the same name': () => {
    const o = goodFileObject();
    const v = { name: 'x', deviceIds: 'all', chips: [], mode: 'compare', range: 'live', forms: {}, updatedAt: 1 };
    o.views = [{ id: 'v1', ...v }, { id: 'v2', ...v }];
    return JSON.stringify(o);
  },
};

for (const [label, make] of Object.entries(CORRUPT_CASES)) {
  test(`corrupt file refused and left byte-for-byte unchanged: ${label}`, (t) => {
    const dir = tempDir(t);
    const path = join(dir, 'settings.json');
    const content = make();
    writeFileSync(path, content);
    const before = readFileSync(path);
    assert.throws(
      () => openConfig({ path, ...base() }),
      (e) => e instanceof ConfigFileError && /[가-힣]/.test(e.message) && e.message.includes(path) && ['corrupt', 'invalid'].includes(e.kind),
    );
    assert.deepEqual(readFileSync(path), before, 'file bytes identical');
    assert.deepEqual(readdirSync(dir), ['settings.json'], 'nothing else was created next to it');
  });
}

test('a path that is a directory (cannot be read) is refused as unreadable', (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'settings.json');
  mkdirSync(path);
  assert.throws(() => openConfig({ path, ...base() }), (e) => e instanceof ConfigFileError && e.kind === 'unreadable');
});

test('a missing file is created (also in a directory that does not exist yet)', (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'deep', 'er', 'settings.json');
  const cfg = openConfig({ path, ...base() });
  assert.equal(cfg.listDevices().length, 6);
  assert.ok(JSON.parse(readFileSync(path, 'utf8')).devices.length === 6);
  cfg.close();
});

test('opening a valid existing file does not rewrite it', (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'settings.json');
  const text = JSON.stringify(goodFileObject());
  writeFileSync(path, text);
  const cfg = openConfig({ path, ...base() });
  assert.equal(readFileSync(path, 'utf8'), text, 'byte-identical (not even re-indented)');
  assert.deepEqual(cfg.listDevices().map((d) => d.id), ['m02']);
  cfg.close();
});

test('a valid file whose device list is empty is seeded with the six defaults', (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'settings.json');
  writeFileSync(path, JSON.stringify({ ...goodFileObject(), devices: [] }));
  const cfg = openConfig({ path, ...base() });
  assert.equal(cfg.listDevices().length, 6);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).devices.length, 6);
  cfg.close();
});

// ------------------------------------------------------------------ atomic replace

test('crash mid-write: a half-written temporary file next to a good file leaves the good file in charge', (t) => {
  const e = open(t);
  e.cfg.patchDevice('m01', { displayName: '저장된 이름' });
  e.cfg.close();
  const goodText = readFileSync(e.path, 'utf8');
  // The process died after writing part of the next version into a temporary file, before rename().
  const stray = join(e.dir, `${basename(e.path)}.tmp-99999-1`);
  writeFileSync(stray, goodText.slice(0, goodText.length >> 1));
  const again = e.reopen();
  assert.equal(again.getDevice('m01').displayName, '저장된 이름');
  assert.equal(readFileSync(e.path, 'utf8'), goodText, 'the real file is exactly what it was');
  assert.deepEqual(tmpLeftovers(e.dir), [], 'stale temporary files are cleaned up on the next start');
  again.close();
});

test('crash between write and rename: a complete temporary file is ignored, not adopted', (t) => {
  const e = open(t);
  e.cfg.close();
  const goodText = readFileSync(e.path, 'utf8');
  const next = JSON.parse(goodText);
  next.retentionDays = 77;
  writeFileSync(join(e.dir, `${basename(e.path)}.tmp-1-1`), JSON.stringify(next));
  const again = e.reopen();
  assert.equal(again.getSettings().retentionDays, 30);
  again.close();
});

test('stale-temp cleanup only touches this file\'s own temporary files', (t) => {
  const e = open(t);
  e.cfg.close();
  const other = join(e.dir, 'other.json.tmp-1-1');
  const note = join(e.dir, 'settings.json.bak');
  writeFileSync(other, 'x');
  writeFileSync(note, 'y');
  e.reopen().close();
  assert.ok(fs.existsSync(other));
  assert.ok(fs.existsSync(note));
});

test('a write that fails at rename leaves the previous file intact and the in-memory state unchanged', (t) => {
  let failRename = false;
  const fsOps = { ...fs, renameSync: (a, b) => { if (failRename) throw Object.assign(new Error('EIO: simulated crash before rename'), { code: 'EIO' }); return fs.renameSync(a, b); } };
  const e = open(t, { fs: fsOps });
  const before = readFileSync(e.path);
  failRename = true;
  assert.throws(() => e.cfg.patchDevice('m01', { displayName: '바뀌면 안 됨' }), (err) => err instanceof ConfigFileError && err.kind === 'write_failed' && /[가-힣]/.test(err.message));
  assert.deepEqual(readFileSync(e.path), before);
  assert.equal(e.cfg.getDevice('m01').displayName, 'm01', 'memory matches disk: the change was not applied');
  assert.deepEqual(tmpLeftovers(e.dir), [], 'the failed temporary file is removed');
  failRename = false;
  e.cfg.patchDevice('m01', { displayName: '이제 됨' });
  assert.equal(JSON.parse(readFileSync(e.path, 'utf8')).devices[0].displayName, '이제 됨');
});

test('a write that dies half way through the data leaves the previous file intact', (t) => {
  let fail = false;
  const fsOps = {
    ...fs,
    writeSync: (fd, buf, ...rest) => {
      if (fail) {
        fs.writeSync(fd, buf, 0, Math.floor(buf.length / 2));
        throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' });
      }
      return fs.writeSync(fd, buf, ...rest);
    },
  };
  const e = open(t, { fs: fsOps });
  const before = readFileSync(e.path);
  fail = true;
  assert.throws(() => e.cfg.createView({ name: 'x', deviceIds: 'all', chips: [], mode: 'compare', range: 'live', forms: {} }), ConfigFileError);
  assert.deepEqual(readFileSync(e.path), before);
  assert.deepEqual(e.cfg.listViews(), []);
  assert.deepEqual(tmpLeftovers(e.dir), []);
  fail = false;
  const reopened = e.reopen();
  assert.equal(reopened.listDevices().length, 6, 'and the file still loads');
  reopened.close();
});

test('the replacement is written to a temporary file in the SAME directory, synced, then renamed over the target', (t) => {
  const calls = [];
  const spy = (name) => (...args) => { calls.push([name, ...args.slice(0, 2).map((a) => (typeof a === 'string' ? a : typeof a))]); return fs[name](...args); };
  const fsOps = { ...fs, openSync: spy('openSync'), fsyncSync: spy('fsyncSync'), renameSync: spy('renameSync'), writeSync: spy('writeSync') };
  const e = open(t, { fs: fsOps });
  calls.length = 0;
  e.cfg.patchDevice('m01', { displayName: 'z' });
  const names = calls.map((c) => c[0]);
  const iOpen = names.indexOf('openSync');
  const iFsync = names.indexOf('fsyncSync');
  const iRename = names.indexOf('renameSync');
  assert.ok(iOpen >= 0 && iOpen < names.indexOf('writeSync'), 'temp file opened first');
  assert.ok(names.indexOf('writeSync') < iFsync, 'data is flushed (fsync) ...');
  assert.ok(iFsync < iRename, '... before the rename');
  const [, from, to] = calls[iRename];
  assert.equal(to, e.path);
  assert.notEqual(from, e.path);
  assert.equal(dirname(from), dirname(e.path), 'temp file lives next to the target so rename is atomic');
});

test('after a successful write nothing but the settings file is left in the directory', (t) => {
  const e = open(t);
  e.cfg.patchDevice('m01', { displayName: 'a' });
  e.cfg.createView({ name: 'x', deviceIds: 'all', chips: [], mode: 'compare', range: 'live', forms: {} });
  assert.deepEqual(readdirSync(e.dir), ['settings.json']);
});

test('everything survives a restart through the file', (t) => {
  const e = open(t);
  e.cfg.patchDevice('m01', { displayName: '맥', color: '#112233', order: 9 });
  e.cfg.updateRuntime('m03', { kind: 'mac', series: ['cpu/total/usage'], lastSeenAt: 42, helper: { state: 'installed', reason: null, leftover: false } });
  e.cfg.flush();
  e.cfg.removeDevice('win2');
  const v = e.cfg.createView({ name: 'v', deviceIds: ['m01'], chips: ['cpu'], mode: 'compare', range: '7d', forms: { '*:cpu': 'number' } });
  e.cfg.setSetting('retentionDays', '12');
  const snapshot = { devices: e.cfg.listDevices({ includeRemoved: true }), views: e.cfg.listViews(), settings: e.cfg.getSettings() };
  e.cfg.close();
  const again = e.reopen();
  assert.deepEqual(again.listDevices({ includeRemoved: true }), snapshot.devices);
  assert.deepEqual(again.listViews(), snapshot.views);
  assert.deepEqual(again.getSettings(), snapshot.settings);
  assert.equal(again.getView(v.id).name, 'v');
  again.close();
});

test('a file that is not valid UTF-8 is refused (never "repaired" by a later write) and left unchanged', (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'settings.json');
  const text = JSON.stringify(goodFileObject());
  const bytes = Buffer.concat([Buffer.from(text.slice(0, 40)), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(text.slice(40))]);
  writeFileSync(path, bytes);
  assert.throws(() => openConfig({ path, ...base() }), (e) => e instanceof ConfigFileError && e.kind === 'corrupt');
  assert.deepEqual(readFileSync(path), bytes);
});
