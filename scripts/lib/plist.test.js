import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NICE, THROTTLE_SECONDS, checkLabel, checkPort, parsePlist, renderPlist, xmlEscape, xmlUnescape } from './plist.js';

const base = {
  label: 'com.rayul.fleet-dash',
  nodePath: '/Users/example/.nodejs/bin/node',
  repoRoot: '/Users/example/services/fleet-dash',
  port: 4780,
  logFile: '/Users/example/services/fleet-dash/data/launchd.log',
};

/** The keys of the top-level dictionary, in order. @param {string} text */
const topKeys = (text) => [...text.matchAll(/^ {2}<key>([A-Za-z]+)<\/key>/gm)].map((m) => m[1]);

test('plist: exactly the keys the spec needs, with the spec values', () => {
  const text = renderPlist(base);
  assert.deepEqual(topKeys(text), [
    'Label', 'ProgramArguments', 'WorkingDirectory', 'EnvironmentVariables', 'RunAtLoad', 'KeepAlive',
    'ThrottleInterval', 'ProcessType', 'Nice', 'StandardOutPath', 'StandardErrorPath',
  ]);
  const parsed = parsePlist(text);
  assert.deepEqual(parsed, {
    label: 'com.rayul.fleet-dash',
    nodePath: base.nodePath,
    mainJs: '/Users/example/services/fleet-dash/hub/main.js',
    port: 4780,
    hubArgs: [],
    repoRoot: base.repoRoot,
    logFile: base.logFile,
  });
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/, 'restarts after any exit');
  assert.match(text, new RegExp(`<key>ThrottleInterval</key>\\s*<integer>${THROTTLE_SECONDS}</integer>`));
  assert.equal(THROTTLE_SECONDS, 10);
  assert.match(text, /<key>ProcessType<\/key>\s*<string>Background<\/string>/);
  assert.match(text, new RegExp(`<key>Nice</key>\\s*<integer>${NICE}</integer>`));
  assert.equal(NICE, 5);
  assert.match(text, /<key>StandardOutPath<\/key>\s*<string>[^<]*launchd\.log<\/string>/);
  assert.match(text, /<key>StandardErrorPath<\/key>\s*<string>[^<]*launchd\.log<\/string>/);
});

test('plist: program arguments are node, hub/main.js, --port N, then the extra arguments', () => {
  const text = renderPlist({ ...base, hubArgs: ['--dev', '--data-dir', '/tmp/x y'] });
  const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? '';
  const items = [...arr.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  assert.deepEqual(items, [base.nodePath, `${base.repoRoot}/hub/main.js`, '--port', '4780', '--dev', '--data-dir', '/tmp/x y']);
});

test('plist: paths with spaces and ampersands are XML-escaped and read back unchanged', () => {
  const spec = {
    ...base,
    nodePath: '/Users/a & b/node <v22>/bin/node',
    repoRoot: "/Users/a & b/my \"apps\"/fleet's dash",
    logFile: "/Users/a & b/my \"apps\"/fleet's dash/data/launchd.log",
    hubArgs: ['--data-dir', '/tmp/x&y z'],
  };
  const text = renderPlist(spec);
  assert.ok(!/a & b/.test(text), 'no raw ampersand next to a space');
  assert.match(text, /a &amp; b/);
  assert.match(text, /&lt;v22&gt;/);
  assert.match(text, /&quot;apps&quot;/);
  assert.match(text, /fleet&apos;s dash/);
  const parsed = parsePlist(text);
  assert.equal(parsed?.nodePath, spec.nodePath);
  assert.equal(parsed?.repoRoot, spec.repoRoot);
  assert.equal(parsed?.logFile, spec.logFile);
  assert.deepEqual(parsed?.hubArgs, spec.hubArgs);
  assert.equal(xmlUnescape(xmlEscape('<&>"\'')), '<&>"\'');
});

test('plist: label, port, control characters and --port in hub arguments are refused', () => {
  assert.throws(() => checkLabel('bad label'), /서비스 이름/);
  assert.throws(() => checkLabel('../evil'), /서비스 이름/);
  assert.throws(() => checkLabel(''), /서비스 이름/);
  assert.equal(checkLabel('com.rayul.fleet-dash-selftest-1'), 'com.rayul.fleet-dash-selftest-1');
  assert.throws(() => checkPort('0'), /포트/);
  assert.throws(() => checkPort('70000'), /포트/);
  assert.throws(() => checkPort('47x'), /포트/);
  assert.equal(checkPort('4780'), 4780);
  assert.throws(() => renderPlist({ ...base, repoRoot: '/tmp/a\nb' }), /쓸 수 없는 문자/);
  assert.throws(() => renderPlist({ ...base, hubArgs: ['--port', '1'] }), /--port/);
  assert.throws(() => renderPlist({ ...base, hubArgs: ['--port=1'] }), /--port/);
});

test('plist: text that is not ours is not read', () => {
  assert.equal(parsePlist('<plist></plist>'), null);
  assert.equal(parsePlist(''), null);
});
