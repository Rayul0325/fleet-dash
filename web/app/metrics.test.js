import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeChip, compareLines, compareSubs, allowedForms, defaultForm, effectiveForm, mainInterfaces, specNames,
  DEFAULT_LINE_LIMIT, targetsOf,
} from './metrics.js';
import { CHIP_KEYS } from './contract.js';

const dev = (series) => ({ series });
const mac = dev([
  'cpu/total/usage', 'cpu/total/load1', 'cpu/core0/usage', 'cpu/core1/usage', 'cpu/core10/usage', 'cpu/core2/usage',
  'gpu/0/usage', 'vram/0/used', 'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/pressure',
  'disk/all/readRate', 'disk/all/writeRate', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total',
  'net/en0/rxRate', 'net/en0/txRate', 'net/utun3/rxRate', 'net/utun3/txRate', 'net/lo0/rxRate', 'net/lo0/txRate',
  'battery/main/percent', 'battery/main/charging', 'battery/main/health', 'uptime/main/seconds',
  'fan/0/rpm', 'fan/1/rpm', 'temp/CPU die/celsius', 'temp/SSD/celsius', 'power/system/watts', 'power/cpu/watts', 'power/gpu/watts',
]);

test('the chip list of the metrics module is the contract chip list: every chip has defaults and forms', () => {
  for (const c of CHIP_KEYS) {
    for (const m of ['by-device', 'by-metric', 'compare']) {
      const f = defaultForm(c, m);
      assert.ok(allowedForms(c, m).includes(f), `${c}/${m}`);
    }
  }
});

test('cpu: total line, sorted core names (numeric), load average extra', () => {
  const s = describeChip('cpu', mac);
  assert.deepEqual(s.lines.map((l) => l.names[0]), ['cpu/total/usage']);
  assert.deepEqual(s.coreNames, ['cpu/core0/usage', 'cpu/core1/usage', 'cpu/core2/usage', 'cpu/core10/usage']);
  assert.equal(s.extras[0].id, 'load1');
});

test('a chip the device cannot measure has no lines (the tile shows 측정 불가)', () => {
  const win = dev(['cpu/total/usage', 'ram/main/used', 'ram/main/total']);
  for (const c of ['gpu', 'vram', 'fan', 'temp', 'power', 'battery', 'net']) assert.equal(describeChip(c, win).lines.length, 0, c);
  assert.equal(describeChip('cpu', win).coreNames.length, 0);
});

test('a never-connected device (series null) has no lines for any chip', () => {
  for (const c of CHIP_KEYS) assert.equal(describeChip(c, dev(null)).lines.length, 0, c);
});

test('ram and vram use the computed usedPct names; mac vram has no total', () => {
  assert.deepEqual(describeChip('ram', mac).lines[0].names, ['ram/main/usedPct']);
  const v = describeChip('vram', mac);
  assert.deepEqual(v.lines[0].names, ['vram/0/usedPct']);
  assert.deepEqual(v.extras[0].names, ['vram/0/used', 'vram/0/total']);
  const noRamTotal = dev(['vram/0/used']);
  assert.equal(describeChip('vram', noRamTotal).lines.length, 0, 'usedPct needs a total: not measurable');
});

test('disk: read/write lines, volume rows, volumes never include the `all` target', () => {
  const s = describeChip('disk', mac);
  assert.deepEqual(s.lines.map((l) => l.id), ['disk-read', 'disk-write']);
  assert.deepEqual(s.volumeRows.map((l) => l.names[0]), ['disk/Macintosh HD/usedPct']);
  assert.equal(s.unit, 'B/s');
});

test('net: main interfaces by default, "모두 보기" adds the plumbing ones', () => {
  const s = describeChip('net', mac);
  assert.deepEqual(s.lines.map((l) => l.names[0]), ['net/en0/rxRate', 'net/en0/txRate']);
  assert.equal(s.hidden, 2);
  const all = describeChip('net', mac, { expanded: true });
  assert.equal(all.lines.length, 6);
  assert.equal(all.hidden, 2, 'still reports how many are non-main so the control can be shown to collapse');
});

test('mainInterfaces: physical and Tailscale stay, plumbing goes, nothing left -> all', () => {
  assert.deepEqual(mainInterfaces(['en0', 'utun3', 'lo0', 'bridge0', 'awdl0', 'llw0']), ['en0']);
  assert.deepEqual(mainInterfaces(['Wi-Fi', 'Tailscale', 'vEthernet (WSL)', 'Loopback Pseudo-Interface 1']), ['Wi-Fi', 'Tailscale']);
  assert.deepEqual(mainInterfaces(['utun2', 'lo0']), ['utun2', 'lo0']);
});

test('net: two interfaces draw four lines with different variants', () => {
  const s = describeChip('net', dev(['net/en0/rxRate', 'net/en0/txRate', 'net/en1/rxRate', 'net/en1/txRate']));
  assert.equal(s.lines.length, 4);
  assert.equal(new Set(s.lines.map((l) => l.id)).size, 4);
});

test('fan, temp, power lines; temp gets a "highest sensor" lead line', () => {
  assert.deepEqual(describeChip('fan', mac).lines.map((l) => l.label), ['팬 1', '팬 2']);
  const t = describeChip('temp', mac);
  assert.equal(t.lines[0].agg, 'max');
  assert.deepEqual(t.lines[0].names, ['temp/CPU die/celsius', 'temp/SSD/celsius']);
  assert.deepEqual(describeChip('power', mac).lines.map((l) => l.label), ['시스템', 'CPU', 'GPU']);
  assert.equal(describeChip('temp', dev(['temp/A/celsius'])).lines.length, 1, 'a single sensor needs no lead line');
});

