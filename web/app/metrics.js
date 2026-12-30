// What a tile shows for each metric chip: which value names make up its lines, which extra
// readouts it has, which forms it can take and which is the default. Pure: no DOM.
//
// Spec 7.2 lists what the compare layout overlays per metric; spec 7.3 the main targets and forms.

import { CHIP_KEYS, parseSeriesName, unitOf } from './contract.js';
import { availableNames } from './classify.js';

/**
 * One line of a chart / one row of a meter list.
 * `agg` says how `names` combine: `single` (one name), `sum`, `max` (see series.aggregatePoints).
 * `variant` 0..2 tells lines of the same device apart by shape (solid / dashed / dotted) and tint.
 * @typedef {{id:string, label:string, names:string[], agg:'single'|'sum'|'max', unit:string, variant:number}} LineSpec
 * @typedef {{id:string, label:string, kind:'value'|'usedTotal'|'charging', name?:string, names?:string[], unit?:string}} ExtraSpec
 * @typedef {{chip:string, unit:string, lines:LineSpec[], meterRows:LineSpec[]|null, extras:ExtraSpec[],
 *   coreNames:string[], hidden:number, volumeRows:LineSpec[]}} ChipSpec
 */

/** Interface names that are plumbing, not a real connection (heuristic: the hub gives no kind). */
const VIRTUAL_IFACE = /^(lo\d*|utun\d+|bridge\d+|awdl\d+|llw\d+|ap\d+|gif\d+|stf\d+|anpi\d+|ppp\d+|vmenet\d+|veth.*|docker.*|br-.*|virbr.*|vboxnet.*|vmnet.*|loopback.*|isatap.*|teredo.*|.*vethernet.*|.*hyper-v.*|.*virtualbox.*|.*vmware.*|.*pseudo.*|.*bluetooth.*)$/i;

/**
 * Main network interfaces of spec 7.3: real connections and Tailscale. Falls back to all when the
 * filter would leave nothing.
 * @param {string[]} names interface names
 */
export function mainInterfaces(names) {
  const main = names.filter((n) => /tailscale/i.test(n) || !VIRTUAL_IFACE.test(n));
  return main.length ? main : names;
}

/** How many lines a multi-target tile draws before "모두 보기". */
export const DEFAULT_LINE_LIMIT = 6;

/** @param {string[]} series @param {string} family @param {string} field @returns {string[]} targets in numeric-then-text order */
export function targetsOf(series, family, field) {
  const out = [];
  for (const name of series) {
    const p = parseSeriesName(name);
    if (p && p.family === family && p.field === field && !out.includes(p.target)) out.push(p.target);
  }
  return out.sort((a, b) => {
    const na = /^\d+$/.test(a);
    const nb = /^\d+$/.test(b);
    if (na && nb) return Number(a) - Number(b);
    if (na !== nb) return na ? -1 : 1;
    return a.localeCompare(b, 'ko');
  });
}

/** @param {string} id @param {string} label @param {string[]} names @param {number} [variant] @param {'single'|'sum'|'max'} [agg] @returns {LineSpec} */
function line(id, label, names, variant = 0, agg = 'single') {
  return { id, label, names, agg, unit: unitOf(names[0]), variant };
}

/** gpu indices from any `gpu/<n>/...` name. @param {string[]} series */
function gpuIndices(series, family) {
  const set = new Set();
  for (const name of series) {
    const p = parseSeriesName(name);
    if (p && p.family === family) set.add(p.target);
  }
  return [...set].sort((a, b) => Number(a) - Number(b));
}

/** Unit of the main value of a chip (for shared axes and compare charts). @param {string} chip @param {string} [sub] */
export function chipUnit(chip, sub) {
  switch (chip) {
    case 'net':
    case 'disk':
      return chip === 'disk' ? 'B/s' : 'B/s';
    case 'fan':
      return 'rpm';
    case 'temp':
      return '°C';
    case 'power':
      return 'W';
    default:
      return '%';
  }
}

/**
 * Everything a single-device tile needs for a chip.
 * @param {string} chip
 * @param {{series:string[]|null}} device
 * @param {{expanded?:boolean}} [opts]  `expanded` = "모두 보기"
 * @returns {ChipSpec}
 */
