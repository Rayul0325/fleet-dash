import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveBuffers } from './history.js';
import { LineData } from './line-data.js';
import { countGaps } from './series.js';

const NAME = 'cpu/total/usage';
const pts = (from, to, step) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => [from + i * step, 1, 1, 1]);

test('LineData: a live window filled again with wider-spaced points (after a hub restart) is still one line', async () => {
  const answers = [{ step: 2000, series: { [NAME]: pts(0, 20_000, 2000) } }, { step: 10_000, series: { [NAME]: pts(20_000, 60_000, 10_000) } }];
  const live = new LiveBuffers({ api: { history: async () => answers.shift() } });
  const line = new LineData({ live, history: /** @type {any} */ (null) }, () => {});
  const item = { id: 'a', deviceId: 'a', names: [NAME], agg: /** @type {const} */ ('single') };
  line.configure({ range: 'live', items: [item] });
  await new Promise((r) => setImmediate(r));
  assert.equal(line.gapStep(item), 2000);
  await live.reseed();
  assert.equal(countGaps(line.points(item), line.gapStep(item)), 0);
  // a real outage still breaks it
  live.apply({ deviceId: 'a', ts: 90_000, v: { [NAME]: 1 } });
  assert.equal(countGaps(line.points(item), line.gapStep(item)), 1);
  line.destroy();
});
