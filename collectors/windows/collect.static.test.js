// Static checks on collect.ps1. The script cannot run in `npm test` (no PowerShell on the Mac),
// so these guard the properties that can be read from the text: ASCII only, PowerShell 5.1
// syntax only, no disk writes, no forbidden data, and the tunables equal the contract defaults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scriptPath } from './index.js';
import { DEFAULTS, PROTO } from '../../hub/contract.js';

const text = readFileSync(scriptPath, 'utf8');
const bytes = readFileSync(scriptPath);

/** Source with comments and string contents blanked, so patterns only match real code. */
function codeOnly(src) {
  return src
    .split('\n')
    .map((line) => line.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""').replace(/#.*$/, ''))
    .join('\n');
}
const code = codeOnly(text);

test('collect.ps1 is pure ASCII (the SSH input code page cannot corrupt it)', () => {
  for (let i = 0; i < bytes.length; i += 1) {
    assert.ok(bytes[i] < 0x80, `non-ASCII byte 0x${bytes[i].toString(16)} at offset ${i}`);
  }
});

test('collect.ps1 has no BOM and no carriage returns problem (LF or CRLF, both fine) but no NUL', () => {
  assert.notEqual(bytes[0], 0xef);
  assert.ok(!bytes.includes(0));
});

const PS7_ONLY = [
  ['null-coalescing ??', /\?\?/],
  ['null-conditional ?. or ?[', /\?\.|\?\[/],
  ['ternary ? :', /\s\?\s[^\n]*\s:\s/],
  ['pipeline chain && ', /&&/],
  ['pipeline chain ||', /\|\|/],
  ['ForEach-Object -Parallel', /-Parallel\b/],
  ['-AsHashtable', /-AsHashtable\b/],
  ['Get-Error', /\bGet-Error\b/],
  ['$PSStyle', /\$PSStyle\b/],
  ['$IsWindows / $IsLinux / $IsMacOS', /\$Is(Windows|Linux|MacOS)\b/],
  ['Join-String', /\bJoin-String\b/],
  ['Test-Json', /\bTest-Json\b/],
  ['-SkipHttpErrorCheck', /-SkipHttpErrorCheck\b/],
  ['clean { } block', /^\s*clean\s*\{/m],
  ['-ErrorAction Break', /-ErrorAction\s+Break/i],
];
for (const [label, re] of PS7_ONLY) {
  test(`no PowerShell 7-only construct: ${label}`, () => {
    assert.doesNotMatch(code, re);
  });
}

const FORBIDDEN = [
  ['C# compilation (writes temp files)', /\bAdd-Type\b(?![^\n]*-AssemblyName)/],
  ['writing a file: Set-Content', /\bSet-Content\b/],
  ['writing a file: Add-Content', /\bAdd-Content\b/],
  ['writing a file: Out-File', /\bOut-File\b/],
  ['writing a file: New-Item', /\bNew-Item\b/],
  ['writing a file: redirection to a path', /(^|[^2&>])>>?\s*[$\w"'.\\/]/],
  ['writing a file: .NET File writers', /\[(System\.)?IO\.File\]::(Write|Append|Create|Open|Copy|Move|Delete)/i],
  ['transcript', /\bStart-Transcript\b/],
  ['killing processes', /\b(Stop-Process|Kill)\b|\.Kill\(/i],
  ['scheduled tasks / services / registry writes', /\b(Register-ScheduledTask|New-Service|Set-Service|Set-ItemProperty|New-ItemProperty|Remove-Item)\b/],
  ['elevation', /\b(RunAs|sudo)\b|-Verb\s+RunAs/i],
  ['command lines of processes (spec: names only)', /CommandLine|Win32_Process\b/i],
  ['network access', /\b(Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|WebClient|curl|wget)\b/i],
  ['installing anything', /\b(Install-Module|Install-Package|winget|choco)\b/i],
];
for (const [label, re] of FORBIDDEN) {
  test(`forbidden in the collector: ${label}`, () => {
    assert.doesNotMatch(code, re);
  });
}

test('no [math]::Min/Max next to an integer literal (PowerShell picks the Int32 overload and truncates)', () => {
  assert.doesNotMatch(code, /\[math\]::(Min|Max)\(/);
});

test('the hub-gone check is present: ancestor sshd HasExited and the stdin end-of-file watch', () => {
  assert.match(code, /\$hubProc\.HasExited/);
  assert.match(code, /\$stdinTask\.IsCompleted/);
});

test('the test-only failure switch is empty in the shipped script', () => {
  const m = text.match(/^\$TestFailGroups = (.*)$/m);
  assert.ok(m, 'switch variable missing');
  assert.equal(m[1].trim().replace(/\s*#.*$/, ''), '@()');
});

test('the test-only adapter switch is off in the shipped script', () => {
  const m = text.match(/^\$TestIncludeDownAdapters = (.*)$/m);
  assert.ok(m, 'switch variable missing');
  assert.equal(m[1].trim().replace(/\s*#.*$/, ''), '$false');
});

test('the tunable intervals equal the contract DEFAULTS, as named variables at the top', () => {
  const num = (name) => {
    const m = text.match(new RegExp(`^\\$${name} = (\\d+)`, 'm'));
    assert.ok(m, `${name} missing`);
    return Number(m[1]);
  };
  assert.equal(num('FastIntervalMs'), DEFAULTS.fastIntervalMs);
  assert.equal(num('ProcsIntervalMs'), DEFAULTS.procsIntervalMs);
  assert.equal(num('SlowIntervalMs'), DEFAULTS.slowIntervalMs);
  assert.equal(num('RareIntervalMs'), DEFAULTS.rareIntervalMs);
  assert.equal(num('ProcsTop'), DEFAULTS.procsTop);
  assert.equal(num('Proto'), PROTO);
});

test('the script announces kind windows and uses the contract line types', () => {
  assert.match(text, /kind = 'windows'/);
  for (const t of ["t = 'hello'", "t = 's'", "t = 'p'", "t = 'spec'"]) assert.ok(text.includes(t), `missing ${t}`);
});

test('values the owner excluded on Windows are never produced', () => {
  for (const name of ['fan/', 'temp/', 'power/system', 'power/cpu', 'load1', 'pressure']) {
    assert.ok(!code.includes(`'${name}`) && !text.includes(`'${name}`), `${name} must not be read on Windows`);
  }
});

test('output goes straight to the stdout stream as UTF-8 bytes (not through the console code page)', () => {
  assert.match(code, /OpenStandardOutput\(\)/);
  assert.match(code, /UTF8Encoding\(\$false\)/);
});
