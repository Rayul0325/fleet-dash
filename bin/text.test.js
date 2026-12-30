import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clean, displayWidth, formatAgo, formatLocalTime, padEnd, table } from './text.js';

const ESC = '\u001b';
const LS = String.fromCodePoint(0x2028); // written as code points: some tools rewrite a literal one

test('clean removes colour and cursor sequences completely', () => {
  assert.equal(clean(`${ESC}[31mred${ESC}[0m`), 'red');
  assert.equal(clean(`${ESC}[2J${ESC}[Hevil`), 'evil');
  assert.equal(clean(`a${ESC}[1;31;40mb${ESC}[K`), 'ab');
});

test('clean removes title-setting and other string escapes (OSC, DCS), BEL- and ST-terminated', () => {
  assert.equal(clean(`x${ESC}]0;pwned title\u0007y`), 'xy');
  assert.equal(clean(`x${ESC}]8;;http://evil${ESC}\\link${ESC}]8;;${ESC}\\y`), 'xlinky');
  assert.equal(clean(`x${ESC}Pq#0;2;0;0;0${ESC}\\y`), 'xy');
});

test('clean removes two-character escapes, the 8-bit CSI form, other control characters and bidi overrides', () => {
  assert.equal(clean(`a${ESC}cb`), 'ab'); // ESC c = terminal reset
  assert.equal(clean('a\u009b2Jb'), 'a' + 'b'); // 8-bit CSI + "2J"
  assert.equal(clean('a\u0000\u0007\u0008\u007fb'), 'ab');
  assert.equal(clean('a‮b⁦c'), 'abc');
  assert.equal(clean('a\u0008b'), 'ab'); // backspace cannot erase earlier text
});

test('clean turns tabs and line breaks into one space and leaves ordinary text alone', () => {
  assert.equal(clean('a\tb\r\nc'), 'a b c');
  assert.equal(clean(`a${LS}b`), 'a b');
  assert.equal(clean('맥 스튜디오 m02 ✓'), '맥 스튜디오 m02 ✓');
  assert.equal(clean(undefined), '');
  assert.equal(clean(42), '42');
});

test('a truncated escape sequence leaves nothing that can act on the terminal', () => {
  const s = clean(`abc${ESC}[`);
  assert.ok(!s.includes(ESC));
  assert.equal(s, 'abc');
  assert.ok(!clean(`abc${ESC}`).includes(ESC));
});

test('displayWidth: Korean and other wide characters count two columns', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('맥'), 2);
  assert.equal(displayWidth('맥 스튜디오'), 2 + 1 + 2 * 4);
  assert.equal(displayWidth('ＡＢ'), 4); // fullwidth Latin
  assert.equal(displayWidth('漢字かな'), 8);
  assert.equal(displayWidth('😀'), 2);
});

test('displayWidth: combining marks and joiners take no column, control characters none', () => {
  assert.equal(displayWidth('é'), 1);
  assert.equal(displayWidth('a‍b'), 2);
  assert.equal(displayWidth('a\u0007b'), 2);
  assert.equal(displayWidth(''), 0);
});

test('padEnd pads by display width, not string length', () => {
  assert.equal(padEnd('맥', 6), '맥    ');
  assert.equal(displayWidth(padEnd('맥', 6)), 6);
  assert.equal(padEnd('abcdef', 3), 'abcdef');
});

test('table keeps columns aligned when cells contain Korean text', () => {
  const lines = table(['이름', 'ID', '상태'], [
    ['맥 스튜디오', 'm02', '연결됨'],
    ['윈도우 PC', 'win1', '응답 없음'],
    ['a', 'b', 'c'],
  ]);
  assert.equal(lines.length, 4);
  // The second column starts at the same display column on every line.
  const second = ['ID', 'm02', 'win1', 'b'];
  const starts = lines.map((l, i) => displayWidth(l.slice(0, l.indexOf(second[i]))));
  assert.equal(new Set(starts).size, 1, `column starts differ: ${starts.join(',')}`);
  // No line ends in spaces.
  for (const l of lines) assert.equal(l, l.trimEnd());
  // Exact layout of the header row: "이름" (4 cols) padded to the widest cell "맥 스튜디오" (11 cols) + 2.
  assert.equal(lines[0], '이름         ID    상태');
});

test('table cleans escape sequences out of cells', () => {
  const lines = table(['이름'], [[`${ESC}[2Jhi`]]);
  assert.deepEqual(lines, ['이름', 'hi']);
});

test('formatLocalTime prints the local date and time', () => {
  assert.equal(formatLocalTime(new Date(2026, 10, 1, 9, 5, 30).getTime()), '2026-11-01 09:05');
  assert.equal(formatLocalTime(Number.NaN), '알 수 없음');
});

test('formatAgo says minutes, then hours, then days', () => {
  assert.equal(formatAgo(10_000), '1분 이내');
  assert.equal(formatAgo(3 * 60_000 + 5), '3분 전');
  assert.equal(formatAgo(59 * 60_000), '59분 전');
  assert.equal(formatAgo(3 * 3_600_000), '3시간 전');
  assert.equal(formatAgo(5 * 86_400_000), '5일 전');
  assert.equal(formatAgo(-5), '1분 이내');
});
