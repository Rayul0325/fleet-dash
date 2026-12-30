import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout, applySavedLayout, readingOrder, overlaps, isValidPos, diffKeys, tileRows, GRID_COLUMNS, HEADER_ROWS, TILE_ROWS } from './layout.js';
import { tileKey as hubTileKey } from '../../hub/contract.js';

const devs = (...ids) => ids.map((id) => ({ id }));
const noOverlap = (tiles) => {
  for (let i = 0; i < tiles.length; i++) for (let j = i + 1; j < tiles.length; j++) {
    assert.ok(!overlaps(tiles[i], tiles[j]), `${tiles[i].key} overlaps ${tiles[j].key}`);
  }
};
const inGrid = (tiles) => tiles.forEach((t) => assert.ok(t.x >= 0 && t.x + t.w <= GRID_COLUMNS && t.y >= 0 && t.h >= 1, t.key));

test('by-device: one section per device, key <deviceId>:<chip>, in the order of the devices and chips', () => {
  const l = computeLayout({ mode: 'by-device', devices: devs('m01', 'win1'), chips: ['cpu', 'gpu', 'ram'] });
  assert.deepEqual(l.sections.map((s) => s.id), ['device:m01', 'device:win1']);
  assert.deepEqual(l.tiles.map((t) => t.key), ['m01:cpu', 'm01:gpu', 'm01:ram', 'win1:cpu', 'win1:gpu', 'win1:ram']);
  for (const t of l.tiles) assert.equal(t.key, hubTileKey('by-device', t.deviceId, t.chip));
  noOverlap(l.tiles);
  inGrid(l.tiles);
});

test('by-metric: one section per chip, one tile per device, same key rule', () => {
  const l = computeLayout({ mode: 'by-metric', devices: devs('m01', 'm02', 'm03', 'win1'), chips: ['cpu', 'net'] });
  assert.deepEqual(l.sections.map((s) => s.id), ['metric:cpu', 'metric:net']);
  assert.equal(l.tiles.length, 8);
  for (const t of l.tiles) assert.equal(t.key, hubTileKey('by-metric', t.deviceId, t.chip));
  noOverlap(l.tiles);
  inGrid(l.tiles);
});

test('compare: one tile per chip, network is two (rx, tx), keys use the star rule', () => {
  const l = computeLayout({ mode: 'compare', devices: devs('a', 'b'), chips: ['cpu', 'net', 'procs'] });
  assert.deepEqual(l.tiles.map((t) => t.key), ['*:cpu', '*:net:rx', '*:net:tx', '*:procs']);
  assert.deepEqual(l.tiles.map((t) => t.key), [hubTileKey('compare', null, 'cpu'), hubTileKey('compare', null, 'net', 'rx'), hubTileKey('compare', null, 'net', 'tx'), hubTileKey('compare', null, 'procs')]);
  assert.ok(l.tiles.every((t) => t.deviceId === null));
  noOverlap(l.tiles);
  inGrid(l.tiles);
  assert.equal(l.sections.length, 1);
});

