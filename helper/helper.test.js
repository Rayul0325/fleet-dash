// Tests for the macOS helper program (spec 4.3, plan T5). Built with the system compiler into the
// git-ignored helper/out/ folder; skipped with a visible reason only when no compiler exists.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { parseHelperLine } from '../hub/contract.js';
import { binaryPath, build, buildScriptPath, sourcePath, version } from './index.js';

/** @type {import('./index.js').BuildSuccess|import('./index.js').BuildFailure} */
let built;
/** Children still running; a failed assertion must not leave one behind (it would keep the test file alive). */
const running = new Set();
after(() => {
  for (const child of running) child.kill('SIGKILL');
});

/** Why every binary-dependent test is skipped (null = run them). */
let skipReason = null;

before(async () => {
  built = await build();
  if (!built.ok) {
    if (built.reason === 'no_compiler' || built.reason === 'not_macos_arm64') {
      skipReason = `helper not built: ${built.reason} (${built.message})`;
      console.log(`# SKIPPED helper binary tests: ${skipReason}`);
    } else {
      assert.fail(`build failed: ${built.reason}: ${built.detail}`);
    }
  }
});

/**
 * Run the binary and collect stdout lines until `until(lines)` is true or `timeoutMs` passes.
 * The child keeps running afterwards unless `kill` is true; the caller owns it.
 * @param {string[]} args @param {{env?:Record<string,string>, until?:(lines:string[])=>boolean, timeoutMs?:number, kill?:boolean}} [opt]
 */
function run(args, opt = {}) {
  return new Promise((resolve) => {
    const child = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(opt.env ?? {}) },
    });
    const lines = [];
    let rest = '';
    let stderr = '';
    let done = false;
    let exit = null;
    running.add(child);
    child.on('exit', () => running.delete(child));
    const finish = (reason) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (opt.kill && exit === null) child.kill('SIGTERM');
      resolve({ child, lines, stderr, reason, exit });
    };
    const timer = setTimeout(() => finish('timeout'), opt.timeoutMs ?? 8000);
    child.stdout.on('data', (d) => {
      rest += d;
      let i;
      while ((i = rest.indexOf('\n')) >= 0) {
        lines.push(rest.slice(0, i));
        rest = rest.slice(i + 1);
      }
      if (opt.until && opt.until(lines)) finish('until');
    });
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      setImmediate(() => finish('exit'));
    });
  });
}

/** Wait for the child to exit; resolves with the elapsed ms, or null when it is still alive after `ms`. */
function exitWithin(child, ms) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    if (child.exitCode !== null || child.signalCode !== null) return resolve(0);
    const timer = setTimeout(() => resolve(null), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(Date.now() - t0);
    });
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** @param {string[]} lines */
function parseAll(lines) {
  return lines.map((l) => {
    const p = parseHelperLine(l);
    assert.ok(p.ok, `line rejected by parseHelperLine (${p.ok ? '' : p.error}): ${l.slice(0, 200)}`);
    return p.msg;
  });
}

/** Like test(), but skipped (with the visible reason) when the binary could not be built here. */
function bt(name, fn) {
  test(name, async (t) => {
    if (skipReason) {
      t.skip(skipReason);
      return;
    }
    await fn(t);
  });
}

const isCore = (n) => /^cpu\/core\d+\/usage$/.test(n);

