// Text helpers for the command-line tool: stripping of control characters, display width
// (Korean characters take two terminal columns), aligned tables, times in plain Korean.
// No dependencies; everything here is a pure function.

// Terminal escape sequences, longest forms first:
//   OSC  ESC ] ... (BEL | ESC \)      DCS/PM/APC/SOS  ESC P|^|_|X ... ST
//   CSI  ESC [ params intermediates final     (also the 8-bit C1 form U+009B)
//   other escapes  ESC, optional intermediates, one final byte (ESC c = terminal reset)
const OSC_RE = /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g;
const STRING_RE = /(?:\u001b[P^_X]|[\u0090\u009e\u009f\u0098])[^\u001b\u009c]*(?:\u001b\\|\u009c)?/g;
const CSI_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?/g;
const ESC2_RE = /\u001b[ -\/]*[0-~]/g;
// Whitespace-like control characters become one space; every other control character is dropped.
const SPACE_CTRL_RE = /[\t\n\r\u000b\u000c\u0085\u2028\u2029]+/g;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
// Bidirectional overrides/isolates can make text read back to front on screen.
const BIDI_RE = /[؜‎‏‪-‮⁦-⁩]/g;

/**
 * Make a string that came from the hub (or the command line) safe to print on a terminal:
 * terminal escape sequences are removed completely, other control characters are dropped
 * (tabs and line breaks become one space), and bidirectional overrides are dropped.
 * @param {unknown} value
 * @returns {string}
 */
export function clean(value) {
  const s = typeof value === 'string' ? value : String(value ?? '');
  return s
    .replace(OSC_RE, '')
    .replace(STRING_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC2_RE, '')
    .replace(SPACE_CTRL_RE, ' ')
    .replace(CTRL_RE, '')
    .replace(BIDI_RE, '');
}

// East Asian wide / fullwidth code points (two columns), as inclusive [from, to] pairs.
// An approximation of the Unicode EastAsianWidth W and F classes; good for Korean, Chinese,
// Japanese text, fullwidth forms and emoji.
const WIDE = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0],
  [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f],
  [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5],
  [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5],
  [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728],
  [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0xa4cf], [0xa960, 0xa97f],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f200, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb],
  [0x1f90c, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x3fffd],
];

// Zero-width: combining marks, format characters (zero-width joiner and the like), Hangul
// conjoining vowels and final consonants (they attach to the preceding syllable).
const ZERO_RE = /^[\p{M}\p{Cf}ᅠ-ᇿ​]$/u;

/** @param {number} cp */
function isWide(cp) {
  if (cp < 0x1100) return false;
  let lo = 0;
  let hi = WIDE.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = WIDE[mid];
    if (cp < a) hi = mid - 1;
    else if (cp > b) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Number of terminal columns a string takes: Korean (and other wide) characters count 2,
 * combining marks and joiners count 0, everything else 1.
 * @param {string} s
 * @returns {number}
 */
export function displayWidth(s) {
  let w = 0;
  for (const ch of s) {
    const cp = /** @type {number} */ (ch.codePointAt(0));
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    if (ZERO_RE.test(ch)) continue;
    w += isWide(cp) ? 2 : 1;
  }
  return w;
}

/**
 * Pad on the right with spaces up to `width` display columns.
 * @param {string} s @param {number} width
 */
export function padEnd(s, width) {
  const gap = width - displayWidth(s);
  return gap > 0 ? s + ' '.repeat(gap) : s;
}

/**
 * Render rows as an aligned plain-text table (columns separated by two spaces, the last column
 * is not padded so no line ends in spaces). Cells are cleaned first.
 * @param {string[]} headers
 * @param {Array<Array<string|number|null|undefined>>} rows
 * @returns {string[]} lines (without line breaks)
 */
export function table(headers, rows) {
  const grid = [headers, ...rows].map((r) => r.map((c) => clean(c ?? '')));
  const widths = headers.map((_, i) => Math.max(...grid.map((r) => displayWidth(r[i] ?? ''))));
  return grid.map((r) =>
    r.map((c, i) => (i === r.length - 1 ? c : padEnd(c, widths[i]))).join('  ').trimEnd());
}

/** @param {number} n */
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * A time in this computer's local time zone, `YYYY-MM-DD HH:MM`.
 * @param {number} ms milliseconds since the epoch
 * @returns {string}
 */
export function formatLocalTime(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '알 수 없음';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * "N minutes ago" in Korean ("3분 전"; hours and days for long gaps).
 * @param {number} elapsedMs
 * @returns {string}
 */
export function formatAgo(elapsedMs) {
  const min = Math.floor(Math.max(0, elapsedMs) / 60_000);
  if (min < 1) return '1분 이내';
  if (min < 60) return `${min}분 전`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours}시간 전`;
  return `${Math.floor(hours / 24)}일 전`;
}