test('header rows: cards and metric sections reserve one, the compare area none', () => {
  assert.deepEqual(computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu'] }).sections.map((s) => s.headerRows), [HEADER_ROWS]);
  assert.deepEqual(computeLayout({ mode: 'by-metric', devices: devs('a'), chips: ['cpu'] }).sections.map((s) => s.headerRows), [HEADER_ROWS]);
  const c = computeLayout({ mode: 'compare', devices: devs('a'), chips: ['cpu'] });
  assert.deepEqual(c.sections.map((s) => s.headerRows), [0]);
  assert.equal(c.tiles[0].y, 0, 'compare tiles start at the first row (grid rows are 1-based: y + 1)');
});

test('compare with a single chart uses the full width', () => {
  const l = computeLayout({ mode: 'compare', devices: devs('a'), chips: ['cpu'] });
  assert.equal(l.tiles[0].w, GRID_COLUMNS);
});

test('no overlaps and tiles inside the grid for many combinations', () => {
  const chipsets = [[], ['cpu'], ['cpu', 'gpu'], ['cpu', 'gpu', 'ram', 'net'], ['cpu', 'gpu', 'vram', 'ram', 'disk', 'net', 'fan', 'temp', 'power', 'battery', 'procs']];
  for (const mode of ['by-device', 'by-metric', 'compare']) {
    for (const n of [0, 1, 2, 3, 6, 7]) {
      for (const chips of chipsets) {
        const l = computeLayout({ mode, devices: devs(...Array.from({ length: n }, (_, i) => `d${i}`)), chips });
        noOverlap(l.tiles);
        inGrid(l.tiles);
        assert.equal(new Set(l.tiles.map((t) => t.key)).size, l.tiles.length, 'keys are unique');
      }
    }
  }
});

test('sections do not overlap each other and tiles lie inside their section below its header', () => {
  const l = computeLayout({ mode: 'by-device', devices: devs('a', 'b', 'c'), chips: ['cpu', 'ram', 'disk', 'net'] });
  for (const s of l.sections) {
    for (const t of l.tiles.filter((x) => x.section === s.id)) {
      assert.ok(t.y >= s.y + s.headerRows && t.y + t.h <= s.y + s.rows, `${t.key} inside ${s.id}`);
    }
  }
  for (let i = 1; i < l.sections.length; i++) assert.equal(l.sections[i].y, l.sections[i - 1].y + l.sections[i - 1].rows);
});

test('tiles of one row share the row height; form defaults come from the metric', () => {
  const l = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'disk', 'temp'] });
  assert.deepEqual(l.tiles.map((t) => t.form), ['line', 'meter', 'number']);
  assert.equal(new Set(l.tiles.map((t) => t.h)).size, 1, 'one row, one height');
  assert.equal(l.tiles[0].h, 4, 'the tallest form of the row sets the height');
});

test('requested forms are honoured when allowed and change the tile height', () => {
  const l = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'ram'], forms: { 'a:cpu': 'cores', 'a:ram': 'line' } });
  assert.deepEqual(l.tiles.map((t) => t.form), ['cores', 'line']);
});

test('applySavedLayout: saved positions are kept, new tiles are appended at the end', () => {
  const auto = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'gpu', 'ram'] }).tiles;
  const saved = { 'a:cpu': { x: 0, y: 0, w: 12, h: 3 }, 'a:gpu': { x: 0, y: 3, w: 6, h: 4 }, 'zzz:cpu': { x: 0, y: 99, w: 1, h: 1 } };
  const out = applySavedLayout(auto, saved);
  const byKey = Object.fromEntries(out.map((t) => [t.key, t]));
  assert.deepEqual([byKey['a:cpu'].x, byKey['a:cpu'].y, byKey['a:cpu'].w, byKey['a:cpu'].h], [0, 0, 12, 3]);
  assert.equal(byKey['a:cpu'].placed, 'saved');
  assert.equal(byKey['a:ram'].placed, 'appended');
  assert.equal(byKey['a:ram'].y, 7, 'below the lowest saved tile');
  assert.equal(out.find((t) => t.key === 'zzz:cpu'), undefined, 'tiles of a removed selection are not shown');
  noOverlap(out);
});

test('applySavedLayout does not modify the saved object and handles invalid or missing saved data', () => {
  const auto = computeLayout({ mode: 'compare', devices: devs('a'), chips: ['cpu', 'ram', 'gpu'] }).tiles;
  const saved = { '*:cpu': { x: 5, y: 0, w: 9, h: 2 }, '*:ram': { x: 0, y: 0, w: 2, h: 2 } };
  const copy = JSON.parse(JSON.stringify(saved));
  const out = applySavedLayout(auto, saved);
  assert.deepEqual(saved, copy);
  assert.equal(out.find((t) => t.key === '*:cpu').placed, 'appended', 'x+w beyond 12 is invalid');
  assert.equal(out.find((t) => t.key === '*:ram').placed, 'saved');
  assert.equal(applySavedLayout(auto, null).length, 3);
  assert.ok(applySavedLayout(auto, undefined).every((t) => t.placed === 'appended'));
  noOverlap(applySavedLayout(auto, null));
});