export function describeChip(chip, device, opts = {}) {
  /** @type {ChipSpec} */
  const spec = { chip, unit: chipUnit(chip), lines: [], meterRows: null, extras: [], coreNames: [], hidden: 0, volumeRows: [] };
  const series = device.series;
  if (!series) return spec;
  const have = availableNames(series);
  const names = [...have];
  const keep = (list) => list.filter((n) => have.has(n));
  const limit = opts.expanded ? Infinity : DEFAULT_LINE_LIMIT;
  /** Apply the default limit to a list, counting what is hidden. @template T @param {T[]} list @returns {T[]} */
  const limited = (list) => {
    if (list.length <= limit) return list;
    spec.hidden = list.length - limit;
    return list.slice(0, limit);
  };

  switch (chip) {
    case 'cpu': {
      spec.lines = keep(['cpu/total/usage']).map((n) => line('cpu', 'CPU 사용률', [n]));
      spec.coreNames = targetsOf(series, 'cpu', 'usage')
        .filter((t) => /^core\d+$/.test(t))
        .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
        .map((t) => `cpu/${t}/usage`);
      if (have.has('cpu/total/load1')) spec.extras.push({ id: 'load1', label: '1분 부하', kind: 'value', name: 'cpu/total/load1', unit: '' });
      break;
    }
    case 'gpu': {
      const idx = gpuIndices(series, 'gpu');
      const multi = idx.length > 1;
      for (const n of idx) {
        const pre = multi ? `GPU ${n} ` : '';
        if (have.has(`gpu/${n}/usage`)) spec.lines.push(line(`gpu${n}`, multi ? `GPU ${n}` : 'GPU 사용률', [`gpu/${n}/usage`], multi ? Number(n) % 3 : 0));
        for (const [f, label] of [['temp', '온도'], ['power', '전력'], ['fan', '팬']]) {
          if (have.has(`gpu/${n}/${f}`)) spec.extras.push({ id: `gpu${n}-${f}`, label: `${pre}${label}`, kind: 'value', name: `gpu/${n}/${f}`, unit: unitOf(`gpu/${n}/${f}`) });
        }
      }
      break;
    }
    case 'vram': {
      const idx = gpuIndices(series, 'vram');
      const multi = idx.length > 1;
      for (const n of idx) {
        if (have.has(`vram/${n}/usedPct`)) spec.lines.push(line(`vram${n}`, multi ? `GPU ${n}` : '그래픽 메모리', [`vram/${n}/usedPct`], multi ? Number(n) % 3 : 0));
        if (have.has(`vram/${n}/used`)) {
          // Macs have no `total`: the memory is shared with RAM.
          spec.extras.push({ id: `vram${n}-used`, label: multi ? `GPU ${n} 사용량` : '사용량', kind: 'usedTotal', names: [`vram/${n}/used`, `vram/${n}/total`] });
        }
      }
      break;
    }
    case 'ram': {
      spec.lines = keep(['ram/main/usedPct']).map((n) => line('ram', 'RAM 사용률', [n]));
      if (have.has('ram/main/used')) spec.extras.push({ id: 'ram-used', label: '사용량', kind: 'usedTotal', names: ['ram/main/used', 'ram/main/total'] });
      if (have.has('ram/main/swapUsed')) spec.extras.push({ id: 'ram-swap', label: '스왑', kind: 'value', name: 'ram/main/swapUsed', unit: 'B' });
      if (have.has('ram/main/pressure')) spec.extras.push({ id: 'ram-pressure', label: '메모리 압력', kind: 'value', name: 'ram/main/pressure', unit: '%' });
      break;
    }
    case 'disk': {
      spec.lines = keep(['disk/all/readRate']).map((n) => line('disk-read', '읽기', [n], 0)).concat(
        keep(['disk/all/writeRate']).map((n) => line('disk-write', '쓰기', [n], 1)),
      );
      const vols = targetsOf([...have], 'disk', 'usedPct').filter((t) => t !== 'all');
      spec.volumeRows = vols.map((v) => line(`vol-${v}`, v, [`disk/${v}/usedPct`]));
      spec.meterRows = spec.volumeRows;
      spec.extras = vols.map((v) => ({ id: `vol-${v}-size`, label: v, kind: 'usedTotal', names: [`disk/${v}/used`, `disk/${v}/total`] }));
      spec.unit = spec.lines.length ? 'B/s' : '%';
      break;
    }
    case 'net': {
      const all = targetsOf(series, 'net', 'rxRate').concat(targetsOf(series, 'net', 'txRate').filter((t) => !targetsOf(series, 'net', 'rxRate').includes(t)));
      const main = mainInterfaces(all);
      const shown = opts.expanded ? all : main;
      spec.hidden = all.length - main.length;
      const multi = shown.length > 1;
      shown.forEach((ifc, i) => {
        const tag = multi ? ` ${ifc}` : '';
        const v = i % 3;
        if (have.has(`net/${ifc}/rxRate`)) spec.lines.push(line(`net-${ifc}-rx`, `받기${tag}`, [`net/${ifc}/rxRate`], v));
        if (have.has(`net/${ifc}/txRate`)) spec.lines.push(line(`net-${ifc}-tx`, `보내기${tag}`, [`net/${ifc}/txRate`], (v + 1) % 3));
      });
      spec.unit = 'B/s';
      break;
    }
    case 'fan': {
      const fans = targetsOf(series, 'fan', 'rpm');
      const multi = fans.length > 1;
      spec.lines = limited(fans.map((n, i) => line(`fan${n}`, multi ? `팬 ${Number(n) + 1}` : '팬 속도', [`fan/${n}/rpm`], i % 3)));
      spec.unit = 'rpm';
      break;
    }
    case 'temp': {
      const sensors = targetsOf(series, 'temp', 'celsius');
      const sensorLines = sensors.map((s, i) => line(`temp-${s}`, s, [`temp/${s}/celsius`], (i + 1) % 3));
      const lead = sensors.length > 1 ? [line('temp-max', '가장 높은 센서', sensors.map((s) => `temp/${s}/celsius`), 0, 'max')] : [];
      spec.lines = lead.concat(limited(sensorLines.slice(0, opts.expanded ? sensorLines.length : DEFAULT_LINE_LIMIT - lead.length)));
      if (!opts.expanded && sensorLines.length + lead.length > spec.lines.length) spec.hidden = sensorLines.length + lead.length - spec.lines.length;
      else if (opts.expanded) spec.hidden = 0;
      spec.meterRows = sensorLines.length ? sensorLines : null;
      spec.unit = '°C';
      break;
    }
    case 'power': {
      const targets = targetsOf(series, 'power', 'watts');
      const order = ['system', 'cpu', 'gpu'];
      targets.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
      const label = { system: '시스템', cpu: 'CPU', gpu: 'GPU' };
      spec.lines = targets.map((t, i) => line(`power-${t}`, label[t] ?? t, [`power/${t}/watts`], i % 3));
      spec.unit = 'W';
      break;
    }
    case 'battery': {
      spec.lines = keep(['battery/main/percent']).map((n) => line('battery', '배터리', [n]));
      if (have.has('battery/main/charging')) spec.extras.push({ id: 'charging', label: '충전', kind: 'charging', name: 'battery/main/charging' });
      if (have.has('battery/main/health')) spec.extras.push({ id: 'bat-health', label: '배터리 상태', kind: 'value', name: 'battery/main/health', unit: '%' });
      break;
    }
    default:
      break; // procs: drawn by the registered renderer
  }
  void names;
  return spec;
}

