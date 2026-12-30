import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseArgs as hubParseArgs, resolveDataDir } from '../../hub/main.js';
import { dataDirFor, parseHubArgs, splitWords } from './hub-args.js';

const ROOT = join(import.meta.dirname, '..', '..');

test('splitWords: whitespace splits, quotes keep spaces, unclosed quote is an error', () => {
  assert.deepEqual(splitWords('--dev   --data-dir "/tmp/a b"'), ['--dev', '--data-dir', '/tmp/a b']);
  assert.deepEqual(splitWords("--data-dir '/tmp/x y' --self m02"), ['--data-dir', '/tmp/x y', '--self', 'm02']);
  assert.deepEqual(splitWords(''), []);
  assert.deepEqual(splitWords('a "" b'), ['a', '', 'b']);
  assert.throws(() => splitWords('--data-dir "/tmp'), /따옴표/);
});

test('parseHubArgs: only --dev, --data-dir, --self; --port and anything else are refused', () => {
  const p = parseHubArgs('--dev --data-dir /tmp/x --self m02');
  assert.equal(p.dev, true);
  assert.equal(p.dataDir, '/tmp/x');
  assert.equal(p.self, 'm02');
  assert.deepEqual(p.args, ['--dev', '--data-dir', '/tmp/x', '--self', 'm02']);
  assert.deepEqual(parseHubArgs('--data-dir=/tmp/y').dataDir, '/tmp/y');
  assert.deepEqual(parseHubArgs(undefined).args, []);
  assert.throws(() => parseHubArgs('--port 1'), /FLEET_DASH_PORT/);
  assert.throws(() => parseHubArgs('--nope'), /쓸 수 없는/);
  assert.throws(() => parseHubArgs('--data-dir'), /값이 필요/);
  assert.throws(() => parseHubArgs('--self "bad id"'), /기기 이름/);
});

test('parseHubArgs and dataDirFor agree with the hub itself (hub/main.js parseArgs and resolveDataDir)', () => {
  for (const line of ['', '--dev', '--data-dir /tmp/fd-a', '--dev --data-dir /tmp/fd-b --self m03', '--self win1']) {
    const mine = parseHubArgs(line);
    const theirs = hubParseArgs(mine.args);
    assert.equal(mine.dev, theirs.dev, line);
    assert.equal(mine.dataDir, theirs.dataDir, line);
    assert.equal(mine.self, theirs.selfDeviceId, line);
    assert.equal(dataDirFor(mine, ROOT), resolveDataDir({ dev: theirs.dev, dataDir: theirs.dataDir }), line);
  }
});
