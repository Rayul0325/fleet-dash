import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareWindowsSnapshots, costBetween, diffEntries, macFolderRows, macFolderScript, parseCostSample, parseMacFolder, parseWindowsSnapshot, windowsCheckRows, windowsSnapshotScript } from './probes.js';

const entry = (n, m = 1000, d = false) => ({ n, d, m, c: m });
const snap = (over = {}) => ({
  now: 5_000_000, ownPid: 900,
  temp: { files: 76, newestMs: 1_234_000, capped: false, recent: [] },
  profile: [entry('Desktop', 1, true), entry('NTUSER.DAT', 10), entry('ntuser.dat.LOG1', 10), entry('.ssh', 5, true)],
  psCache: [entry('ModuleAnalysisCache', 100), entry('StartupProfileData-NonInteractive', 200)],
  procs: [{ id: 48552, start: 111, name: 'powershell' }, { id: 900, start: 999, name: 'powershell' }],
  ...over,
});

// ---------------------------------------------------------------- Windows

test('windows snapshot script: the placeholder is replaced everywhere, the text is pure ASCII, bad numbers are refused', () => {
  const text = windowsSnapshotScript(1796403423168);
  assert.ok(!text.includes('__SINCE_MS__'));
  assert.ok(text.includes('[int64]1796403423168'));
  assert.ok(/^[\x00-\x7F]*$/.test(text), 'the script must be ASCII (the SSH input code page is Korean)');
  assert.throws(() => windowsSnapshotScript(-1), /non-negative/);
  assert.throws(() => windowsSnapshotScript(1.5), /non-negative/);
  assert.throws(() => windowsSnapshotScript(Number('1;rm')), /non-negative/);
});

test('windows snapshot script: it only reads (no write, delete or process-stop cmdlet appears)', () => {
  const text = windowsSnapshotScript(0);
  for (const bad of ['Set-Content', 'Out-File', 'Add-Content', 'New-Item', 'Remove-Item', 'Stop-Process', 'Start-Process', 'Set-ItemProperty', 'Invoke-WebRequest', ' > ', '>>']) {
    assert.ok(!text.includes(bad), `the script must not contain ${bad}`);
  }
});

test('parseWindowsSnapshot reads the JSON line among noise and normalises one-element lists', () => {
  const json = JSON.stringify({ now: 7, ownPid: 3, temp: { files: 2, newestMs: 9, capped: false, recent: [] }, profile: { n: 'one', d: true, m: 1, c: 1 }, psCache: [], procs: [{ id: 1, start: 2, name: 'powershell' }] });
  const s = parseWindowsSnapshot(`#< CLIXML noise\n${json}\r\n`);
  assert.equal(s.now, 7);
  assert.equal(s.profile.length, 1);
  assert.equal(s.profile[0].n, 'one');
  assert.deepEqual(s.psCache, []);
  assert.deepEqual(s.temp.recent, []);
  assert.throws(() => parseWindowsSnapshot('nothing here'), /no snapshot line/);
});

test('compare: identical snapshots (the snapshot process itself and Windows hive files aside) show no change', () => {
  const before = snap();
  const after = snap({ now: 9_000_000, ownPid: 901, procs: [{ id: 48552, start: 111, name: 'powershell' }, { id: 901, start: 1999, name: 'powershell' }], profile: [entry('Desktop', 1, true), entry('NTUSER.DAT', 99), entry('ntuser.dat.LOG1', 99), entry('.ssh', 5, true)] });
  const c = compareWindowsSnapshots(before, after);
  assert.equal(c.tempChanged, false);
  assert.deepEqual(c.profile, { added: [], removed: [], modified: [], count: { before: 2, after: 2 } });
  assert.deepEqual(c.psCache.modified, []);
  assert.deepEqual(c.leftoverProcesses, []);
  const rows = windowsCheckRows('win3', c);
  assert.deepEqual(rows.map((r) => r.ok), [true, true, true, true]);
});