test('applySavedLayout: several new tiles wrap in rows of 12 columns', () => {
  const auto = computeLayout({ mode: 'by-metric', devices: devs('a', 'b', 'c', 'd', 'e'), chips: ['cpu'] }).tiles;
  const out = applySavedLayout(auto, { 'a:cpu': { x: 0, y: 0, w: 12, h: 2 } });
  noOverlap(out);
  inGrid(out);
  assert.ok(out.filter((t) => t.placed === 'appended').every((t) => t.y >= 2));
});

test('readingOrder: top to bottom, then left to right (the phone column)', () => {
  const tiles = [{ key: 'c', x: 6, y: 0, w: 6, h: 2 }, { key: 'a', x: 0, y: 0, w: 6, h: 2 }, { key: 'b', x: 0, y: 2, w: 12, h: 2 }];
  assert.deepEqual(readingOrder(tiles).map((t) => t.key), ['a', 'c', 'b']);
});

test('isValidPos', () => {
  assert.equal(isValidPos({ x: 0, y: 0, w: 12, h: 1 }), true);
  assert.equal(isValidPos({ x: 1, y: 0, w: 12, h: 1 }), false);
  assert.equal(isValidPos({ x: 0, y: -1, w: 1, h: 1 }), false);
  assert.equal(isValidPos({ x: 0, y: 0, w: 0, h: 1 }), false);
  assert.equal(isValidPos({ x: 0.5, y: 0, w: 1, h: 1 }), false);
  assert.equal(isValidPos(null), false);
});

test('diffKeys reports added and removed tiles', () => {
  assert.deepEqual(diffKeys(['a', 'b'], ['b', 'c']), { added: ['c'], removed: ['a'] });
});

test('a lone tile spans the row; a last row that is not full is stretched (T16)', () => {
  const one = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu'] });
  assert.equal(one.tiles[0].w, GRID_COLUMNS, 'one tile in a card');
  const two = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'ram'] });
  assert.deepEqual(two.tiles.map((t) => [t.x, t.w]), [[0, 6], [6, 6]]);
  const three = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'gpu', 'ram'] });
  assert.deepEqual(three.tiles.map((t) => [t.x, t.w]), [[0, 4], [4, 4], [8, 4]]);
  const four = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'gpu', 'ram', 'net'] });
  assert.deepEqual(four.tiles.map((t) => [t.x, t.y, t.w]), [[0, 1, 6], [6, 1, 6], [0, 5, 6], [6, 5, 6]], 'four tiles sit two by two, not three and one');
  const five = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'gpu', 'ram', 'net', 'fan'] });
  assert.deepEqual(five.tiles.map((t) => [t.x, t.w]), [[0, 4], [4, 4], [8, 4], [0, 6], [6, 6]], 'the short last row fills the width');
  const metric = computeLayout({ mode: 'by-metric', devices: devs('a'), chips: ['cpu'] });
  assert.equal(metric.tiles[0].w, GRID_COLUMNS, 'a metric section with one device');
  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    const l = computeLayout({ mode: 'by-metric', devices: devs(...Array.from({ length: n }, (_, i) => `d${i}`)), chips: ['cpu'] });
    const rows = new Map();
    for (const t of l.tiles) rows.set(t.y, (rows.get(t.y) ?? 0) + t.w);
    assert.ok([...rows.values()].every((sum) => sum === GRID_COLUMNS), `every row of ${n} tiles is full: ${[...rows.values()]}`);
  }
});

// ---------------------------------------------------------------- content-based heights (design review T16b)

const MAC = ['cpu/total/usage', 'gpu/0/usage', 'ram/main/used', 'ram/main/total', 'ram/main/usedPct', 'disk/all/readRate', 'disk/Macintosh HD/used', 'disk/Macintosh HD/total',
  'net/en0/rxRate', 'net/en0/txRate', 'battery/main/percent', 'uptime/main/seconds'];