/**
 * The lines one device contributes to a compare chart (spec 7.2). `[]` = this device cannot show it.
 * @param {string} chip @param {'rx'|'tx'|undefined} sub
 * @param {{series:string[]|null}} device
 * @returns {LineSpec[]}
 */
export function compareLines(chip, sub, device) {
  const series = device.series;
  if (!series) return [];
  const have = availableNames(series);
  switch (chip) {
    case 'cpu':
      return have.has('cpu/total/usage') ? [line('cpu', 'CPU', ['cpu/total/usage'])] : [];
    case 'gpu': {
      const idx = gpuIndices(series, 'gpu').filter((n) => have.has(`gpu/${n}/usage`));
      return idx.map((n, i) => line(`gpu${n}`, `GPU ${n}`, [`gpu/${n}/usage`], i % 3));
    }
    case 'vram': {
      const idx = gpuIndices(series, 'vram').filter((n) => have.has(`vram/${n}/usedPct`));
      return idx.map((n, i) => line(`vram${n}`, `GPU ${n}`, [`vram/${n}/usedPct`], i % 3));
    }
    case 'ram':
      return have.has('ram/main/usedPct') ? [line('ram', 'RAM', ['ram/main/usedPct'])] : [];
    case 'disk': {
      // "Main volume": the first internal volume the device lists (the collectors only list internal fixed ones).
      const vols = targetsOf([...have], 'disk', 'usedPct').filter((t) => t !== 'all');
      return vols.length ? [line(`vol-${vols[0]}`, vols[0], [`disk/${vols[0]}/usedPct`])] : [];
    }
    case 'net': {
      const field = sub === 'tx' ? 'txRate' : 'rxRate';
      const ifs = mainInterfaces(targetsOf(series, 'net', field));
      if (!ifs.length) return [];
      const names = ifs.map((i) => `net/${i}/${field}`);
      return [line(`net-${field}`, sub === 'tx' ? '보내기' : '받기', names, 0, names.length > 1 ? 'sum' : 'single')];
    }
    case 'fan': {
      const fans = targetsOf(series, 'fan', 'rpm');
      return fans.map((n, i) => line(`fan${n}`, `팬 ${Number(n) + 1}`, [`fan/${n}/rpm`], i % 3));
    }
    case 'temp': {
      const names = targetsOf(series, 'temp', 'celsius').map((s) => `temp/${s}/celsius`);
      return names.length ? [line('temp-max', '가장 높은 센서', names, 0, names.length > 1 ? 'max' : 'single')] : [];
    }
    case 'power': {
      if (have.has('power/system/watts')) return [line('power-system', '시스템', ['power/system/watts'])];
      const names = targetsOf(series, 'power', 'watts').map((t) => `power/${t}/watts`);
      return names.length ? [line('power-sum', '합계', names, 0, names.length > 1 ? 'sum' : 'single')] : [];
    }
    case 'battery':
      return have.has('battery/main/percent') ? [line('battery', '배터리', ['battery/main/percent'])] : [];
    default:
      return [];
  }
}