test('compare: a new temp file, a new profile entry, a changed PowerShell cache and a left-over powershell are all caught', () => {
  const after = snap({
    ownPid: 901,
    temp: { files: 77, newestMs: 2_000_000, capped: false, recent: ['\\fleet-dash.tmp'] },
    profile: [entry('Desktop', 1, true), entry('NTUSER.DAT', 10), entry('ntuser.dat.LOG1', 10), entry('.ssh', 5, true), entry('fleet-dash-note.txt', 3)],
    psCache: [entry('ModuleAnalysisCache', 100), entry('StartupProfileData-NonInteractive', 300)],
    procs: [{ id: 48552, start: 111, name: 'powershell' }, { id: 901, start: 1999, name: 'powershell' }, { id: 777, start: 4_999_000, name: 'powershell' }],
  });
  const c = compareWindowsSnapshots(snap(), after);
  assert.equal(c.tempChanged, true);
  assert.deepEqual(c.tempFiles, { before: 76, after: 77 });
  assert.deepEqual(c.profile.added, ['fleet-dash-note.txt']);
  assert.deepEqual(c.psCache.modified, ['StartupProfileData-NonInteractive']);
  assert.deepEqual(c.leftoverProcesses, [{ id: 777, start: 4_999_000, name: 'powershell' }]);
  const rows = windowsCheckRows('win3', c);
  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r]));
  assert.equal(byLabel['임시 폴더(TEMP)가 그대로임'].ok, false);
  assert.match(byLabel['임시 폴더(TEMP)가 그대로임'].detail, /76 -> 77.*fleet-dash\.tmp/);
  assert.equal(byLabel['사용자 폴더 첫 단계가 그대로임'].ok, false);
  assert.match(byLabel['사용자 폴더 첫 단계가 그대로임'].detail, /fleet-dash-note\.txt/);
  assert.equal(byLabel['PowerShell 자체 캐시 폴더'].ok, false);
  assert.equal(byLabel['PowerShell 자체 캐시 폴더'].severity, 'note', "PowerShell's own cache file is a note, not a failure");
  assert.equal(byLabel['본체를 끈 뒤에도 남은 powershell 프로세스 없음'].ok, false);
  assert.match(byLabel['본체를 끈 뒤에도 남은 powershell 프로세스 없음'].detail, /pid 777/);
});

test('diffEntries: removed entries, modified files (a changed folder time alone is not a change)', () => {
  const d = diffEntries([entry('a'), entry('b'), entry('dir', 1, true)], [entry('a', 2000), entry('dir', 9, true), entry('c')]);
  assert.deepEqual(d.added, ['c']);
  assert.deepEqual(d.removed, ['b']);
  assert.deepEqual(d.modified, ['a']);
});

// ---------------------------------------------------------------- Mac folder

