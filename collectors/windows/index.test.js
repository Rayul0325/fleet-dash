import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, basename } from 'node:path';
import {
  scriptPath,
  scriptEndMarker,
  bootstrapSource,
  scriptWaitMs,
  encodeCommand,
  remoteCommand,
  readScript,
  stdinPayload,
} from './index.js';

const SMALL_LIMIT = 8191; // cmd.exe command line limit (spec 4.1)

test('scriptPath is the absolute path of an existing collect.ps1', () => {
  assert.ok(isAbsolute(scriptPath));
  assert.equal(basename(scriptPath), 'collect.ps1');
  assert.ok(existsSync(scriptPath));
});

test('remoteCommand is a frozen argument array: powershell, flags, one encoded payload', () => {
  assert.ok(Array.isArray(remoteCommand));
  assert.ok(Object.isFrozen(remoteCommand));
  assert.deepEqual(remoteCommand.slice(0, 4), ['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(remoteCommand.length, 5);
  for (const el of remoteCommand) assert.equal(typeof el, 'string');
});

test('the encoded payload decodes (UTF-16LE base64) to exactly the bootstrap source', () => {
  const payload = remoteCommand[4];
  const decoded = Buffer.from(payload, 'base64').toString('utf16le');
  assert.equal(decoded, bootstrapSource);
  assert.equal(encodeCommand(decoded), payload);
});

test('the bootstrap sets UTF-8 output, reads standard input up to the marker, and runs it', () => {
  assert.match(bootstrapSource, /\[Console\]::OutputEncoding=New-Object System\.Text\.UTF8Encoding\(\$false\)/);
  assert.match(bootstrapSource, /StreamReader\(\[Console\]::OpenStandardInput\(\)\)/);
  assert.ok(bootstrapSource.includes(`'${scriptEndMarker}'`));
  assert.match(bootstrapSource, /Invoke-Expression \$sb\.ToString\(\)/);
  // It must not touch the disk.
  assert.doesNotMatch(bootstrapSource, /Set-Content|Out-File|Add-Content|New-Item|WriteAll|Start-Transcript/);
});

test('a script that never arrives ends the process: every read has the same overall deadline', () => {
  // [Console]::In has no read that can time out; one blocking read there leaves a process behind for days.
  assert.doesNotMatch(bootstrapSource, /\[Console\]::In\b|\.ReadLine\(\)/);
  assert.ok(bootstrapSource.includes(
    `if(-not $rt.Wait([int][Math]::Max(0,${scriptWaitMs}-$sw.ElapsedMilliseconds))){[Environment]::Exit(3)}`,
  ));
  // The clock starts once, before the loop: a slow trickle of lines cannot extend the wait.
  assert.ok(bootstrapSource.indexOf('Stopwatch]::StartNew()') < bootstrapSource.indexOf('while($true)'));
  assert.equal(bootstrapSource.split('StartNew').length, 2);
  // Longer than the hub's own wait for the first line (30 s), so a wanted session is never ended here.
  assert.ok(scriptWaitMs > 30_000 && scriptWaitMs <= 120_000);
});

test('the whole remote command line stays far below the cmd.exe limit', () => {
  const line = remoteCommand.join(' ');
  assert.ok(line.length < SMALL_LIMIT / 4, `command line is ${line.length} characters`);
});

test('no element contains a character cmd.exe treats specially (quotes, & | < > ^ % ! ( ) , ; space)', () => {
  const special = /["&|<>^%!(),;'`$\s]/;
  for (const el of remoteCommand) assert.doesNotMatch(el, special, `element ${el.slice(0, 30)} has a special character`);
  assert.match(remoteCommand[4], /^[A-Za-z0-9+/]+={0,2}$/);
  // The payload itself must not be what cmd would split: no spaces anywhere in the full line either.
  assert.equal(remoteCommand.join(' ').split(' ').length, 5);
});

test('stdinPayload is the script, normalised to LF, then the marker line', () => {
  const script = readScript();
  const payload = stdinPayload();
  assert.ok(payload.startsWith(script.replace(/\r\n/g, '\n')));
  assert.ok(payload.endsWith(`\n${scriptEndMarker}\n`));
  assert.equal(payload.split('\n').filter((l) => l === scriptEndMarker).length, 1);
  assert.equal(stdinPayload('abc'), `abc\n${scriptEndMarker}\n`);
  assert.equal(stdinPayload('abc\r\ndef\r\n'), `abc\ndef\n${scriptEndMarker}\n`);
});

test('the script itself never contains the marker line (it would cut the script short)', () => {
  const lines = readFileSync(scriptPath, 'utf8').split(/\r?\n/);
  assert.ok(!lines.includes(scriptEndMarker));
});
