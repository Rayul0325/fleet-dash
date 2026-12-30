// Running one child process: line framing for a long-lived session, captured output for a
// short command, and a kill that escalates. The spawn function is injected, so tests and a
// development mode can put a fake device behind the same code.
//
// Nothing here knows about ssh, devices or the protocol.

const MAX_LINE = 1024 * 1024; // a "line" longer than this without a newline is dropped as garbage
const KEEP_ERR = 4096; // the tail of standard error that is kept for diagnostics
const MAX_CAPTURE = 256 * 1024;
const CLOSE_WAIT_MS = 1000; // after `exit`, how long to wait for `close` (a stray grandchild can hold the pipes)

/**
 * @typedef {object} ProcResult
 * @property {number|null} code     exit status (null when killed by a signal or never started)
 * @property {string|null} signal   the signal that ended it
 * @property {Error|null} error     spawn failure (for example ENOENT) or null
 * @property {string} stdout        captured standard output (only with `capture: true`, capped)
 * @property {string} stderr        the last bytes of standard error
 * @property {boolean} killed       we asked it to end (timeout, abort or kill())
 * @property {'timeout'|'abort'|'kill'|null} killReason
 */

/**
 * @typedef {object} ProcOptions
 * @property {(command: string, args: readonly string[], options?: object) => any} spawn
 * @property {string} command
 * @property {readonly string[]} args
 * @property {object} [spawnOptions]         passed to spawn (stdio defaults to pipes)
 * @property {string|Buffer|null} [stdin]    written once to standard input
 * @property {boolean} [keepStdin]           true: leave standard input OPEN after writing (default: close it)
 * @property {boolean} [capture]             collect standard output into the result instead of calling onLine
 * @property {(line: string) => void} [onLine]  called for every complete line (CR/LF removed) except empty ones
 * @property {(n: number) => void} [onOversize]  called when an over-long unterminated line was dropped
 * @property {number} [timeoutMs]            kill after this long
 * @property {AbortSignal} [signal]          kill when aborted
 * @property {number} [killGraceMs]          SIGTERM, then SIGKILL after this long (default 2000)
 * @property {boolean} [killGroup]           signal the child's whole process group instead of the child alone (POSIX only).
 *   Honoured only when `spawnOptions.detached` is true, i.e. when the child is the leader of a group of its own that this
 *   call created: the hub never signals a group it did not start. The group also gets a SIGTERM when the child exits by
 *   itself, so grandchildren it left behind do not outlive the session.
 * @property {{setTimeout: Function, clearTimeout: Function}} [timers]
 */

/**
 * Start a process. Never throws. `done` always resolves (also when spawn itself fails).
 * @param {ProcOptions} o
 * @returns {{done: Promise<ProcResult>, kill: (reason?: 'kill'|'abort'|'timeout') => void, child: any}}
 */
