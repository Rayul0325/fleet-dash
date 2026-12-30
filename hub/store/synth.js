// Synthetic but realistic device load for the size measurement (not a test file).
import { rng } from './testutil.js';
/** The six devices of the project with plausible core, GPU, fan and sensor counts. */
export const DEVICES = [
  { id: 'm02', cores: 32, mac: true, gpus: 1, fans: 2, temps: 28 },
  { id: 'm01', cores: 10, mac: true, gpus: 1, fans: 2, temps: 22 },
  { id: 'm03', cores: 18, mac: true, gpus: 1, fans: 2, temps: 24 },
  { id: 'win1', cores: 32, mac: false, gpus: 2, fans: 0, temps: 0 },
  { id: 'win2', cores: 24, mac: false, gpus: 1, fans: 0, temps: 0 },
  { id: 'win3', cores: 24, mac: false, gpus: 1, fans: 0, temps: 0 },
];
/** Value names a device of this shape would send, hub-computed ones included. */
export function namesFor(d) {
  const n = ['cpu/total/usage'];
  if (d.mac) n.push('cpu/total/load1', 'ram/main/pressure', 'battery/main/percent', 'battery/main/charging', 'battery/main/health');
  for (let i = 0; i < d.cores; i++) n.push(`cpu/core${i}/usage`);
  for (let g = 0; g < d.gpus; g++) n.push(`gpu/${g}/usage`, `vram/${g}/used`, `vram/${g}/usedPct`, ...(d.mac ? [] : [`gpu/${g}/temp`, `gpu/${g}/power`, `gpu/${g}/fan`, `vram/${g}/total`]));
  n.push('ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/usedPct', 'disk/all/readRate', 'disk/all/writeRate', 'uptime/main/seconds');
  for (const v of d.mac ? ['Macintosh HD', 'Data', 'Preboot'] : ['C:', 'D:', 'E:']) n.push(`disk/${v}/used`, `disk/${v}/total`, `disk/${v}/usedPct`);
  n.push('ssd/disk0/health', 'ssd/disk0/wear');
  for (const i of d.mac ? ['en0', 'en1', 'utun4', 'bridge0'] : ['Ethernet', 'Wi-Fi', 'Tailscale']) n.push(`net/${i}/rxRate`, `net/${i}/txRate`);
  for (let f = 0; f < d.fans; f++) n.push(`fan/${f}/rpm`);
  for (let t = 0; t < d.temps; t++) n.push(`temp/sensor${t}/celsius`);
  if (d.mac) n.push('power/system/watts', 'power/cpu/watts', 'power/gpu/watts');
  return n;
}
/** @returns {(d: object, names: string[]) => Record<string, number>} sample generator: random walks, rounded like real tool output */
export function makeSource(seed = 1) {
  const r = rng(seed);
  const state = new Map();
  return (d, names) => {
    const out = {};
    for (const nm of names) {
      let v = state.get(d.id + nm);
      const [fam, , field] = nm.split('/');
      if (v === undefined) v = fam === 'ram' || fam === 'vram' || fam === 'disk' ? 1e9 + r() * 5e10 : r() * 60 + 5;
      if (field === 'usage') v = Math.max(0, Math.min(100, v + (r() - 0.5) * 20));
      else if (field === 'total') v = v;
      else if (field === 'usedPct') v = Math.max(0, Math.min(100, (v > 100 ? 40 : v) + (r() - 0.5) * 2));
      else if (field === 'rxRate' || field === 'txRate' || field === 'readRate' || field === 'writeRate') v = r() < 0.7 ? Math.floor(r() * 5e3) : Math.floor(r() * 5e7);
      else if (field === 'rpm') v = Math.round(1200 + r() * 40);
      else if (field === 'celsius' || field === 'temp') v = v + (r() - 0.5) * 2;
      else if (field === 'watts' || field === 'power') v = Math.abs(v + (r() - 0.5) * 6);
      else if (field === 'seconds') v = v + 2;
      else if (field === 'used' || field === 'swapUsed') v = Math.floor(v + (r() - 0.5) * 2e6);
      else if (field === 'health' || field === 'charging') v = 0;
      else v = v + (r() - 0.5) * 2;
      state.set(d.id + nm, v);
      out[nm] = field === 'usage' || field === 'celsius' || field === 'watts' || field === 'load1' || field === 'usedPct' ? Math.round(v * 10) / 10 : Math.round(v);
    }
    return out;
  };
}