describe('build and version', () => {
  bt('build() compiles the binary and reports its path and version', () => {
    assert.equal(built.ok, true);
    assert.equal(built.binaryPath, binaryPath);
    assert.equal(built.version, version);
    assert.ok(existsSync(binaryPath));
  });

  bt('--version prints exactly the line in VERSION and exits 0', () => {
    const fileLine = readFileSync(new URL('./VERSION', import.meta.url), 'utf8');
    assert.equal(fileLine.trim().split('\n').length, 1, 'VERSION is one line');
    const r = spawnSync(binaryPath, ['--version'], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${fileLine.trim()}\n`);
    assert.equal(version, fileLine.trim());
  });

  test('build() without a compiler returns {ok:false, reason:"no_compiler"} and does not throw', () => {
    return build({ env: { PATH: '/nonexistent-fleet-dash-test' } }).then((r) => {
      if (process.platform !== 'darwin' || process.arch !== 'arm64') {
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'not_macos_arm64');
        return;
      }
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'no_compiler');
      assert.match(r.message, /컴파일러/);
    });
  });

  test('the build script exists and is executable source for exactly one C file', () => {
    assert.ok(existsSync(buildScriptPath));
    assert.ok(existsSync(sourcePath));
    assert.deepEqual(readdirSync(new URL('.', import.meta.url)).filter((f) => /\.(c|m|mm|swift|cpp|h)$/.test(f)), ['fleet-helper.c']);
  });
});

describe('source rules (static)', () => {
  const src = readFileSync(sourcePath, 'utf8');
  // strip comments so a rule mentioned in prose does not count
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  test('never writes files, runs other programs, or reads input', () => {
    for (const bad of ['fopen', 'creat(', 'O_WRONLY', 'O_RDWR', 'O_CREAT', 'unlink', 'rename(', 'mkdir(', 'system(', 'popen', 'execv', 'execl', 'fork(', 'scanf', 'fgets', 'getchar', 'read(STDIN']) {
      assert.ok(!code.includes(bad), `source must not use ${bad}`);
    }
    assert.ok(!/\bstdin\b/.test(code), 'source must not use stdin (stdint.h is fine)');
  });

  test('uses no sudo / elevation / network / launch-at-login facilities', () => {
    for (const bad of ['sudo', 'setuid', 'AuthorizationCreate', 'SMJobBless', 'socket(', 'connect(', 'CFURL', 'NSURL', 'launchd', 'LaunchAgents']) {
      assert.ok(!code.includes(bad), `source must not use ${bad}`);
    }
  });
});

describe('--once', () => {
  bt('prints exactly two lines (hello + one h) that both pass parseHelperLine', async () => {
    const r = await run(['--once']);
    assert.equal(r.reason, 'exit');
    assert.equal(r.exit.code, 0);
    assert.equal(r.stderr, '');
    assert.equal(r.lines.length, 2);
    const [hello, h] = parseAll(r.lines);
    assert.equal(hello.t, 'h-hello');
    assert.equal(h.t, 'h');
  });

  bt('every name in v and f is announced in the hello series; no NaN / infinity; values are plausible', async () => {
    const r = await run(['--once']);
    const [hello, h] = parseAll(r.lines);
    const series = new Set(hello.series);
    for (const name of Object.keys(h.v)) assert.ok(series.has(name), `${name} in v but not in series`);
    for (const name of h.f) assert.ok(series.has(name), `${name} in f but not in series`);
    for (const name of Object.keys(h.v)) assert.ok(!h.f.includes(name), `${name} is in both v and f`);
    for (const [name, v] of Object.entries(h.v)) {
      assert.equal(typeof v, 'number');
      assert.ok(Number.isFinite(v), `${name} is not finite`);
      if (name.startsWith('fan/')) assert.ok(v >= 0 && v <= 30000, `${name}=${v}`);
      if (name.startsWith('temp/')) assert.ok(v > 10 && v <= 120, `${name}=${v}`);
      if (name.startsWith('power/')) assert.ok(v >= 0 && v <= 1000, `${name}=${v}`);
      if (name === 'power/cpu/watts') assert.ok(v > 0, 'a CPU never draws 0 W: a dead counter is not a reading');
      if (name.endsWith('/health')) assert.ok([0, 1, 2].includes(v), `${name}=${v}`);
      if (name.endsWith('/wear')) assert.ok(v >= 0 && v <= 255, `${name}=${v}`);
    }
    // the raw text must not contain tokens JSON cannot hold
    assert.ok(!/nan|inf/i.test(r.lines[1]), r.lines[1]);
  });

  bt('the first h line carries no per-core values, and does not list them under f either', async () => {
    const r = await run(['--once']);
    const [, h] = parseAll(r.lines);
    assert.deepEqual(Object.keys(h.v).filter(isCore), []);
    assert.deepEqual(h.f.filter(isCore), []);
  });

  bt('never writes a file in its working directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-helper-cwd-'));
    try {
      const child = spawnSync(binaryPath, ['--once'], { cwd: dir, encoding: 'utf8' });
      assert.equal(child.status, 0);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('--stream', () => {
  bt('--stream 1: hello then h lines; per-core names appear from the second h line on', async () => {
    const r = await run(['--stream', '1'], { until: (l) => l.length >= 4, timeoutMs: 6000, kill: true });
    assert.equal(r.reason, 'until', `got only ${r.lines.length} lines`);
    const msgs = parseAll(r.lines);
    assert.equal(msgs[0].t, 'h-hello');
    assert.ok(msgs.slice(1).every((m) => m.t === 'h'));
    const hello = msgs[0];
    const cores = hello.series.filter(isCore);
    assert.ok(cores.length > 0, 'this machine has CPU cores to report');
    assert.deepEqual(Object.keys(msgs[1].v).filter(isCore), [], 'no per-core values in the first h line');
    assert.deepEqual(msgs[1].f.filter(isCore), [], 'and not under f either');
    for (const m of msgs.slice(2)) {
      assert.deepEqual(Object.keys(m.v).filter(isCore).sort(), [...cores].sort());
      for (const c of cores) assert.ok(m.v[c] >= 0 && m.v[c] <= 100, `${c}=${m.v[c]}`);
    }
    const series = new Set(hello.series);
    for (const m of msgs.slice(1)) {
      for (const n of [...Object.keys(m.v), ...m.f]) assert.ok(series.has(n), `${n} not in series`);
      for (const [n, v] of Object.entries(m.v)) assert.ok(Number.isFinite(v), `${n} not finite`);
    }
  });

  for (const interval of ['0.2', '30']) {
    bt(`closing the reader makes the process exit within 2 s (--stream ${interval}), quietly, checked by PID`, async () => {
      const r = await run(['--stream', interval], { until: (l) => l.length >= 2, timeoutMs: 6000 });
      assert.equal(r.reason, 'until');
      const { child } = r;
      const pid = child.pid;
      assert.ok(alive(pid));
      child.stdout.destroy(); // the reader goes away
      const ms = await exitWithin(child, 2000);
      if (ms === null) child.kill('SIGKILL');
      assert.notEqual(ms, null, `process ${pid} still alive 2 s after stdout closed`);
      assert.equal(alive(pid), false, `pid ${pid} is still there`);
      assert.equal(r.stderr, '', 'exited without printing anything');
      assert.equal(child.signalCode, null, 'not killed by a signal');
      assert.equal(child.exitCode, 0, 'handled the closed pipe and left with exit code 0');
    });
  }

  bt('stdout already closed before the first line: exits 0 by itself (broken pipe handled, not killed by SIGPIPE)', async () => {
    const child = spawn(binaryPath, ['--stream', '30'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.destroy(); // reader gone before the hello line is written (start-up takes ~0.4 s)
    const ms = await exitWithin(child, 3000);
    if (ms === null) child.kill('SIGKILL');
    assert.notEqual(ms, null, 'still running after its output was closed');
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, 0);
    assert.equal(stderr, '');
  });

  bt('bad arguments: Korean usage on stderr, exit 2, nothing on stdout', () => {
    for (const args of [[], ['--stream'], ['--stream', '0'], ['--stream', 'abc'], ['--stream', '-1'], ['--bogus'], ['--once', 'x']]) {
      const r = spawnSync(binaryPath, args, { encoding: 'utf8' });
      assert.equal(r.status, 2, `args ${JSON.stringify(args)}`);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /사용법/);
    }
  });
});

describe('test switch FLEET_HELPER_TEST (no sensor answers)', () => {
  bt('no-sensors: empty series, the program stays alive and keeps printing empty h lines', async () => {
    const r = await run(['--stream', '0.2'], { env: { FLEET_HELPER_TEST: 'no-sensors' }, until: (l) => l.length >= 5, timeoutMs: 5000 });
    assert.equal(r.reason, 'until');
    const msgs = parseAll(r.lines);
    assert.deepEqual(msgs[0], { t: 'h-hello', series: [] });
    for (const m of msgs.slice(1)) assert.deepEqual(m, { t: 'h', v: {}, f: [] });
    assert.equal(r.child.exitCode, null, 'still running');
    assert.ok(alive(r.child.pid));
    const gone = exitWithin(r.child, 2000);
    r.child.kill('SIGTERM'); // stop it by PID
    assert.notEqual(await gone, null);
    assert.equal(r.stderr, '');
  });

  bt('no-sensors with --once exits 0 after hello + h', async () => {
    const r = await run(['--once'], { env: { FLEET_HELPER_TEST: 'no-sensors' } });
    assert.equal(r.exit.code, 0);
    assert.deepEqual(parseAll(r.lines), [{ t: 'h-hello', series: [] }, { t: 'h', v: {}, f: [] }]);
  });

  bt('fail-reads: announced series stay announced, every read failure goes to f and nothing is invented', async () => {
    const r = await run(['--stream', '0.2'], { env: { FLEET_HELPER_TEST: 'fail-reads' }, until: (l) => l.length >= 4, timeoutMs: 5000, kill: true });
    assert.equal(r.reason, 'until');
    const msgs = parseAll(r.lines);
    const series = msgs[0].series;
    const nonCore = series.filter((n) => !isCore(n));
    const cores = series.filter(isCore);
    assert.deepEqual(Object.keys(msgs[1].v), []);
    assert.deepEqual([...msgs[1].f].sort(), [...nonCore].sort(), 'round 1: every non-core series failed, cores omitted');
    for (const m of msgs.slice(2)) {
      assert.deepEqual(m.v, {}, 'a failed read is never printed as a value (no zero fill)');
      assert.deepEqual([...m.f].sort(), [...series].sort(), 'later rounds: everything in f, cores included');
    }
    assert.ok(nonCore.length + cores.length === series.length);
  });
});

describe('decision rules (FLEET_HELPER_TEST=selftest prints the results of the pure functions)', () => {
  /** @returns {Record<string, any[]>} */
  function selftest() {
    const r = spawnSync(binaryPath, ['--once'], { encoding: 'utf8', env: { ...process.env, FLEET_HELPER_TEST: 'selftest' } });
    assert.equal(r.status, 0);
    return JSON.parse(r.stdout);
  }
  const table = (rows) => Object.fromEntries(rows);

  bt('sanity ranges: sentinels (-9200, -999), zero, NaN, infinity and out-of-range values are rejected', () => {
    const t = selftest();
    assert.deepEqual(table(t.temp_sane), { '-9200': 0, '-999': 0, 0: 0, 10: 0, 10.1: 1, 25: 1, 120: 1, 120.1: 0, nan: 0, inf: 0 });
    assert.deepEqual(table(t.fan_sane), { '-1': 0, 0: 1, 30000: 1, 30001: 0, nan: 0 }, 'a stopped fan (0 rpm) is a real reading');
    assert.deepEqual(table(t.power_sane), { '-0.1': 0, 0: 1, 1000: 1, '1000.1': 0, nan: 0 });
  });

  bt('sensors are grouped by their own name, not by chip: P/E-core, GPU, SSD, battery, die; junk is ignored', () => {
    assert.deepEqual(table(selftest().classify), {
      'PMU tdie7': 'soc',
      'pACC MTR Temp Sensor0': 'cpu-performance',
      'eACC MTR Temp Sensor3': 'cpu-efficiency',
      'GPU MTR Temp Sensor1': 'gpu',
      'NAND CH0 temp': 'ssd',
      'gas gauge battery': 'battery',
      'SOC MTR Temp Sensor0': 'soc',
      'PMU tdev1': 'hottest-only',
      'als-temp-1': 'ignored',
      'PMU tcal': 'ignored',
      'Some New Sensor': 'hottest-only',
    });
  });

  bt('energy channels: CPU/GPU totals incl. multi-die DIE_<n>_ prefix; units convert to joules; unknown units ignored', () => {
    const t = selftest();
    assert.deepEqual(table(t.energy_kind), { 'CPU Energy': 1, 'DIE_1_CPU Energy': 1, 'GPU Energy': 2, 'DIE_0_GPU Energy': 2, DRAM0: 0, PCPU: 0, 'DIE__CPU Energy': 0, 'DIE_x_CPU Energy': 0, ANE0: 0 });
    assert.deepEqual(table(t.unit_to_joules), { J: 1, mJ: 0.001, uJ: 1e-6, nJ: 1e-9, kWh: 0, '': 0 });
  });

  bt('SSD health: 0 healthy, 1 warning (spare low, temperature, volatile backup, 90%+ used), 2 failed (reliability, read-only, 100%+ used)', () => {
    const rows = selftest().ssd_health; // [warnBits, used, spare, spareThreshold, health]
    const h = (warn, used, spare, thr) => rows.find((r) => r[0] === warn && r[1] === used && r[2] === spare && r[3] === thr)[4];
    assert.equal(h(0, 0, 100, 99), 0);
    assert.equal(h(0, 50, 100, 10), 0);
    assert.equal(h(1, 0, 100, 10), 1); // spare below threshold bit
    assert.equal(h(2, 0, 100, 10), 1); // temperature bit
    assert.equal(h(4, 0, 100, 10), 2); // reliability degraded
    assert.equal(h(8, 0, 100, 10), 2); // read-only
    assert.equal(h(16, 0, 100, 10), 1); // volatile memory backup failed
    assert.equal(h(0, 89, 100, 10), 0);
    assert.equal(h(0, 90, 100, 10), 1);
    assert.equal(h(0, 99, 100, 10), 1);
    assert.equal(h(0, 100, 100, 10), 2);
    assert.equal(h(0, 255, 100, 10), 2);
    assert.equal(h(0, 10, 10, 10), 1); // spare at threshold
    assert.equal(h(0, 10, 5, 10), 1); // spare below threshold
  });

  bt('per-core usage: busy share of the interval, wrap-safe, and "no interval" is a failure, never 0 %', () => {
    const rows = selftest().core_usage; // [prevIdle, prevBusy, nowIdle, nowBusy, ok, pct]
    const row = (a, b, c, d) => rows.find((r) => r[0] === a && r[1] === b && r[2] === c && r[3] === d);
    assert.deepEqual(row(100, 100, 150, 150).slice(4), [1, 50]);
    assert.deepEqual(row(100, 100, 100, 100).slice(4), [0, -1], 'zero elapsed ticks cannot be a 0 % reading');
    assert.deepEqual(row(100, 100, 200, 100).slice(4), [1, 0]);
    assert.deepEqual(row(100, 100, 100, 200).slice(4), [1, 100]);
    assert.deepEqual(row(0xfffffff0, 0, 0x10, 0).slice(4), [1, 0], '32-bit counter wrap');
  });
});
