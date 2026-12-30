// Path data for the small chart of the big-number form (an SVG polyline per run of points).
// Pure: no DOM. A gap in the data is a break between two paths; a value of zero is drawn on the
// baseline, a missing value is not drawn at all.

import { segmentize } from './series.js';

/**
 * @param {ReadonlyArray<import('./series.js').Point>} points
 * @param {{step:number, xMin:number, xMax:number, yMax:number, width:number, height:number, pad?:number}} o
 * @returns {string[]} one SVG path `d` per gap-free run
 */
export function sparkPaths(points, o) {
  const pad = o.pad ?? 2;
  const spanX = o.xMax - o.xMin;
  if (!(spanX > 0) || !(o.yMax > 0)) return [];
  const px = (ts) => ((ts - o.xMin) / spanX) * o.width;
  const py = (v) => pad + (1 - Math.max(0, Math.min(1, v / o.yMax))) * (o.height - pad * 2);
  const f = (n) => Math.round(n * 100) / 100;
  const paths = [];
  for (const seg of segmentize(points.filter((p) => p[0] >= o.xMin && p[0] <= o.xMax), o.step)) {
    if (seg.length === 1) {
      const [x, y] = [px(seg[0][0]), py(seg[0][1])];
      paths.push(`M${f(x)} ${f(y)}h0.01`); // a lone point is drawn as a dot (round caps)
    } else {
      paths.push(seg.map((p, i) => `${i ? 'L' : 'M'}${f(px(p[0]))} ${f(py(p[1]))}`).join(''));
    }
  }
  return paths;
}
