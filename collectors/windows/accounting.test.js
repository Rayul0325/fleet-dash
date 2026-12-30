// Read-failure accounting of collect.ps1 (the script cannot run in `npm test`: no PowerShell on the
// Mac, so these tests read the text; the behaviour itself needs one run on a real Windows PC, see
// docs/tracking/status.md). The rule: a name that is in `series` and that a group which ran this
// round did not put into `v` must be in `f`. The hub only infers a failure for 2-second values,
// so a slow value (drive usage, battery, ssd) that is neither in `v` nor in `f` would keep its
// old number on screen as if it were current.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scriptPath } from './index.js';

const text = readFileSync(scriptPath, 'utf8');

/** Source with comments and string contents blanked, so patterns only match real code. */
function codeOnly(src) {
  return src
    .split('\n')
    .map((line) => line.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""').replace(/#.*$/, ''))
    .join('\n');
}
const code = codeOnly(text);

/**
 * The text of `function <name> { ... }` (braces matched), from comment-free code.
 * @param {string} src
 * @param {string} name
 */
function functionBody(src, name) {
  const start = src.indexOf(`function ${name}`);
  assert.ok(start >= 0, `function ${name} not found`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

test('the per-name test switch is empty in the shipped script', () => {
  const m = text.match(/^\$TestFailNames = (.*)$/m);
  assert.ok(m, 'switch variable missing');
  assert.equal(m[1].trim().replace(/\s*#.*$/, ''), '@()');
});

test('Run-Group reports every name its body did not produce, whether the body threw or not', () => {
  const body = functionBody(code, 'Run-Group');
  const catchAt = body.search(/\}\s*catch\s*\{/);
  assert.ok(catchAt >= 0, 'the body call must stay inside try/catch');
  const afterTry = body.slice(catchAt);
  // the catch block itself must not be where the accounting lives (that was the defect)
  const catchOpen = afterTry.indexOf('{');
  let depth = 0;
  let catchEnd = -1;
  for (let i = catchOpen; i < afterTry.length; i += 1) {
    if (afterTry[i] === '{') depth += 1;
    else if (afterTry[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        catchEnd = i;
        break;
      }
    }
  }
  assert.ok(catchEnd > 0);
  const inCatch = afterTry.slice(catchOpen, catchEnd + 1);
  const after = afterTry.slice(catchEnd + 1);
  assert.doesNotMatch(inCatch, /\$g\.names/, 'accounting inside the catch only covers a thrown body');
  assert.match(after, /foreach \(\$n in \$g\.names\)/);
  // the test switch drops values first, so the accounting sees them as missing
  assert.ok(after.search(/\$TestFailNames/) < after.search(/foreach \(\$n in \$g\.names\)/));
  assert.match(after, /-not \$script:V\.Contains\(\$n\)/);
  assert.match(after, /\$script:F\.Add\(\$n\)/);
});

test('the per-name test switch is honoured in Run-Group by dropping the value from V', () => {
  const body = functionBody(code, 'Run-Group');
  assert.match(body, /foreach \(\$n in \$TestFailNames\) \{ if \(\$script:V\.Contains\(\$n\)\) \{ \$script:V\.Remove\(\$n\) \} \}/);
});

test('drive usage: every drive has its own used and total names, so one failing drive only fails its own names', () => {
  const m = text.match(/foreach \(\$l in \$driveLetters\) \{ \$t = Clean-Target \$l; (.*) \}/);
  assert.ok(m, 'name list per drive not found');
  assert.match(m[1], /'disk\/' \+ \$t \+ '\/used'/);
  assert.match(m[1], /'disk\/' \+ \$t \+ '\/total'/);
  // the per-drive read keeps its own try/catch (one drive must not stop the others)
  assert.match(text, /try \{\s*\n\s*\$d = New-Object System\.IO\.DriveInfo\(\$l\)[\s\S]*?\} catch \{ \}/);
});

test('battery: an unknown charging state is never sent as not charging', () => {
  const start = text.indexOf("Add-Group 'battery'");
  assert.ok(start >= 0);
  const end = text.indexOf('# --- gpu', start);
  assert.ok(end > start);
  const body = text
    .slice(start, end)
    .split('\n')
    .map((l) => l.replace(/#.*$/, ''))
    .join('\n');
  assert.doesNotMatch(body, /\$chg\s*=\s*0/, 'no default of 0 for the charging state');
  assert.match(body, /\$bs -ne \$null/, 'a null BatteryStatus must be skipped');
  // 0 is only written for a known "not charging" code, 1 only for a known charging code
  assert.match(body, /@\(6, 7, 8, 9\) -contains \$code\) \{ \$script:V\['battery\/main\/charging'\] = 1 \}/);
  assert.match(body, /@\(1, 2, 3, 4, 5, 11\) -contains \$code\) \{ \$script:V\['battery\/main\/charging'\] = 0 \}/);
  // percent is set only when known and no longer throws (it must not take the charging state down)
  assert.match(body, /EstimatedChargeRemaining'\] -ne \$null/);
  assert.doesNotMatch(body, /throw/);
});
