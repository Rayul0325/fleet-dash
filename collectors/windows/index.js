// Windows collector launcher (spec 4.1, 4.4).
//
// The hub starts the collector on a Windows device like this:
//
//   spawn('ssh', [...sshOptions, deviceId, ...remoteCommand])      // argument array, no shell
//   child.stdin.write(stdinPayload())                               // the script body, NOT stored on the device
//   // keep child.stdin OPEN for the whole session, read child.stdout line by line
//
// The default SSH shell on these machines is cmd.exe with a Korean code page. It mangles quotes
// and non-ASCII text and limits a command line to 8,191 characters, so the remote command is a
// SHORT bootstrap: `powershell -NoProfile -NonInteractive -EncodedCommand <base64>`. The encoded
// payload only sets UTF-8 console output, reads the real script from standard input up to a
// marker line, and runs it. It gives up by itself when the script does not arrive in time.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Absolute path of the collector script (pure ASCII PowerShell 5.1 source). */
export const scriptPath = fileURLToPath(new URL('./collect.ps1', import.meta.url));

/**
 * Line that ends the script on standard input. After it the hub keeps standard input open
 * (and writes nothing else); the collector treats a later end-of-file as "hub gone".
 */
export const scriptEndMarker = '#FLEET-DASH-END';

/**
 * How long the started command waits for the whole script before it ends itself. A connection that is
 * lost before the script arrived gives no end-of-file, so without this limit the process waits for
 * days (nine such processes were found on 2026-12-24). The hub gives up on a session without a
 * `hello` line much earlier (`helloTimeoutMs`), so a session that is still wanted never gets here.
 */
export const scriptWaitMs = 60_000;

/**
 * The PowerShell text the encoded command runs. Kept as plain text so tests can read it.
 * It reads through its own StreamReader because `[Console]::In` has no read that can time out
 * (its ReadLineAsync blocks).
 * Sets `$FleetDashStdinOpen` to true when the marker was seen (the hub keeps stdin open), false
 * when standard input ended first.
 */
export const bootstrapSource = [
  "$ProgressPreference='SilentlyContinue'",
  'try{[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)}catch{}',
  '$sb=New-Object System.Text.StringBuilder',
  '$FleetDashStdinOpen=$false',
  '$rd=New-Object System.IO.StreamReader([Console]::OpenStandardInput())',
  '$sw=[Diagnostics.Stopwatch]::StartNew()',
  `while($true){$rt=$rd.ReadLineAsync();if(-not $rt.Wait([int][Math]::Max(0,${scriptWaitMs}-$sw.ElapsedMilliseconds))){[Environment]::Exit(3)};$l=$rt.Result;if($l -eq $null){break};if($l -eq '${scriptEndMarker}'){$FleetDashStdinOpen=$true;break};[void]$sb.AppendLine($l)}`,
  'Invoke-Expression $sb.ToString()',
].join('\n');

/**
 * Encode PowerShell text for `-EncodedCommand`: UTF-16LE, then base64.
 * @param {string} text
 * @returns {string} base64 text (characters A-Z a-z 0-9 + / = only)
 */
export function encodeCommand(text) {
  return Buffer.from(text, 'utf16le').toString('base64');
}

/**
 * Remote command: append these elements after the ssh options and the device name, each as ONE
 * argument. Every element is made of letters, digits, `-`, `+`, `/` and `=` only, so cmd.exe has
 * nothing to interpret. The whole command line is about 1.6 KB, far below the 8,191 limit.
 * @type {readonly string[]}
 */
export const remoteCommand = Object.freeze([
  'powershell',
  '-NoProfile',
  '-NonInteractive',
  '-EncodedCommand',
  encodeCommand(bootstrapSource),
]);

/**
 * The script text the hub writes to the session's standard input.
 * @returns {string} the contents of collect.ps1
 * @throws if the file cannot be read
 */
export function readScript() {
  return readFileSync(scriptPath, 'utf8');
}

/**
 * Everything the hub writes to standard input once after connecting: the script, then the end
 * marker line. Do NOT close standard input afterwards.
 * @param {string} [script] defaults to the contents of collect.ps1
 * @returns {string}
 */
export function stdinPayload(script = readScript()) {
  const body = script.replace(/\r\n/g, '\n');
  return `${body}${body.endsWith('\n') ? '' : '\n'}${scriptEndMarker}\n`;
}