const CORES = ['cpu/total/usage', 'cpu/core0/usage', 'cpu/core1/usage', 'ram/main/usedPct'];
/** A device record as the hub sends it: `series` null = never connected. */
const dev = (id, series) => ({ id, series, status: series ? 'online' : 'unreachable' });
const hOf = (l, key) => l.tiles.find((t) => t.key === key).h;

test('tileRows: only a tile that draws a chart is tall; short meters, number-less tiles and states are compact', () => {
  assert.equal(tileRows('cpu', 'line', dev('a', MAC)), TILE_ROWS.chart);
  assert.equal(tileRows('cpu', 'cores', dev('a', CORES)), TILE_ROWS.chart);
  assert.equal(tileRows('cpu', 'cores', dev('a', MAC)), TILE_ROWS.compact, 'no per-core values: the tile says so, it has no bars');
  assert.equal(tileRows('ram', 'meter', dev('a', MAC)), TILE_ROWS.compact, 'one meter row');
  assert.equal(tileRows('ram', 'number', dev('a', MAC)), TILE_ROWS.medium, 'a big number with its small chart');
  assert.equal(tileRows('disk', 'meter', dev('a', MAC)), TILE_ROWS.medium, 'volume rows plus the storage health footer');
  assert.equal(tileRows('fan', 'number', dev('a', MAC)), TILE_ROWS.compact, '측정 불가: the device has no fan');
  assert.equal(tileRows('fan', 'line', dev('a', MAC)), TILE_ROWS.compact);
  assert.equal(tileRows('temp', 'meter', dev('a', MAC)), TILE_ROWS.compact);
  assert.equal(tileRows('cpu', 'line', dev('a', null)), TILE_ROWS.compact, 'never connected');
  assert.equal(tileRows('procs', 'list', dev('a', null)), TILE_ROWS.compact);
  assert.equal(tileRows('procs', 'list', dev('a', MAC)), TILE_ROWS.chart);
  assert.equal(tileRows('cpu', 'line', { id: 'a' }), null, 'nothing known about the device: the caller uses the form height');
  assert.equal(tileRows('cpu', 'line', undefined), null);
  const sensors = ['temp/CPU/celsius', 'temp/SSD/celsius', 'temp/GPU/celsius'];
  assert.equal(tileRows('temp', 'meter', dev('a', sensors)), TILE_ROWS.medium, 'three sensor rows');
  assert.equal(tileRows('temp', 'meter', dev('a', sensors.slice(0, 2))), TILE_ROWS.compact);
});

test('automatic layout: chart tiles keep the tall height, a 측정 불가 tile is compact and sits below them (no tile is dropped)', () => {
  const l = computeLayout({ mode: 'by-device', devices: [dev('a', MAC)], chips: ['cpu', 'fan', 'ram'] });
  assert.deepEqual(l.tiles.map((t) => t.key).sort(), ['a:cpu', 'a:fan', 'a:ram']);
  assert.equal(hOf(l, 'a:cpu'), TILE_ROWS.chart);
  assert.equal(hOf(l, 'a:ram'), TILE_ROWS.chart);
  assert.equal(hOf(l, 'a:fan'), TILE_ROWS.compact);
  const fan = l.tiles.find((t) => t.key === 'a:fan');
  assert.ok(fan.y >= Math.max(...l.tiles.filter((t) => t.key !== 'a:fan').map((t) => t.y + t.h)), 'the compact tile has its own row below the charts');
  assert.equal(fan.w, GRID_COLUMNS, 'a lone compact tile spans the row');
  noOverlap(l.tiles);
  inGrid(l.tiles);
});