/** The tile sub-keys a chip has in compare mode: network is two charts. @param {string} chip @returns {Array<'rx'|'tx'|undefined>} */
export function compareSubs(chip) {
  return chip === 'net' ? ['rx', 'tx'] : [undefined];
}

/** Unit of a compare chart. @param {string} chip */
export function compareUnit(chip) {
  return chip === 'disk' ? '%' : chipUnit(chip);
}

// ---------------------------------------------------------------- forms

/**
 * Forms a tile can take. `cores` is for CPU only; the process list has one form; compare charts
 * draw lines or one bar row per device.
 * @param {string} chip @param {string} mode @returns {string[]}
 */
export function allowedForms(chip, mode) {
  if (chip === 'procs') return ['list'];
  if (mode === 'compare') return ['line', 'meter'];
  return chip === 'cpu' ? ['line', 'meter', 'number', 'cores'] : ['line', 'meter', 'number'];
}

/** Default form per metric and mode (spec 7.3: chosen by the screen maker). @param {string} chip @param {string} mode @returns {string} */
export function defaultForm(chip, mode) {
  if (chip === 'procs') return 'list';
  if (mode === 'compare') return 'line';
  switch (chip) {
    case 'disk':
      return 'meter'; // volume bars read better than a time line
    case 'battery':
    case 'fan':
    case 'temp':
    case 'power':
      return 'number'; // one value that matters, with a small trend
    default:
      return 'line';
  }
}

/** The form to draw: the requested one when allowed, else the default. @param {string} chip @param {string} mode @param {string|undefined} requested */
export function effectiveForm(chip, mode, requested) {
  return requested && allowedForms(chip, mode).includes(requested) ? requested : defaultForm(chip, mode);
}

/** @param {string} chip @returns {boolean} */
export function isChip(chip) {
  return CHIP_KEYS.includes(chip);
}

/** All value names a chip spec needs history for. @param {ChipSpec} spec @param {string} form @returns {string[]} */
export function specNames(spec, form) {
  const out = new Set();
  for (const l of spec.lines) for (const n of l.names) out.add(n);
  if (form === 'cores') for (const n of spec.coreNames) out.add(n);
  return [...out];
}