test('many temperature sensors: limited by default, all with "모두 보기"', () => {
  const names = Array.from({ length: 20 }, (_, i) => `temp/S${String(i).padStart(2, '0')}/celsius`);
  const s = describeChip('temp', dev(names));
  assert.equal(s.lines.length, DEFAULT_LINE_LIMIT);
  assert.ok(s.hidden > 0);
  const all = describeChip('temp', dev(names), { expanded: true });
  assert.equal(all.lines.length, 21);
  assert.equal(all.hidden, 0);
});

test('battery extras and desktop without battery', () => {
  assert.deepEqual(describeChip('battery', mac).extras.map((e) => e.id), ['charging', 'bat-health']);
  assert.equal(describeChip('battery', dev(['cpu/total/usage'])).lines.length, 0);
});

test('compare lines follow spec 7.2 exactly', () => {
  assert.deepEqual(compareLines('cpu', undefined, mac).map((l) => l.names), [['cpu/total/usage']]);
  assert.deepEqual(compareLines('gpu', undefined, dev(['gpu/0/usage', 'gpu/1/usage'])).map((l) => l.names[0]), ['gpu/0/usage', 'gpu/1/usage']);
  assert.deepEqual(compareLines('vram', undefined, mac).map((l) => l.names[0]), ['vram/0/usedPct']);
  assert.deepEqual(compareLines('ram', undefined, mac).map((l) => l.names[0]), ['ram/main/usedPct']);
  assert.deepEqual(compareLines('disk', undefined, mac).map((l) => l.names[0]), ['disk/Macintosh HD/usedPct']);
  assert.deepEqual(compareLines('fan', undefined, mac).map((l) => l.names[0]), ['fan/0/rpm', 'fan/1/rpm']);
  assert.deepEqual(compareLines('battery', undefined, mac).map((l) => l.names[0]), ['battery/main/percent']);
  const temp = compareLines('temp', undefined, mac);
  assert.equal(temp[0].agg, 'max');
  assert.equal(temp[0].names.length, 2);
});

test('compare: network is two charts, rx and tx, main interfaces summed', () => {
  assert.deepEqual(compareSubs('net'), ['rx', 'tx']);
  assert.deepEqual(compareSubs('cpu'), [undefined]);
  const rx = compareLines('net', 'rx', mac)[0];
  const tx = compareLines('net', 'tx', mac)[0];
  assert.deepEqual(rx.names, ['net/en0/rxRate']);
  assert.deepEqual(tx.names, ['net/en0/txRate']);
  const two = compareLines('net', 'rx', dev(['net/en0/rxRate', 'net/en1/rxRate']))[0];
  assert.equal(two.agg, 'sum');
});

test('compare power: power/system, else the sum of what exists', () => {
  assert.deepEqual(compareLines('power', undefined, mac)[0].names, ['power/system/watts']);
  const noSys = compareLines('power', undefined, dev(['power/cpu/watts', 'power/gpu/watts']))[0];
  assert.equal(noSys.agg, 'sum');
  assert.equal(noSys.names.length, 2);
  assert.deepEqual(compareLines('power', undefined, dev(['cpu/total/usage'])), []);
});

test('compare: unmeasurable or never-connected devices contribute no lines; procs has none', () => {
  assert.deepEqual(compareLines('fan', undefined, dev(['cpu/total/usage'])), []);
  assert.deepEqual(compareLines('cpu', undefined, dev(null)), []);
  assert.deepEqual(compareLines('procs', undefined, mac), []);
});

test('forms: cores only for CPU, compare is line or meter, procs is a list', () => {
  assert.deepEqual(allowedForms('cpu', 'by-device'), ['line', 'meter', 'number', 'cores']);
  assert.ok(!allowedForms('gpu', 'by-device').includes('cores'));
  assert.deepEqual(allowedForms('cpu', 'compare'), ['line', 'meter']);
  assert.deepEqual(allowedForms('procs', 'by-metric'), ['list']);
  assert.equal(effectiveForm('gpu', 'by-device', 'cores'), 'line', 'cores is not allowed for GPU: default');
  assert.equal(effectiveForm('cpu', 'by-device', 'cores'), 'cores');
  assert.equal(effectiveForm('cpu', 'by-device', undefined), 'line');
  assert.equal(effectiveForm('ram', 'by-device', undefined), 'line');
  assert.equal(effectiveForm('disk', 'by-device', undefined), 'meter');
  assert.equal(effectiveForm('temp', 'by-device', undefined), 'number');
  assert.equal(effectiveForm('cpu', 'compare', 'number'), 'line');
});

test('specNames lists every value name a form needs', () => {
  const s = describeChip('cpu', mac);
  assert.deepEqual(specNames(s, 'line'), ['cpu/total/usage']);
  assert.equal(specNames(s, 'cores').length, 5);
});

test('targetsOf orders numbers first and numerically', () => {
  assert.deepEqual(targetsOf(['fan/10/rpm', 'fan/2/rpm', 'fan/0/rpm'], 'fan', 'rpm'), ['0', '2', '10']);
});
