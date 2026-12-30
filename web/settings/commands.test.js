import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settingNames } from '../../hub/contract.js';
import { DEFAULT_PORT, hostKeyCommand, loopbackAddress, readOnlyGuidance } from './commands.js';

test('the loopback address comes from the state urls, loopback first, else the default port', () => {
  assert.deepEqual(loopbackAddress(['http://127.0.0.1:51234/', 'http://100.64.0.9:51234/']), { url: 'http://127.0.0.1:51234/', port: 51234 });
  assert.deepEqual(loopbackAddress(['http://100.64.0.9:4780/', 'http://localhost:4999/']), { url: 'http://127.0.0.1:4999/', port: 4999 });
  assert.deepEqual(loopbackAddress([]), { url: `http://127.0.0.1:${DEFAULT_PORT}/`, port: DEFAULT_PORT });
  assert.deepEqual(loopbackAddress(undefined), { url: `http://127.0.0.1:${DEFAULT_PORT}/`, port: DEFAULT_PORT });
  assert.deepEqual(loopbackAddress(['not a url', 5, null]), { url: `http://127.0.0.1:${DEFAULT_PORT}/`, port: DEFAULT_PORT });
});

test('the guidance offers opening the screen on the Mac Studio and the commands of spec 10.2', () => {
  const g = readOnlyGuidance({ urls: ['http://127.0.0.1:4780/', 'http://100.64.0.9:4780/'] });
  const ids = g.options.map((o) => o.id);
  assert.ok(ids.includes('open-on-hub'));
  assert.ok(ids.includes('commands'));
  assert.match(g.headline, /보기만/);
  assert.match(g.reason, /맥 스튜디오/);
  const open = g.options.find((o) => o.id === 'open-on-hub');
  assert.deepEqual(open.lines.map((l) => l.text), ['http://127.0.0.1:4780/']);
});

test('every fleet-dash line is a command of spec 10.2 with a setting name the hub accepts', () => {
  const g = readOnlyGuidance({});
  const lines = g.options.flatMap((o) => o.lines.map((l) => l.text)).filter((t) => t.startsWith('fleet-dash'));
  assert.ok(lines.length >= 4);
  const names = settingNames();
  for (const line of lines) {
    const device = /^fleet-dash device (add|remove) <[^>]+>$/.exec(line);
    const set = /^fleet-dash settings set (\S+) (\S+)$/.exec(line);
    assert.ok(device || set, `unknown command shape: ${line}`);
    if (set) {
      assert.ok(names.includes(set[1]), `${set[1]} is not a setting name`);
      assert.match(set[2], /^\d+$/);
    }
  }
  assert.ok(lines.some((l) => l.startsWith('fleet-dash device add')));
  assert.ok(lines.some((l) => l.startsWith('fleet-dash device remove')));
  assert.ok(lines.some((l) => l.startsWith('fleet-dash settings set retentionDays')));
});

test('the note about shrinking the retention mentions --yes; the tunnel uses the real port', () => {
  const g = readOnlyGuidance({ urls: ['http://127.0.0.1:5555/'] });
  assert.ok(g.options.find((o) => o.id === 'commands').notes.some((n) => n.includes('--yes')));
  const tunnel = g.options.find((o) => o.id === 'tunnel');
  assert.equal(tunnel.lines[0].text, 'ssh -L 5555:127.0.0.1:5555 <맥 스튜디오 접속 이름>');
});

test('the host key command is the plain ssh call of the device name', () => {
  assert.equal(hostKeyCommand('win1'), 'ssh win1');
});

test('nothing in the guidance carries markup or an external address', () => {
  const g = readOnlyGuidance({ urls: ['http://100.64.0.9:4780/'] });
  const all = JSON.stringify(g);
  assert.doesNotMatch(all, /<(script|img|a |div)/i);
  assert.doesNotMatch(all, /https?:\/\/(?!127\.0\.0\.1)/);
});