test('macFolderScript: refuses odd arguments and runs for real in /bin/sh against a temporary home', () => {
  assert.throws(() => macFolderScript(0), /out of range/);
  assert.throws(() => macFolderScript(NaN), /out of range/);
  const home = mkdtempSync(join(tmpdir(), 'fd-probe-home-'));
  try {
    const run = () => execFileSync('/bin/sh', ['-s'], { input: macFolderScript(60), env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.deepEqual(parseMacFolder(run()).present, false);
    mkdirSync(join(home, '.fleet-dash'));
    writeFileSync(join(home, '.fleet-dash', 'fleet-helper'), '#!/bin/sh\n');
    chmodSync(join(home, '.fleet-dash', 'fleet-helper'), 0o700);
    writeFileSync(join(home, '.fleet-dash', 'VERSION'), '0.1.0\n');
    const listing = parseMacFolder(run());
    assert.equal(listing.present, true);
    assert.deepEqual(listing.files.map((f) => f.name).sort(), ['VERSION', 'fleet-helper']);
    assert.equal(listing.files.find((f) => f.name === 'fleet-helper').mode, '-rwx------');
    assert.equal(listing.files.find((f) => f.name === 'VERSION').size, 6);
    assert.equal(listing.version, '0.1.0');
    assert.ok(listing.homeChanged.includes('.fleet-dash'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('macFolderRows: the helper folder holds exactly fleet-helper and VERSION with the hub version', () => {
  const good = { present: true, files: [{ name: 'fleet-helper', size: 100, mode: '-rwx------', mtime: 1 }, { name: 'VERSION', size: 6, mode: '-rw-------', mtime: 1 }], version: '0.1.0', homeChanged: ['.fleet-dash', 'Library'] };
  const rows = macFolderRows('m01', good, '0.1.0', { expectInstalled: true });
  assert.deepEqual(rows.filter((r) => r.severity === 'fail').map((r) => r.ok), [true, true]);
  assert.match(rows.at(-1).detail, /Library/);
  assert.ok(!rows.at(-1).detail.includes('.fleet-dash'));

  const extra = { ...good, files: [...good.files, { name: 'notes.txt', size: 1, mode: '-rw-------', mtime: 1 }] };
  assert.equal(macFolderRows('m01', extra, '0.1.0', { expectInstalled: true })[0].ok, false);
  const wrongVersion = { ...good, version: '0.0.9' };
  assert.equal(macFolderRows('m01', wrongVersion, '0.1.0', { expectInstalled: true })[1].ok, false);
  const absent = { present: false, files: [], version: null, homeChanged: [] };
  assert.equal(macFolderRows('m01', absent, '0.1.0', { expectInstalled: true })[0].ok, false);
  assert.equal(macFolderRows('m01', absent, '0.1.0', { expectInstalled: false })[0].ok, true);
});

// ---------------------------------------------------------------- cost

test('costBetween: CPU of the processes between two samples over the elapsed time, new processes counted whole', () => {
  const a = { now: 100, tree: [
    { pid: 1, ppid: 0, name: 'perl', own: 1.0, child: 2.0, start: 5, age: 100 },
    { pid: 2, ppid: 1, name: 'iostat', own: 0.5, child: 0, start: 6, age: 99 },
    { pid: 4, ppid: 0, name: 'zsh', own: 0.1, child: 0, start: 4, age: 101 },
  ] };
  const b = { now: 130, tree: [
    { pid: 1, ppid: 0, name: 'perl', own: 1.3, child: 2.9, start: 5, age: 130 },
    { pid: 2, ppid: 1, name: 'iostat', own: 0.6, child: 0, start: 6, age: 129 },
    { pid: 3, ppid: 1, name: 'fleet-helper', own: 0.2, child: 0, start: 9, age: 20 },
  ] };
  const c = costBetween(a, b);
  assert.equal(c.windowSec, 30);
  assert.ok(Math.abs(c.steadyPct - 5) < 1e-9, String(c.steadyPct)); // (0.3+0.9 + 0.1 + 0.2) / 30
  assert.ok(Math.abs(c.sincePct - (5.0 / 130) * 100) < 1e-9, String(c.sincePct));
  assert.deepEqual(c.processes, ['fleet-helper', 'iostat', 'perl']);
  assert.deepEqual(c.lostProcesses, ['zsh']);
  // per-process shares add up to the total; the finished children of perl are listed separately
  const parts = Object.entries(c.byProcessPct);
  assert.ok(Math.abs(parts.reduce((sum, [, v]) => sum + v, 0) - c.steadyPct) < 1e-9);
  assert.ok(Math.abs(c.byProcessPct['perl (끝난 자식들)'] - 3) < 1e-9, JSON.stringify(c.byProcessPct)); // 0.9 / 30
  assert.ok(Math.abs(c.byProcessPct.perl - 1) < 1e-9);
  assert.ok(Math.abs(c.byProcessPct['fleet-helper'] - (0.2 / 30) * 100) < 1e-9);
});

test('costBetween: a recycled pid (same pid, other start time) is a new process', () => {
  const a = { now: 0, tree: [{ pid: 1, ppid: 0, name: 'perl', own: 5, child: 5, start: 1, age: 10 }] };
  const b = { now: 10, tree: [{ pid: 1, ppid: 0, name: 'perl', own: 0.5, child: 0.5, start: 2, age: 5 }] };
  assert.ok(Math.abs(costBetween(a, b).steadyPct - 10) < 1e-9);
});

test('parseCostSample: reads the probe line, refuses other output', () => {
  assert.deepEqual(parseCostSample('noise\n{"now": 1.5, "tree": []}\n'), { now: 1.5, tree: [] });
  assert.throws(() => parseCostSample('nothing'), /no cost line/);
  assert.throws(() => parseCostSample('{"now": "x"}'), /unexpected/);
});

// The probe script itself, run for real against a process shaped like the collector: perl -> iostat.
test('mac-probe.py finds a perl-with-iostat tree under a given pid, measures it, and sees when it is gone', { skip: process.platform !== 'darwin' }, async () => {
  const script = readFileSync(fileURLToPath(new URL('./mac-probe.py', import.meta.url)), 'utf8');
  const probe = (...args) => JSON.parse(execFileSync('/usr/bin/python3', ['-', ...args], { input: script, encoding: 'utf8' }).trim().split('\n').pop());
  const perl = spawn('/usr/bin/perl', ['-e', 'system("/usr/sbin/iostat","-n","0","-w","30")'], { stdio: 'ignore' });
  let iostatPid = null;
  try {
    let sample = null;
    for (let i = 0; i < 40 && sample === null; i += 1) {
      const s = probe('cost', '--under', String(process.pid));
      if (s.tree.some((p) => p.name === 'iostat')) sample = s;
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(sample, 'the probe should find the perl -> iostat tree');
    const names = sample.tree.map((p) => p.name).sort();
    assert.deepEqual(names, ['iostat', 'perl']);
    assert.ok(sample.tree.every((p) => typeof p.own === 'number' && p.own >= 0 && typeof p.child === 'number' && p.start > 0 && p.age >= 0));
    assert.ok(sample.tree.find((p) => p.name === 'perl').ppid === process.pid);
    iostatPid = sample.tree.find((p) => p.name === 'iostat').pid;
    // a different boundary pid finds nothing: the tree is not below it
    assert.deepEqual(probe('cost', '--under', '1').tree.filter((p) => p.pid === perl.pid), [], 'under pid 1 (launchd) is not a boundary we pass');
    const wanted = sample.tree.map((p) => `${p.pid}:${p.start}`);
    const alive = probe('alive', ...wanted);
    assert.deepEqual(alive.alive.map((p) => p.name).sort(), ['iostat', 'perl']);
    // a pid with the wrong start time is not "the same process"
    assert.deepEqual(probe('alive', `${perl.pid}:1`).alive, []);
  } finally {
    const gone = new Promise((resolve) => perl.once('exit', resolve));
    perl.kill('SIGTERM');
    if (iostatPid !== null) { try { process.kill(iostatPid, 'SIGTERM'); } catch { /* already gone */ } }
    await gone;
  }
  await new Promise((r) => setTimeout(r, 200));
  const after = probe('alive', `${perl.pid}:1`);
  assert.deepEqual(after.alive, []);
});
