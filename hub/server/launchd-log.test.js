// launchd.log stays bounded at every start of the hub, also in a restart loop that never reaches the
// service script's own rotation (hub/server/launchd-log.js).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { makeHub, readLog } from './testkit.js';
import { LOG_NAME, LOG_ROTATE_BYTES } from '../../scripts/lib/service.js';
import { LAUNCHD_LOG_KEEP_BYTES, LAUNCHD_LOG_MAX_BYTES, LAUNCHD_LOG_NAME, boundLaunchdLog } from './launchd-log.js';

const MAIN = fileURLToPath(new URL('../main.js', import.meta.url));

/** A temporary data folder, removed when the test ends (registered before anything can throw). */
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-launchd-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {number} n numbered lines of about 50 bytes each */
function lines(n, tag = 'old') {
  let text = '';
  for (let i = 0; i < n; i += 1) text += `${tag} line ${String(i).padStart(7, '0')} ${'.'.repeat(30)}\n`;
  return text;
}

test('the rotation constants equal the ones of the service script', () => {
  assert.equal(LAUNCHD_LOG_NAME, LOG_NAME);
  assert.equal(LAUNCHD_LOG_MAX_BYTES, LOG_ROTATE_BYTES);
});

test('a small or missing file is left alone and no .1 is made', (t) => {
  const dir = tmp(t);
  assert.deepEqual(boundLaunchdLog(dir), { rotated: false });
  assert.equal(existsSync(join(dir, LAUNCHD_LOG_NAME)), false, 'a missing file is not created');
  writeFileSync(join(dir, LAUNCHD_LOG_NAME), 'small\n');
  assert.deepEqual(boundLaunchdLog(dir), { rotated: false });
  assert.equal(readFileSync(join(dir, LAUNCHD_LOG_NAME), 'utf8'), 'small\n');
  assert.equal(existsSync(join(dir, `${LAUNCHD_LOG_NAME}.1`)), false);
});

test('over the limit with the file held open by its writer (as under launchd): previous copy in .1, last lines kept, the next write lands at the new end', (t) => {
  const dir = tmp(t);
  const file = join(dir, LAUNCHD_LOG_NAME);
  const old = lines(Math.ceil((LAUNCHD_LOG_MAX_BYTES * 1.5) / 50));
  writeFileSync(file, old);
  writeFileSync(`${file}.1`, 'an older generation\n');
  // launchd holds the file open for appending for the whole life of the hub
  const held = openSync(file, 'a');
  t.after(() => closeSync(held));

  assert.deepEqual(boundLaunchdLog(dir), { rotated: true });

  const previous = readFileSync(`${file}.1`, 'utf8');
  assert.ok(previous.length <= LAUNCHD_LOG_MAX_BYTES, 'one generation is bounded too');
  assert.ok(old.endsWith(previous), 'the previous generation is the end of the old content, whole lines');
  assert.ok(previous.startsWith('old line '), 'it starts at a line start');
  assert.ok(!previous.includes('an older generation'), 'the older copy was replaced');

  const live = readFileSync(file, 'utf8');
  assert.ok(live.length <= LAUNCHD_LOG_KEEP_BYTES && live.length > 0, 'the live file keeps only the last lines');
  assert.ok(old.endsWith(live) && live.startsWith('old line '));

  // the writer that kept the file open appends after the kept lines: no hole, no lost message
  writeSync(held, 'the message of the failing start\n');
  const after = readFileSync(file, 'utf8');
  assert.equal(after, `${live}the message of the failing start\n`);
  assert.equal(statSync(file).size, Buffer.byteLength(after), 'no sparse hole in front of the new output');
  assert.ok(!after.includes('\0'));
});

test('a restart loop stays bounded: many failing starts in a row never push the file far over the limit', (t) => {
  const dir = tmp(t);
  const file = join(dir, LAUNCHD_LOG_NAME);
  writeFileSync(file, '');
  const held = openSync(file, 'a');
  t.after(() => closeSync(held));
  let biggest = 0;
  for (let start = 0; start < 4000; start += 1) {
    boundLaunchdLog(dir, { maxBytes: 20_000, keepBytes: 2_000 }); // every start
    writeSync(held, `start ${start}: ${'x'.repeat(200)}\n`);
    biggest = Math.max(biggest, statSync(file).size);
  }
  assert.ok(biggest < 20_000 + 400, `the file reached ${biggest} bytes`);
  assert.ok(statSync(`${file}.1`).size <= 20_000);
  assert.match(readFileSync(file, 'utf8'), /start 3999: /, 'the latest message is in the live file');
});

