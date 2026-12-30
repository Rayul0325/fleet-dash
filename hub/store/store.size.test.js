import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../contract.js';
import { setup, BASE } from './testutil.js';
import { DEVICES, namesFor, makeSource } from './synth.js';

// 6 devices (one with 32 cores, ~450 distinct names across them), measured on a synthetic but
// realistic load, then extrapolated to 30 days with the real bucket sizes.
test('size: 6 devices x 30 days stays far below the 2 GB target (measured bytes per bucket)', (t) => {
  const env = setup(t, { autoMaintain: false });
  const src = makeSource(11);
  const all = DEVICES.map((d) => ({ d, names: namesFor(d) }));
  const MINUTES = 20;
  for (let i = 0; i < MINUTES * 30; i++) {
    const ts = BASE + i * 2000;
    for (const a of all) {
      env.feed(a.d.id, ts, src(a.d, a.names));
      if (i % 30 === 0) {
        const row = (n, k) => ({ name: `Process ${n} Helper (Renderer)`, pid: 1000 + n + k, cpu: 80 - n * 10, ram: 3e8 - n * 1e7, gpu: null });
        env.store.saveProcs(a.d.id, ts, { cpu: [0, 1, 2, 3, 4].map((n) => row(n, 1)), ram: [0, 1, 2, 3, 4].map((n) => row(n, 2)), gpu: null });
      }
    }
  }
  env.store.close();
  const st = env.another().stats();
  const per = {
    mid: st.payloadBytes.mid / st.rows.mid,
    long: st.payloadBytes.long / st.rows.long,
    procs: st.payloadBytes.procs / st.rows.procs,
  };
  assert.equal(st.rows.mid, 6 * MINUTES * 6);
  assert.equal(st.rows.long, 6 * MINUTES);
  assert.equal(st.rows.procs, 6 * MINUTES);

  // rows kept per device with the default retention: 48 h of 10 s buckets, 30 d of 1 min buckets and snapshots
  const rowsPerDevice = {
    mid: DEFAULTS.midRetentionMs / DEFAULTS.midBucketMs,
    long: (DEFAULTS.retentionDays * 86_400_000) / DEFAULTS.longBucketMs,
    procs: (DEFAULTS.retentionDays * 86_400_000) / DEFAULTS.procsHistoryIntervalMs,
  };
  const payload = 6 * (rowsPerDevice.mid * per.mid + rowsPerDevice.long * per.long + rowsPerDevice.procs * per.procs);
  const measuredPayload = st.payloadBytes.mid + st.payloadBytes.long + st.payloadBytes.procs;
  const fileFactor = st.fileBytes / measuredPayload; // page and index overhead as measured
  const estimate = payload * fileFactor;
  const mb = (x) => (x / 1e6).toFixed(0);
  console.log(
    [
      `names per device: ${all.map((a) => `${a.d.id}=${a.names.length}`).join(' ')}`,
      `measured over ${MINUTES} min: ${st.rows.mid} x 10 s rows, ${st.rows.long} x 1 min rows, ${st.rows.procs} snapshots, file ${st.fileBytes} bytes`,
      `payload bytes per bucket: 10 s ${per.mid.toFixed(0)}, 1 min ${per.long.toFixed(0)}, snapshot ${per.procs.toFixed(0)}; file/payload factor ${fileFactor.toFixed(2)}`,
      `estimate for 6 devices, 30 days: ${mb(estimate)} MB (target ${mb(DEFAULTS.dbSizeTargetBytes)} MB)`,
    ].join('\n'),
  );
  assert.ok(estimate < DEFAULTS.dbSizeTargetBytes / 2, `estimate ${mb(estimate)} MB is not at least 2x under the target`);
  assert.ok(per.long < 28 * 100 + 8, 'a 1 minute bucket with ~100 values must be far below the uncompressed 28 bytes per value');
});
