// Static files: safe path resolution, content types, revalidation, security headers, placeholder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentTypeOf, safeSegments, PLACEHOLDER_TEXT } from './static.js';
import { call, makeHub } from './testkit.js';

const SECRET = 'TOP-SECRET-OUTSIDE-THE-WEB-FOLDER';

/** a web folder with files, and a secret file next to (outside) it */
function makeWeb(t) {
  const base = mkdtempSync(join(tmpdir(), 'fd-web-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'web');
  mkdirSync(join(root, 'sub'), { recursive: true });
  mkdirSync(join(root, 'vendor', 'lib'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>대시보드</title><script src="/app.js"></script>');
  writeFileSync(join(root, 'app.js'), 'console.log("hi");');
  writeFileSync(join(root, 'style.css'), 'body{}');
  writeFileSync(join(root, 'data.json'), '{"a":1}');
  writeFileSync(join(root, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  writeFileSync(join(root, 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32, 9, 9]));
  writeFileSync(join(root, 'readme.bin'), 'x');
  writeFileSync(join(root, 'sub', 'index.html'), '<p>sub</p>');
  writeFileSync(join(root, 'vendor', 'lib', 'lib.min.js'), '/* lib */');
  writeFileSync(join(root, '.hidden'), 'hidden');
  writeFileSync(join(base, 'secret.txt'), SECRET);
  symlinkSync(join(base, 'secret.txt'), join(root, 'link.txt'));
  symlinkSync(base, join(root, 'dirlink'));
  return root;
}

test('safeSegments: dot segments, hidden files, separators and bad encodings are refused', () => {
  assert.deepEqual(safeSegments('/'), []);
  assert.deepEqual(safeSegments('/a/b.js'), ['a', 'b.js']);
  assert.deepEqual(safeSegments('//a///b'), ['a', 'b']);
  assert.deepEqual(safeSegments('/%ED%95%9C%EA%B8%80.txt'), ['한글.txt']);
  for (const bad of ['/..', '/../x', '/a/../x', '/%2e%2e/x', '/%2e%2e%2fx', '/..%2fx', '/a%2f..%2fx', '/%5cx', '/a%5c..%5cx', '/%00', '/a%00b', '/.hidden', '/a/.git/config', '/%zz', '/%E0%A4%A']) {
    assert.equal(safeSegments(bad), null, bad);
  }
});

test('contentTypeOf: html, css, js, json, svg, png and woff2 have the right type', () => {
  assert.equal(contentTypeOf('a.html'), 'text/html; charset=utf-8');
  assert.equal(contentTypeOf('a.css'), 'text/css; charset=utf-8');
  assert.equal(contentTypeOf('a.js'), 'text/javascript; charset=utf-8');
  assert.equal(contentTypeOf('a.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(contentTypeOf('a.json'), 'application/json; charset=utf-8');
  assert.equal(contentTypeOf('a.svg'), 'image/svg+xml');
  assert.equal(contentTypeOf('a.png'), 'image/png');
  assert.equal(contentTypeOf('a.woff2'), 'font/woff2');
  assert.equal(contentTypeOf('A.PNG'), 'image/png');
  assert.equal(contentTypeOf('a.unknown'), 'application/octet-stream');
});

test('static files are served with their content types, no-cache revalidation and strict security headers', async (t) => {
  const env = await makeHub(t, { start: { webRoot: makeWeb(t) } });
  const expectations = {
    '/': ['text/html; charset=utf-8', '<title>대시보드</title>'],
    '/index.html': ['text/html; charset=utf-8', '<title>대시보드</title>'],
    '/app.js': ['text/javascript; charset=utf-8', 'console.log'],
    '/style.css': ['text/css; charset=utf-8', 'body{}'],
    '/data.json': ['application/json; charset=utf-8', '{"a":1}'],
    '/logo.svg': ['image/svg+xml', '<svg'],
    '/pic.png': ['image/png', null],
    '/font.woff2': ['font/woff2', null],
    '/sub/': ['text/html; charset=utf-8', '<p>sub</p>'],
    '/sub': ['text/html; charset=utf-8', '<p>sub</p>'],
    '/vendor/lib/lib.min.js': ['text/javascript; charset=utf-8', '/* lib */'],
    '/readme.bin': ['application/octet-stream', 'x'],
    '/app.js?v=3': ['text/javascript; charset=utf-8', 'console.log'],
  };
  for (const [path, [type, content]] of Object.entries(expectations)) {
    const r = await call(env, { path });
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['content-type'], type, path);
    if (content) assert.ok(r.text.includes(content), path);
    assert.equal(r.headers['cache-control'], 'no-cache', `${path}: always revalidate`);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', path);
    assert.ok(r.headers.etag, `${path}: etag`);
  }
  // the policy: same-origin scripts, styles, images, fonts and connections only
  const r = await call(env, { path: '/' });
  const csp = r.headers['content-security-policy'];
  for (const part of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "font-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"]) assert.ok(csp.includes(part), part);
  assert.ok(!/unsafe-inline|unsafe-eval|https?:|\*/.test(csp), 'no inline code, no external host, no wildcard');
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  // the same headers on API answers and errors
  for (const path of ['/api/state', '/api/nothing', '/nothing-here']) {
    const x = await call(env, { path });
    assert.equal(x.headers['content-security-policy'], csp, path);
    assert.equal(x.headers['x-content-type-options'], 'nosniff', path);
  }
});

test('a browser that already has the file gets 304; HEAD has no body; other methods are refused', async (t) => {
  const env = await makeHub(t, { start: { webRoot: makeWeb(t) } });
  const first = await call(env, { path: '/app.js' });
  const again = await call(env, { path: '/app.js', headers: { 'if-none-match': first.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.text, '');
  const changed = await call(env, { path: '/app.js', headers: { 'if-none-match': 'W/"other"' } });
  assert.equal(changed.status, 200);
  const head = await call(env, { method: 'HEAD', path: '/app.js' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal(head.headers['content-type'], 'text/javascript; charset=utf-8');
  const post = await call(env, { method: 'POST', path: '/app.js', body: {} });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
});

test('path traversal: nothing outside the web folder is ever served', async (t) => {
  const env = await makeHub(t, { start: { webRoot: makeWeb(t) } });
  const attempts = [
    '/../secret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt', '/..%2fsecret.txt', '/sub/..%2f..%2fsecret.txt',
    '/sub/../../secret.txt', '/%5c..%5csecret.txt', '/..%5csecret.txt', '/....//secret.txt', '//secret.txt', '/./../secret.txt',
    '/%2e%2e%5csecret.txt', '/sub/%2e%2e/%2e%2e/secret.txt', '/%252e%252e/secret.txt', '/..;/secret.txt', '/\u0000/../secret.txt',
    '/etc/passwd', '//etc/passwd', '/%2fetc%2fpasswd', '/C:/Windows/win.ini', '/%00', '/.hidden', '/sub/.hidden', '/%zz',
    '/link.txt', '/dirlink/secret.txt', '/dirlink/', '/dirlink',
  ];
  for (const path of attempts) {
    let r;
    try {
      r = await call(env, { path: path.replace('\u0000', '%00') });
    } catch (error) {
      assert.match(String(error.code ?? error.message), /ECONNRESET|HPE|Parse|socket/i, `${path}: the server may close a nonsense request`);
      continue;
    }
    assert.ok(!r.text.includes(SECRET), `${path} leaked the secret`);
    assert.ok(!r.text.includes('root:'), `${path} leaked a system file`);
    assert.notEqual(r.text, 'hidden', path);
    assert.ok([400, 404].includes(r.status), `${path} -> ${r.status}`);
  }
  // an absolute-form request line (what a proxy sends) cannot reach outside either
  const abs = await call(env, { path: 'http://example.com/../../secret.txt' });
  assert.ok(!abs.text.includes(SECRET));
  assert.equal(abs.status, 400, 'only origin-form request targets are accepted');
  assert.equal(abs.json.error.code, 'bad_request');
  // the real file is still served
  assert.equal((await call(env, { path: '/app.js' })).status, 200);
});

test('a missing index.html gives a plain Korean placeholder, and the API still works', async (t) => {
  const empty = mkdtempSync(join(tmpdir(), 'fd-web-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const env = await makeHub(t, { start: { webRoot: empty } });
  for (const path of ['/', '/index.html']) {
    const r = await call(env, { path });
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(r.text, PLACEHOLDER_TEXT);
    assert.match(r.text, /화면/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal((await call(env, { path: '/other.js' })).status, 404);
  assert.equal((await call(env, { path: '/api/state' })).status, 200);
  // a web folder that does not exist at all behaves the same
  const env2 = await makeHub(t, { start: { webRoot: join(empty, 'nope') } });
  const r2 = await call(env2, { path: '/' });
  assert.equal(r2.text, PLACEHOLDER_TEXT);
});

test('the default web folder is the repository web/ folder (only vendor/ exists there for now)', async (t) => {
  const env = await makeHub(t);
  const root = await call(env, { path: '/' });
  assert.equal(root.status, 200);
  const lib = await call(env, { path: '/vendor/uplot/uPlot.min.css' });
  assert.equal(lib.status, 200);
  assert.equal(lib.headers['content-type'], 'text/css; charset=utf-8');
});
