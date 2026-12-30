// The LaunchAgent property list of the hub (spec 10.3). Generated from the real install path and node path,
// never a template with fixed paths. Pure: strings in, text out.

export const DEFAULT_LABEL = 'com.rayul.fleet-dash';
export const DEFAULT_PORT = 4780;

/** The launchd values the spec asks for. */
export const THROTTLE_SECONDS = 10;
export const NICE = 5;

/** @param {string} s */
export function xmlEscape(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** @param {string} s */
export function xmlUnescape(s) {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * A label becomes a file name and a launchctl target: letters, digits, dot, underscore, hyphen only.
 * @param {unknown} label
 * @returns {string}
 * @throws {Error} Korean message
 */
export function checkLabel(label) {
  if (typeof label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(label)) {
    throw new Error(`서비스 이름이 올바르지 않습니다: ${String(label).slice(0, 60)} (영문·숫자·점·밑줄·하이픈만)`);
  }
  return label;
}

/**
 * @param {unknown} port
 * @returns {number}
 * @throws {Error} Korean message
 */
export function checkPort(port) {
  const n = typeof port === 'string' && /^\d{1,5}$/.test(port) ? Number(port) : port;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`포트가 올바르지 않습니다: ${String(port).slice(0, 20)} (1~65535)`);
  }
  return n;
}

/** XML 1.0 cannot carry control characters; no real path has one. @param {string} s @param {string} what */
function checkText(s, what) {
  // eslint-disable-next-line no-control-regex
  if (typeof s !== 'string' || s === '' || /[\u0000-\u001f\u007f]/.test(s)) throw new Error(`${what} 에 쓸 수 없는 문자가 있습니다.`);
  return s;
}

/** @param {string} s */
const str = (s) => `<string>${xmlEscape(s)}</string>`;

/**
 * @typedef {object} PlistSpec
 * @property {string} label
 * @property {string} nodePath  absolute
 * @property {string} repoRoot  absolute; the hub is `<repoRoot>/hub/main.js` and the working folder
 * @property {number} port
 * @property {string[]} [hubArgs]  extra hub arguments (never `--port`)
 * @property {string} logFile  absolute; launchd's stdout and stderr go here
 * @property {string} [path]  value of the PATH variable of the service
 */

/**
 * @param {PlistSpec} spec
 * @returns {string}
 */
export function renderPlist(spec) {
  const label = checkLabel(spec.label);
  const port = checkPort(spec.port);
  const hubArgs = spec.hubArgs ?? [];
  if (hubArgs.some((a) => a === '--port' || a.startsWith('--port='))) throw new Error('--port 는 hubArgs 로 줄 수 없습니다.');
  for (const [v, what] of /** @type {const} */ ([[spec.nodePath, 'node 경로'], [spec.repoRoot, '설치 폴더'], [spec.logFile, '로그 파일'], ...hubArgs.map((a) => [a, '본체 옵션'])])) {
    checkText(/** @type {string} */ (v), what);
  }
  const pathValue = spec.path ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const programArguments = [spec.nodePath, `${spec.repoRoot}/hub/main.js`, '--port', String(port), ...hubArgs];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>\n  ${str(label)}`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArguments.map((a) => `    ${str(a)}`),
    '  </array>',
    `  <key>WorkingDirectory</key>\n  ${str(spec.repoRoot)}`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    `    <key>PATH</key>\n    ${str(pathValue)}`,
    '  </dict>',
    '  <key>RunAtLoad</key>\n  <true/>',
    '  <key>KeepAlive</key>\n  <true/>',
    `  <key>ThrottleInterval</key>\n  <integer>${THROTTLE_SECONDS}</integer>`,
    '  <key>ProcessType</key>\n  <string>Background</string>',
    `  <key>Nice</key>\n  <integer>${NICE}</integer>`,
    `  <key>StandardOutPath</key>\n  ${str(spec.logFile)}`,
    `  <key>StandardErrorPath</key>\n  ${str(spec.logFile)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Read back what `renderPlist` wrote: the program arguments, the working folder and the log file.
 * @param {string} text
 * @returns {{label: string, nodePath: string, mainJs: string, port: number|null, hubArgs: string[], repoRoot: string, logFile: string}|null}
 *   null when the text is not one of ours
 */
export function parsePlist(text) {
  const grab = (/** @type {string} */ key) => {
    const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text);
    return m ? xmlUnescape(m[1]) : null;
  };
  const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  const label = grab('Label');
  const repoRoot = grab('WorkingDirectory');
  const logFile = grab('StandardOutPath');
  if (!arr || label === null || repoRoot === null || logFile === null) return null;
  const items = [...arr[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => xmlUnescape(m[1]));
  if (items.length < 4 || items[2] !== '--port') return null;
  const port = /^\d{1,5}$/.test(items[3]) ? Number(items[3]) : null;
  return { label, nodePath: items[0], mainJs: items[1], port, hubArgs: items.slice(4), repoRoot, logFile };
}
