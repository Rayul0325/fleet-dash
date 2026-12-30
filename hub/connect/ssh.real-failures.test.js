// The real error texts of ssh (OpenSSH_10.6p1 on macOS, LC_ALL=C, the connection code's own options),
// captured by the live check (T14) and stored under test/fixtures/ssh-failures/, run through the real
// classifySshFailure. Addresses, user names and home folders were replaced before storing.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { classifySshFailure } from './ssh.js';
import { SSH_ERRORS } from '../../test/fixtures/fake-device/index.js';

const dir = new URL('../../test/fixtures/ssh-failures/', import.meta.url);
const load = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(name, dir)), 'utf8'));

describe('real ssh failure texts', () => {
  for (const name of ['timeout.json', 'key-rejected.json', 'host-key-unknown.json', 'host-key-changed.json', 'unresolvable-name.json']) {
    it(`${name}: ssh exits 255 and the classifier reads it as recorded`, () => {
      const f = load(name);
      assert.equal(f.exitStatus, 255);
      assert.equal(f.stdout, '');
      assert.ok(f.stderr.length > 0);
      assert.deepEqual(classifySshFailure(f.stderr), f.expect, f.scenario);
    });
  }

  it('the stored texts carry no real address, no real user name and no home folder', () => {
    for (const name of readdirSync(fileURLToPath(dir)).filter((n) => n.endsWith('.json'))) {
      const text = readFileSync(fileURLToPath(new URL(name, dir)), 'utf8');
      for (const ip of text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? []) assert.equal(ip, '192.0.2.1', `${name}: ${ip}`);
      assert.doesNotMatch(text, /\/Users\/(?!someone\b)/, name);
      assert.doesNotMatch(text, /SHA256:/, name);
    }
  });

  it('a timeout is "unreachable", not an authentication problem, even with the CRLF ssh really prints', () => {
    const f = load('timeout.json');
    assert.match(f.stderr, /\r\n$/);
    assert.deepEqual(classifySshFailure(f.stderr), { status: 'unreachable', reason: null });
  });

  it('the fake device texts and the real ones are judged the same way (the fakes are not more lenient)', () => {
    assert.deepEqual(classifySshFailure(SSH_ERRORS.timeout.replace('%h', 'x')), classifySshFailure(load('timeout.json').stderr));
    assert.deepEqual(classifySshFailure(SSH_ERRORS.key_rejected.replace('%h', 'x')), classifySshFailure(load('key-rejected.json').stderr));
    assert.deepEqual(classifySshFailure(SSH_ERRORS.host_key_unknown.replace(/%h/g, 'x')), classifySshFailure(load('host-key-unknown.json').stderr));
    assert.deepEqual(classifySshFailure(SSH_ERRORS.host_key_changed.replace(/%h/g, 'x')), classifySshFailure(load('host-key-changed.json').stderr));
    assert.deepEqual(classifySshFailure(SSH_ERRORS.resolve.replace('%h', 'x')), classifySshFailure(load('unresolvable-name.json').stderr));
  });
});
