import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeHostNames, readSshHostNames } from './sshconfig.js';

// All tests use temporary files; the real ~/.ssh/config is never read.
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fd-sshconf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sshDir = join(dir, '.ssh');
  mkdirSync(sshDir, { recursive: true });
  return {
    dir,
    sshDir,
    file: join(sshDir, 'config'),
    write: (rel, text) => {
      const p = join(sshDir, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text);
      return p;
    },
  };
}

describe('readSshHostNames (spec 3.3)', () => {
  it('returns wildcard-free Host names in file order', (t) => {
    const s = sandbox(t);
    s.write('config', [
      '# my machines',
      'Host m01',
      '  HostName 100.1.1.1',
      'Host m02 m03',
      '  User someone',
      'host win1',
      'Host=win3',
      '',
    ].join('\n'));
    assert.deepEqual(readSshHostNames({ file: s.file }), ['m01', 'm02', 'm03', 'win1', 'win3']);
  });

  it('leaves out patterns with *, ? or !, also when mixed into a list', (t) => {
    const s = sandbox(t);
    s.write('config', [
      'Host *',
      '  ServerAliveInterval 60',
      'Host dev-*',
      'Host box? ok-one',
      'Host !bad good',
      'Host *.example.com real-host',
      'Host a?b',
    ].join('\n'));
    assert.deepEqual(readSshHostNames({ file: s.file }), ['ok-one', 'good', 'real-host']);
  });

  it('follows Include directives (relative to the .ssh folder, globs, nested) and survives a loop', (t) => {
    const s = sandbox(t);
    s.write('config', ['Include conf.d/*.conf', 'Include extra', 'Host top'].join('\n'));
    s.write('conf.d/a.conf', 'Host from-a\nInclude extra\n');
    s.write('conf.d/b.conf', 'Host from-b\n');
    s.write('conf.d/ignored.txt', 'Host not-included\n');
    s.write('extra', 'Host extra-host\nInclude config\n'); // loops back to the main file
    assert.deepEqual(readSshHostNames({ file: s.file }).sort(), ['extra-host', 'from-a', 'from-b', 'top']);
  });

  it('accepts an absolute Include path and a ~ path', (t) => {
    const s = sandbox(t);
    const abs = s.write('abs-target', 'Host abs-host\n');
    s.write('config', [`Include ${abs}`, 'Include ~/.ssh/home-target'].join('\n'));
    s.write('home-target', 'Host home-host\n');
    assert.deepEqual(readSshHostNames({ file: s.file, home: s.dir }).sort(), ['abs-host', 'home-host']);
  });

  it('ignores Match blocks, comments, quoted junk and names that cannot be device ids', (t) => {
    const s = sandbox(t);
    s.write('config', [
      'Match host foo exec "true"',
      '  User x',
      'Host "quoted-name" -dash under_score ok.name',
      'Host name;with;semicolon',
      '# Host commented',
      'Host good # trailing comment',
    ].join('\n'));
    const names = readSshHostNames({ file: s.file });
    assert.ok(names.includes('quoted-name'));
    assert.ok(names.includes('ok.name'));
    assert.ok(names.includes('good'));
    assert.ok(!names.includes('-dash'), 'an id cannot start with a dash');
    assert.ok(!names.includes('commented'));
    assert.ok(!names.some((n) => n.includes(';')));
    assert.ok(!names.includes('foo'));
  });

  it('a missing or unreadable file gives an empty list, never an exception', (t) => {
    const s = sandbox(t);
    assert.deepEqual(readSshHostNames({ file: join(s.sshDir, 'nope') }), []);
    assert.deepEqual(readSshHostNames({ file: s.sshDir }), [], 'a directory is not a config file');
  });

  it('has no duplicates', (t) => {
    const s = sandbox(t);
    s.write('config', 'Host a\nHost a b\n');
    assert.deepEqual(readSshHostNames({ file: s.file }), ['a', 'b']);
  });

  it('defaults to the user configuration file under the given home (never read in this test)', (t) => {
    const s = sandbox(t);
    s.write('config', 'Host via-home\n');
    assert.deepEqual(readSshHostNames({ home: s.dir }), ['via-home']);
  });
});

describe('makeHostNames', () => {
  it('returns a synchronous function that re-reads the file on every call', (t) => {
    const s = sandbox(t);
    s.write('config', 'Host one\n');
    const hostNames = makeHostNames({ file: s.file });
    const first = hostNames();
    assert.ok(Array.isArray(first), 'a plain array, not a promise (the config module requires it)');
    assert.deepEqual(first, ['one']);
    s.write('config', 'Host one two\n');
    assert.deepEqual(hostNames(), ['one', 'two']);
  });
});
