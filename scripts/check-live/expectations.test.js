import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COLLECTOR_COST_TARGET_PCT, OWNER_DEVICES, evaluateSeries, hasNvidiaGpu, helperGroups, judgeSpecCard, macHasBattery, macHasFans } from './expectations.js';

const fixture = (p) => fileURLToPath(new URL(`../../test/fixtures/${p}`, import.meta.url));

/** The first `hello` line of a recording. */
function helloOf(path) {
  for (const line of readFileSync(fixture(path), 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const o = JSON.parse(line);
    if (o.t === 'hello') return o;
  }
  throw new Error(`no hello in ${path}`);
}

const macHello = helloOf('mac/sample-live-30s.ndjson'); // a real recording of this MacBook (no helper installed then)
const winHello = helloOf('windows/win3-normal.ndjson'); // a real recording of the RTX 5080 PC

const live = (id) => JSON.parse(readFileSync(fixture(`live/${id}-hello.json`), 'utf8'));
const m01 = live('m01'); // real hello of the MacBook Pro M1 Max with the helper installed (check-live, 2026-12-05)
const m02 = live('m02'); // real hello of the Mac Studio M3 Ultra (32 cores, no battery) with the helper installed
const w4091 = live('win1'); // real hello of the RTX 4090 PC

const cores = (n) => Array.from({ length: n }, (_, i) => `cpu/core${i}/usage`);
const HELPER_NAMES = ['fan/0/rpm', 'fan/1/rpm', 'temp/soc/celsius', 'temp/hottest/celsius', 'power/system/watts', 'ssd/disk0/health', 'ssd/disk0/wear'];
const without = (list, ...names) => list.filter((n) => !names.includes(n));

/** @type {Array<{name: string, input: any, expect: {missing?: string[], unexpected?: string[], excludedBySpec?: string[], absent?: string[], conditions?: Record<string, boolean>}}>} */
const TABLE = [
  {
    name: 'recorded Mac hello, helper not installed: nothing missing, nothing unexpected',
    input: { kind: 'mac', spec: macHello.spec, helperState: 'failed', series: macHello.series },
    expect: { missing: [], unexpected: [], conditions: { battery: true, fans: true, helperInstalled: false } },
  },
  {
    name: 'recorded Mac hello but the helper is installed: cores, fans, temperatures and power are now expected',
    input: { kind: 'mac', spec: macHello.spec, helperState: 'installed', series: macHello.series },
    expect: { missing: ['cpu/core<n>/usage (18개: 코어 수) - 0개만 있음', 'fan/<n>/rpm (1개 이상)', 'temp/<센서>/celsius (1개 이상)', 'power/{system,cpu,gpu}/watts (1개 이상)'], unexpected: [] },
  },
  {
    name: 'Mac with helper delivering everything (no CPU power on this chip): ok, the missing optional power names are noted',
    input: { kind: 'mac', spec: macHello.spec, helperState: 'installed', series: [...macHello.series, ...cores(18), ...HELPER_NAMES] },
    expect: { missing: [], unexpected: [], absent: ['power/cpu/watts', 'power/gpu/watts'] },
  },
  {
    name: 'Mac with helper but one core short: the core count is reported',
    input: { kind: 'mac', spec: macHello.spec, helperState: 'installed', series: [...macHello.series, ...cores(17), ...HELPER_NAMES] },
    expect: { missing: ['cpu/core<n>/usage (18개: 코어 수) - 17개만 있음'], unexpected: [] },
  },
  {
    name: 'Mac Studio (no MacBook in the model): the battery is not expected',
    input: { kind: 'mac', spec: { ...macHello.spec, model: 'Mac Studio (Mac15,14)' }, helperState: null, series: without(macHello.series, 'battery/main/percent', 'battery/main/charging', 'battery/main/health') },
    expect: { missing: [], unexpected: [], conditions: { battery: false, fans: true } },
  },
  {
    name: 'a MacBook whose battery values were not announced: they are missing',
    input: { kind: 'mac', spec: macHello.spec, helperState: null, series: without(macHello.series, 'battery/main/percent', 'battery/main/health') },
    expect: { missing: ['battery/main/percent', 'battery/main/health'], unexpected: [] },
  },
  {
    name: 'MacBook Air: no fan is expected even with the helper',
    input: { kind: 'mac', spec: { ...macHello.spec, model: 'MacBook Air (Mac14,2)', cores: 8 }, helperState: 'installed', series: [...macHello.series, ...cores(8), 'temp/soc/celsius', 'power/system/watts'] },
    expect: { missing: [], unexpected: [], conditions: { fans: false } },
  },
  {
    name: 'Mac announcing a value that spec 5.2 does not list (a GPU temperature)',
    input: { kind: 'mac', spec: macHello.spec, helperState: null, series: [...macHello.series, 'gpu/0/temp'] },
    expect: { missing: [], unexpected: ['gpu/0/temp'] },
  },
  {
    name: 'recorded Windows hello (RTX 5080 PC): complete and nothing unexpected',
    input: { kind: 'windows', spec: winHello.spec, helperState: 'not_needed', series: winHello.series },
    expect: { missing: [], unexpected: [], conditions: { nvidia: true, helperInstalled: false } },
  },
  {
    name: 'Windows without a fan value for the NVIDIA GPU: gpu/0/fan is missing',
    input: { kind: 'windows', spec: winHello.spec, helperState: 'not_needed', series: without(winHello.series, 'gpu/0/fan') },
    expect: { missing: ['gpu/0/fan'], unexpected: [] },
  },
  {
    name: 'Windows announcing values the owner excluded (fan, temperature, system power, load1, pressure)',
    input: { kind: 'windows', spec: winHello.spec, helperState: 'not_needed', series: [...winHello.series, 'fan/0/rpm', 'temp/cpu/celsius', 'power/system/watts', 'cpu/total/load1', 'ram/main/pressure'] },
    expect: {
      missing: [],
      unexpected: ['fan/0/rpm', 'temp/cpu/celsius', 'power/system/watts', 'cpu/total/load1', 'ram/main/pressure'],
      excludedBySpec: ['fan/0/rpm', 'temp/cpu/celsius', 'power/system/watts', 'cpu/total/load1', 'ram/main/pressure'],
    },
  },
  {
    name: 'Windows PC without an NVIDIA GPU: gpu and vram are not expected, and announcing them is unexpected',
    input: { kind: 'windows', spec: { ...winHello.spec, gpus: [{ name: 'Intel(R) Graphics', memory: null }] }, helperState: 'not_needed', series: winHello.series },
    expect: { missing: [], unexpected: ['gpu/0/usage', 'gpu/0/temp', 'gpu/0/power', 'gpu/0/fan', 'vram/0/used', 'vram/0/total'], conditions: { nvidia: false } },
  },
  {
    name: 'Windows desktop without a page file and without SSD wear: allowed (not a failure)',
    input: { kind: 'windows', spec: winHello.spec, helperState: 'not_needed', series: without(winHello.series, 'ram/main/swapUsed') },
    expect: { missing: [], unexpected: [], absent: ['ssd/<디스크>/wear'] },
  },
  {
    name: 'Windows whose core list is shorter than the spec card says',
    input: { kind: 'windows', spec: winHello.spec, helperState: 'not_needed', series: without(winHello.series, 'cpu/core23/usage') },
    expect: { missing: ['cpu/core<n>/usage (24개: 코어 수) - 23개만 있음'], unexpected: [] },
  },
  {
    name: 'Windows without a network adapter and without a drive',
    input: { kind: 'windows', spec: winHello.spec, helperState: 'not_needed', series: winHello.series.filter((n) => !n.startsWith('net/') && !n.startsWith('disk/C/')) },
    expect: { missing: ['disk/<드라이브>/used', 'disk/<드라이브>/total', 'net/<어댑터>/rxRate', 'net/<어댑터>/txRate'], unexpected: [] },
  },
  {
    name: 'real M1 Max MacBook Pro with the helper: complete, nothing unexpected (no CPU power on this chip)',
    input: { kind: m01.kind, spec: m01.spec, helperState: m01.helperState, series: m01.series },
    expect: { missing: [], unexpected: [], absent: ['power/cpu/watts'], conditions: { battery: true, fans: true, helperInstalled: true } },
  },
  {
    name: 'real M3 Ultra Mac Studio: 32 cores, no battery, fans, complete',
    input: { kind: m02.kind, spec: m02.spec, helperState: m02.helperState, series: m02.series },
    expect: { missing: [], unexpected: [], absent: ['power/cpu/watts'], conditions: { battery: false, fans: true, helperInstalled: true } },
  },
  {
    name: 'real M3 Ultra with one core short of 32',
    input: { kind: m02.kind, spec: m02.spec, helperState: m02.helperState, series: without(m02.series, 'cpu/core31/usage') },
    expect: { missing: ['cpu/core<n>/usage (32개: 코어 수) - 31개만 있음'], unexpected: [] },
  },
  {
    name: 'real RTX 4090 PC: complete, nothing unexpected',
    input: { kind: w4091.kind, spec: w4091.spec, helperState: w4091.helperState, series: w4091.series },
    expect: { missing: [], unexpected: [], conditions: { nvidia: true, helperInstalled: false } },
  },
];

for (const row of TABLE) {
  test(`expectations: ${row.name}`, () => {
    const got = evaluateSeries(row.input);
    if (row.expect.missing) assert.deepEqual(got.missing, row.expect.missing);
    if (row.expect.unexpected) assert.deepEqual([...got.unexpected].sort(), [...row.expect.unexpected].sort());
    if (row.expect.excludedBySpec) assert.deepEqual([...got.excludedBySpec].sort(), [...row.expect.excludedBySpec].sort());
    if (row.expect.absent) for (const a of row.expect.absent) assert.ok(got.optionalAbsent.includes(a), `${a} should be noted as absent: ${got.optionalAbsent.join(', ')}`);
    if (row.expect.conditions) for (const [k, v] of Object.entries(row.expect.conditions)) assert.equal(got.conditions[k], v, `condition ${k}`);
  });
}

test('expectations: conditions are derived from the spec card', () => {
  assert.equal(macHasBattery({ model: 'MacBook Pro (Mac17,11)' }), true);
  assert.equal(macHasBattery({ model: 'Mac Studio (Mac15,14)' }), false);
  assert.equal(macHasBattery(null), false);
  assert.equal(macHasFans({ model: 'MacBook Air (Mac14,2)' }), false);
  assert.equal(macHasFans({ model: 'MacBook Pro (Mac17,11)' }), true);
  assert.equal(hasNvidiaGpu({ gpus: [{ name: 'NVIDIA GeForce RTX 4090' }] }), true);
  assert.equal(hasNvidiaGpu({ gpus: [{ name: 'Intel(R) Graphics' }] }), false);
  assert.equal(hasNvidiaGpu({ gpus: [] }), false);
  assert.equal(hasNvidiaGpu(null), false);
});

test('expectations: spec card judgement separates basic fields from the rest', () => {
  assert.deepEqual(judgeSpecCard(macHello.spec), { unknown: [], requiredUnknown: [] });
  const r = judgeSpecCard({ ...winHello.spec, model: null, hostname: null, gpus: [] });
  assert.deepEqual(r.unknown.sort(), ['gpus', 'hostname', 'model']);
  assert.deepEqual(r.requiredUnknown, ['hostname']);
  assert.deepEqual(judgeSpecCard(null).requiredUnknown.sort(), ['cores', 'hostname', 'osName', 'osVersion', 'ramTotal']);
});

test('expectations: helper groups split the names a helper delivers', () => {
  const g = helperGroups([...cores(2), ...HELPER_NAMES, 'cpu/total/usage', 'gpu/0/usage']);
  assert.deepEqual(g.cores, ['cpu/core0/usage', 'cpu/core1/usage']);
  assert.deepEqual(g.fan, ['fan/0/rpm', 'fan/1/rpm']);
  assert.deepEqual(g.temp, ['temp/soc/celsius', 'temp/hottest/celsius']);
  assert.deepEqual(g.power, ['power/system/watts']);
  assert.deepEqual(g.ssd, ['ssd/disk0/health', 'ssd/disk0/wear']);
});

test('expectations: the owner devices table is the six default devices, one of them allowed to be down', () => {
  assert.deepEqual(Object.keys(OWNER_DEVICES).sort(), ['m01', 'm02', 'm03', 'win1', 'win2', 'win3']);
  assert.deepEqual(Object.entries(OWNER_DEVICES).filter(([, d]) => d.mayBeDown).map(([id]) => id), ['win2']);
  assert.equal(COLLECTOR_COST_TARGET_PCT, 3);
});
