// Static files of the screen (`web/`), served safely.
//
//  * The URL path is decoded once and split into segments; a segment that is `..`, hidden (starts
//    with a dot), or contains a NUL, a backslash or (after decoding) a slash separator never reaches
//    the file system. The resolved file must also lie inside the real path of the folder, so a
//    symbolic link cannot lead out.
//  * Files are sent with `Cache-Control: no-cache` plus an ETag, so a browser re-checks every time
//    and picks up an updated screen at once (a 304 costs next to nothing).
//  * A missing `index.html` gives a short plain Korean placeholder instead of an error.

import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';

const TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
});

export const PLACEHOLDER_TEXT = '화면 파일(web/index.html)이 아직 없습니다. 본체는 정상적으로 켜져 있습니다. /api/state 에서 상태를 볼 수 있습니다.\n';

/** @param {string} file @returns {string} */
export function contentTypeOf(file) {
  return TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Turn a URL pathname into safe path segments.
 * @param {string} pathname the part of the URL before `?`, still percent-encoded
 * @returns {string[]|null} the segments (`[]` for `/`), or null when the path is not allowed
 */
export function safeSegments(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const out = [];
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..' || seg.startsWith('.')) return null;
    out.push(seg);
  }
  return out;
}

/**
 * @typedef {object} StaticServer
 * @property {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, pathname: string, headers: Record<string,string>) => Promise<void>} serve
 */

/**
 * @param {string} root the folder to serve (default `web/` of the repository)
 * @returns {StaticServer}
 */
export function createStaticServer(root) {
  /** @type {Promise<string|null>|null} */
  let realRoot = null;
  const rootReal = () => {
    realRoot ??= realpath(root).catch(() => null);
    return realRoot;
  };

  /** @param {import('node:http').ServerResponse} res @param {number} status @param {string} text @param {Record<string,string>} headers */
  function plain(res, status, text, headers) {
    const buf = Buffer.from(text, 'utf8');
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-cache', ...headers });
    res.end(buf);
  }

  /**
   * Find the file for a path, or null. Directories answer with their index.html.
   * @param {string[]} segments
   * @returns {Promise<{file: string, stats: import('node:fs').Stats}|null>}
   */
  async function locate(segments) {
    const base = await rootReal();
    if (base === null) return null;
    let file = join(base, ...segments);
    let real;
    try {
      real = await realpath(file);
    } catch {
      return null;
    }
    if (real !== base && !real.startsWith(base + sep)) return null;
    let stats = await stat(real).catch(() => null);
    if (stats === null) return null;
    if (stats.isDirectory()) {
      file = join(real, 'index.html');
      real = await realpath(file).catch(() => null);
      if (real === null || (real !== base && !real.startsWith(base + sep))) return null;
      stats = await stat(real).catch(() => null);
      if (stats === null || !stats.isFile()) return null;
      return { file: real, stats };
    }
    return stats.isFile() ? { file: real, stats } : null;
  }

  return {
    async serve(req, res, pathname, headers) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        plain(res, 405, '이 주소는 읽기만 할 수 있습니다.\n', { ...headers, Allow: 'GET, HEAD' });
        return;
      }
      const segments = safeSegments(pathname);
      if (segments === null) {
        plain(res, 404, '찾을 수 없습니다.\n', headers);
        return;
      }
      const found = await locate(segments);
      if (found === null) {
        const wantsIndex = segments.length === 0 || (segments.length === 1 && segments[0] === 'index.html');
        if (wantsIndex) plain(res, 200, PLACEHOLDER_TEXT, headers);
        else plain(res, 404, '찾을 수 없습니다.\n', headers);
        return;
      }
      const etag = `W/"${found.stats.size.toString(16)}-${Math.floor(found.stats.mtimeMs).toString(16)}"`;
      const common = {
        'Content-Type': contentTypeOf(found.file),
        'Cache-Control': 'no-cache',
        ETag: etag,
        'Last-Modified': found.stats.mtime.toUTCString(),
        ...headers,
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, common);
        res.end();
        return;
      }
      res.writeHead(200, { ...common, 'Content-Length': found.stats.size });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(found.file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    },
  };
}