export function startProcess(o) {
  const timers = o.timers ?? { setTimeout, clearTimeout };
  const killGraceMs = o.killGraceMs ?? 2000;
  const groupKill = o.killGroup === true && o.spawnOptions?.detached === true && process.platform !== 'win32';
  /** @type {any} */
  let child = null;
  let spawnError = /** @type {Error|null} */ (null);
  try {
    child = o.spawn(o.command, [...o.args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(o.spawnOptions ?? {}) });
  } catch (error) {
    spawnError = error instanceof Error ? error : new Error(String(error));
  }
  if (!child) {
    return {
      child: null,
      kill() {},
      done: Promise.resolve({ code: null, signal: null, error: spawnError ?? new Error('spawn returned nothing'), stdout: '', stderr: '', killed: false, killReason: null }),
    };
  }

  let stdout = '';
  let stderr = '';
  let buffer = '';
  let exited = /** @type {{code: number|null, signal: string|null}|null} */ (null);
  let error = /** @type {Error|null} */ (null);
  let killReason = /** @type {'timeout'|'abort'|'kill'|null} */ (null);
  let finished = false;
  let killTimer = null;
  let timeoutTimer = null;
  let closeTimer = null;
  let groupSignalled = false;
  /** @type {(r: ProcResult) => void} */
  let resolveDone = () => {};
  const done = new Promise((resolve) => { resolveDone = resolve; });

  const flushLine = (line) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (clean === '') return;
    o.onLine?.(clean);
  };

  function finish() {
    if (finished) return;
    finished = true;
    // A group kill keeps its SIGKILL timer: the leader may be gone while a member ignores SIGTERM.
    if (killTimer && !groupSignalled) timers.clearTimeout(killTimer);
    if (timeoutTimer) timers.clearTimeout(timeoutTimer);
    if (closeTimer) timers.clearTimeout(closeTimer);
    if (!o.capture && buffer !== '') {
      const rest = buffer;
      buffer = '';
      flushLine(rest);
    }
    o.signal?.removeEventListener('abort', onAbort);
    resolveDone({
      code: exited?.code ?? null,
      signal: exited?.signal ?? null,
      error,
      stdout,
      stderr,
      killed: killReason !== null,
      killReason,
    });
  }

  /**
   * Send `signal` to the child's process group. The pid is the group id because the child was
   * spawned detached (its own group leader). Returns false when no group was signalled. A pid of 0
   * or 1 (or a negative one) is never turned into a group id: `kill(-0)` would signal the hub's own
   * group and `kill(-1)` every process the user owns.
   * @param {'SIGTERM'|'SIGKILL'} signal
   */
  function signalGroup(signal) {
    if (!groupKill || !Number.isInteger(child.pid) || child.pid <= 1) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // Any failure (no such group any more, no permission) counts as "no group was signalled": the
      // caller then falls back to signalling the child itself, which is harmless when it is gone.
      return false;
    }
  }

  /** @param {'SIGTERM'|'SIGKILL'} signal */
  function signalTree(signal) {
    if (signalGroup(signal)) return;
    try { child.kill(signal); } catch { /* already gone */ }
  }

  /** SIGKILL for whatever is left after the grace time. */
  function armHardKill() {
    killTimer = timers.setTimeout(() => signalTree('SIGKILL'), killGraceMs);
    killTimer?.unref?.();
  }

  /** @param {'kill'|'abort'|'timeout'} [reason] */
  function kill(reason = 'kill') {
    if (finished || killReason !== null) return;
    killReason = reason;
    try { child.stdin?.destroy?.(); } catch { /* already closed */ }
    if (groupKill && signalGroup('SIGTERM')) groupSignalled = true;
    else try { child.kill('SIGTERM'); } catch { /* already gone */ }
    armHardKill();
  }

  function onAbort() { kill('abort'); }

  child.stdout?.setEncoding?.('utf8');
  child.stderr?.setEncoding?.('utf8');
  child.stdout?.on('data', (chunk) => {
    const text = String(chunk);
    if (o.capture) {
      if (stdout.length < MAX_CAPTURE) stdout += text;
      return;
    }
    buffer += text;
    let at = buffer.indexOf('\n');
    while (at !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      flushLine(line);
      at = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_LINE) {
      buffer = '';
      o.onOversize?.(MAX_LINE);
    }
  });
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
    if (stderr.length > KEEP_ERR) stderr = stderr.slice(-KEEP_ERR);
  });
  child.stdin?.on?.('error', () => { /* the process ended before reading everything: reported via exit */ });
  child.stdout?.on?.('error', () => {});
  child.stderr?.on?.('error', () => {});
  child.on('error', (e) => { error = e; finish(); });
  child.on('exit', (code, signal) => {
    exited = { code, signal };
    // The leader ended (by itself or after our SIGTERM): whatever it started in its group must end too.
    if (groupKill && !groupSignalled && signalGroup('SIGTERM')) {
      groupSignalled = true;
      if (!killTimer) armHardKill();
    }
    closeTimer = timers.setTimeout(finish, CLOSE_WAIT_MS);
    closeTimer?.unref?.();
  });
  child.on('close', (code, signal) => {
    exited ??= { code, signal };
    finish();
  });

  if (o.stdin !== undefined && o.stdin !== null && child.stdin) {
    try {
      if (o.keepStdin) child.stdin.write(o.stdin);
      else child.stdin.end(o.stdin);
    } catch { /* ended early; the exit tells */ }
  } else if (!o.keepStdin && child.stdin) {
    try { child.stdin.end(); } catch { /* ignore */ } // a command that reads standard input must see the end
  }

  if (o.timeoutMs) {
    timeoutTimer = timers.setTimeout(() => kill('timeout'), o.timeoutMs);
    timeoutTimer?.unref?.();
  }
  if (o.signal) {
    if (o.signal.aborted) kill('abort');
    else o.signal.addEventListener('abort', onAbort, { once: true });
  }

  return { done, kill, child };
}

/**
 * Run a short command to its end and collect its output.
 * @param {Omit<ProcOptions, 'capture'|'onLine'>} o
 * @returns {Promise<ProcResult>}
 */
export function runOnce(o) {
  return startProcess({ ...o, capture: true }).done;
}
