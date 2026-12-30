// Exercises both vendored libraries; the screen check reads `window.__vendor` and the policy reports.
import uPlot from '/vendor/uplot/uPlot.esm.js';

const result = { uplot: null, gridstack: null, errors: [] };
try {
  const u = new uPlot({ width: 320, height: 120, series: [{}, { stroke: '#2f6fed', width: 2 }] }, [[1, 2, 3, 4], [1, 3, 2, 4]], document.getElementById('plot'));
  u.setData([[1, 2, 3, 4], [4, 2, 3, 1]]);
  result.uplot = { canvases: document.querySelectorAll('#plot canvas').length };
} catch (e) {
  result.errors.push(`uplot: ${e && e.message}`);
}
try {
  const grid = window.GridStack.init({ column: 12, cellHeight: 60, float: true, margin: 6 }, '#gs');
  grid.update(grid.engine.nodes[0].el, { w: 6 }); // a resize
  grid.on('change', () => {});
  result.gridstack = {
    items: grid.engine.nodes.length,
    widths: grid.engine.nodes.map((n) => n.w),
    styleElements: document.querySelectorAll('style').length,
  };
} catch (e) {
  result.errors.push(`gridstack: ${e && e.message}`);
}
window.__vendor = result;