test('the command line bounds the file before it writes the message of a start that fails (the output file is its stdout and stderr, like under launchd)', (t) => {
  const dir = tmp(t);
  const file = join(dir, LAUNCHD_LOG_NAME);
  writeFileSync(join(dir, 'settings.json'), '{ broken'); // the hub exits at start-up, as in the restart loop
  const old = lines(Math.ceil((LAUNCHD_LOG_MAX_BYTES * 1.2) / 50));
  writeFileSync(file, old);
  const out = openSync(file, 'a');
  let r;
  try {
    r = spawnSync(process.execPath, [MAIN, '--dev', '--port', '0', '--data-dir', dir], { stdio: ['ignore', out, out], timeout: 20_000 });
  } finally {
    closeSync(out);
  }
  assert.equal(r.status, 1, 'the corrupt settings file ends the start');
  const live = readFileSync(file, 'utf8');
  assert.ok(Buffer.byteLength(live) < LAUNCHD_LOG_MAX_BYTES, `live file is ${Buffer.byteLength(live)} bytes`);
  assert.match(live, /본체를 시작하지 못했습니다/, 'the message of the current failing start is in the file');
  assert.ok(live.indexOf('old line ') >= 0 && live.indexOf('old line ') < live.indexOf('본체를 시작하지 못했습니다'), 'after the kept last lines');
  assert.ok(old.endsWith(readFileSync(`${file}.1`, 'utf8')), 'the rest is in .1');
  assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), '{ broken', 'the settings file is untouched');
});

test('main: a launchd.log that cannot be bounded is noted in hub.log (the start still goes on to its own result); a bounded one is not', async (t) => {
  const dir = tmp(t);
  const file = join(dir, LAUNCHD_LOG_NAME);
  writeFileSync(join(dir, 'settings.json'), '{ broken'); // exits at start-up, so the run is short
  writeFileSync(file, lines(Math.ceil((LAUNCHD_LOG_MAX_BYTES * 1.2) / 50)));
  mkdirSync(`${file}.1.tmp`); // the copy to .1 cannot be written: the bound step fails
  const r = spawnSync(process.execPath, [MAIN, '--dev', '--port', '0', '--data-dir', dir], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 20_000 });
  assert.equal(r.status, 1, 'the corrupt settings file ends this start as usual; the bound step did not change that');
  const log = await readLog(join(dir, 'hub.log'));
  const notes = log.filter((l) => l.event === 'launchd_log_unbounded');
  assert.equal(notes.length, 1, 'one line with the reason');
  assert.match(notes[0].message, /EISDIR|directory|EPERM|EACCES/i);
  assert.ok(log.some((l) => l.event === 'start_failed'));

  // the healthy case writes no such line
  const dir2 = tmp(t);
  writeFileSync(join(dir2, 'settings.json'), '{ broken');
  writeFileSync(join(dir2, LAUNCHD_LOG_NAME), lines(Math.ceil((LAUNCHD_LOG_MAX_BYTES * 1.2) / 50)));
  spawnSync(process.execPath, [MAIN, '--dev', '--port', '0', '--data-dir', dir2], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 20_000 });
  const log2 = await readLog(join(dir2, 'hub.log'));
  assert.ok(log2.some((l) => l.event === 'start_failed'));
  assert.ok(!log2.some((l) => l.event === 'launchd_log_unbounded'));
});

test('startHub: the note is written to hub.log and the hub starts', async (t) => {
  const env = await makeHub(t, { start: { launchdLog: { rotated: false, error: 'EACCES: permission denied' } } });
  const notes = (await env.logLines()).filter((l) => l.event === 'launchd_log_unbounded');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].message, 'EACCES: permission denied');
  assert.equal(notes[0].file, 'launchd.log');
  const clean = await makeHub(t, { start: { launchdLog: { rotated: true } } });
  assert.ok(!(await clean.logLines()).some((l) => l.event === 'launchd_log_unbounded'));
});