test('automatic layout: every tile of a never-connected device is compact and still present', () => {
  const chips = ['cpu', 'gpu', 'ram', 'net', 'temp', 'procs'];
  const l = computeLayout({ mode: 'by-device', devices: [dev('a', null)], chips });
  assert.equal(l.tiles.length, chips.length, 'tiles are never removed');
  assert.ok(l.tiles.every((t) => t.h === TILE_ROWS.compact), JSON.stringify(l.tiles.map((t) => t.h)));
  const online = computeLayout({ mode: 'by-device', devices: [dev('a', MAC)], chips: ['cpu', 'gpu', 'ram'] });
  const rows = (x) => x.sections[0].rows;
  const never = computeLayout({ mode: 'by-device', devices: [dev('a', null)], chips: ['cpu', 'gpu', 'ram'] });
  assert.ok(rows(never) < rows(online), `${rows(never)} < ${rows(online)}`);
  noOverlap(l.tiles);
  inGrid(l.tiles);
});

test('automatic layout: by-metric puts the devices that cannot show the metric after those that can', () => {
  const l = computeLayout({ mode: 'by-metric', devices: [dev('n', null), dev('a', MAC), dev('b', MAC)], chips: ['cpu'] });
  assert.deepEqual(l.tiles.map((t) => [t.deviceId, t.h]), [['a', TILE_ROWS.chart], ['b', TILE_ROWS.chart], ['n', TILE_ROWS.compact]]);
  noOverlap(l.tiles);
  inGrid(l.tiles);
});

test('automatic layout with known devices: rows are full, sections follow each other, no overlaps', () => {
  const kinds = [dev('m', MAC), dev('w', CORES), dev('n', null)];
  const chipsets = [['cpu'], ['cpu', 'gpu', 'ram'], ['cpu', 'gpu', 'ram', 'fan', 'battery', 'disk', 'net', 'temp', 'procs']];
  for (const mode of ['by-device', 'by-metric']) {
    for (const k of [1, 2, 3]) {
      for (const chips of chipsets) {
        const l = computeLayout({ mode, devices: kinds.slice(0, k), chips });
        noOverlap(l.tiles);
        inGrid(l.tiles);
        assert.equal(l.tiles.length, k * chips.length, 'one tile per device and chip');
        for (const s of l.sections) {
          const own = l.tiles.filter((t) => t.section === s.id);
          for (const t of own) assert.ok(t.y >= s.y + s.headerRows && t.y + t.h <= s.y + s.rows, `${t.key} inside ${s.id}`);
          const byRow = new Map();
          for (const t of own) byRow.set(t.y, (byRow.get(t.y) ?? 0) + t.w);
          assert.ok([...byRow.values()].every((sum) => sum === GRID_COLUMNS), `full rows in ${s.id}: ${[...byRow.values()]}`);
        }
        for (let i = 1; i < l.sections.length; i++) assert.equal(l.sections[i].y, l.sections[i - 1].y + l.sections[i - 1].rows);
      }
    }
  }
});

test('a device record without series info (a bare id) keeps the height of the form', () => {
  const l = computeLayout({ mode: 'by-device', devices: devs('a'), chips: ['cpu', 'fan', 'ram'] });
  assert.deepEqual(l.tiles.map((t) => [t.key, t.h]), [['a:cpu', 4], ['a:fan', 4], ['a:ram', 4]]);
});

test('hand-made layouts are not touched by the automatic heights: saved sizes win, new tiles get content heights', () => {
  const auto = computeLayout({ mode: 'by-device', devices: [dev('a', MAC)], chips: ['cpu', 'fan', 'ram'] }).tiles;
  const saved = { 'a:fan': { x: 0, y: 0, w: 12, h: 7 }, 'a:cpu': { x: 0, y: 7, w: 5, h: 1 } };
  const copy = JSON.parse(JSON.stringify(saved));
  const out = applySavedLayout(auto, saved);
  const byKey = Object.fromEntries(out.map((t) => [t.key, t]));
  assert.deepEqual([byKey['a:fan'].w, byKey['a:fan'].h], [12, 7], 'the user gave a 측정 불가 tile seven rows: it keeps them');
  assert.deepEqual([byKey['a:cpu'].w, byKey['a:cpu'].h], [5, 1]);
  assert.equal(byKey['a:ram'].h, TILE_ROWS.chart, 'a tile that was not saved is appended with its content height');
  assert.deepEqual(saved, copy, 'the saved definition is not modified');
  noOverlap(out);
});
