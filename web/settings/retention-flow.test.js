import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRetentionFlow, formatLocalDateTime, previewText } from './retention-flow.js';

class ApiErrorLike extends Error {
  constructor(status, code, message, detail = null) { super(message); this.status = status; this.code = code; this.detail = detail; }
}
const DETAIL = { olderThanDays: 7, deviceCount: 4, oldestTs: new Date(2026, 10, 5, 15, 20).getTime() };

/** A fake hub: lowering needs the flag; raising or keeping does not. Every request body is recorded. */
function fakeHub({ current = 30, failWith = null } = {}) {
  const calls = [];
  let days = current;
  return {
    calls,
    get days() { return days; },
    request: async (body) => {
      calls.push(JSON.parse(JSON.stringify(body)));
      if (failWith) throw failWith;
      if (body.retentionDays < days && body.confirmErase !== true) throw new ApiErrorLike(409, 'confirm_required', '확인이 필요합니다', { ...DETAIL, olderThanDays: body.retentionDays });
      days = body.retentionDays;
      return { warningRules: [], retentionDays: days };
    },
  };
}

test('raising applies directly, with no confirmation flag in the request', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  const s = await flow.submit('60');
  assert.equal(s.phase, 'applied');
  assert.deepEqual(hub.calls, [{ retentionDays: 60 }]);
  assert.equal(hub.days, 60);
});

test('lowering: the first request has NO flag, the flow stops at a preview, and nothing changed yet', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  const s = await flow.submit('7');
  assert.equal(s.phase, 'preview');
  assert.deepEqual(hub.calls, [{ retentionDays: 7 }]);
  assert.equal(Object.hasOwn(hub.calls[0], 'confirmErase'), false);
  assert.equal(hub.days, 30, 'the hub value is unchanged while the preview is open');
  assert.equal(s.preview.deviceCount, 4);
  assert.equal(s.preview.olderThanDays, 7);
});

test('confirm sends the flag exactly once, with the same days, and the setting changes', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  await flow.submit('7');
  const s = await flow.confirm();
  assert.equal(s.phase, 'applied');
  assert.deepEqual(hub.calls, [{ retentionDays: 7 }, { retentionDays: 7, confirmErase: true }]);
  assert.equal(hub.days, 7);
  assert.deepEqual(s.applied, { retentionDays: 7 });
});

test('cancel sends nothing at all and the hub keeps its value', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  await flow.submit('7');
  const s = flow.cancel();
  assert.equal(s.phase, 'idle');
  assert.equal(hub.calls.length, 1, 'no second request after cancelling');
  assert.equal(hub.days, 30);
  // a confirm after the cancel is refused: the flag can only follow a visible preview
  const after = await flow.confirm();
  assert.equal(after.phase, 'idle');
  assert.equal(hub.calls.length, 1);
});

test('the flag is never sent from any phase but preview (confirm from idle, applied, error does nothing)', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  await flow.confirm();
  assert.deepEqual(hub.calls, []);
  await flow.submit('60');
  await flow.confirm();
  assert.equal(hub.calls.length, 1);
  assert.equal(hub.calls.some((c) => c.confirmErase === true), false);
  const bad = fakeHub({ failWith: new ApiErrorLike(400, 'bad_request', 'nope') });
  const f2 = createRetentionFlow({ request: bad.request });
  assert.equal((await f2.submit('10')).phase, 'error');
  await f2.confirm();
  assert.equal(bad.calls.length, 1);
});

test('submitting a new number while a preview is open does not send anything (cancel or confirm first)', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  await flow.submit('7');
  await flow.submit('3');
  assert.equal(hub.calls.length, 1);
  assert.equal(flow.state.days, 7);
});

test('a second submit after cancel starts again without the flag', async () => {
  const hub = fakeHub({ current: 30 });
  const flow = createRetentionFlow({ request: hub.request });
  await flow.submit('7');
  flow.cancel();
  await flow.submit('5');
  assert.deepEqual(hub.calls, [{ retentionDays: 7 }, { retentionDays: 5 }]);
  assert.equal(flow.state.phase, 'preview');
  assert.equal(flow.state.days, 5);
});

test('invalid input never reaches the hub', async () => {
  const hub = fakeHub();
  const flow = createRetentionFlow({ request: hub.request });
  for (const bad of ['', '0', '366', 'abc', '3.5']) {
    const s = await flow.submit(bad);
    assert.equal(s.phase, 'idle', bad);
    assert.match(s.invalid, /보관 기간/, bad);
  }
  assert.deepEqual(hub.calls, []);
});

test('errors: a refusal is explained, hub_only is flagged, and no flag was involved', async () => {
  const hubOnly = fakeHub({ failWith: new ApiErrorLike(403, 'hub_only', '본체에서만 바꿀 수 있습니다') });
  const flow = createRetentionFlow({ request: hubOnly.request });
  const s = await flow.submit('60');
  assert.equal(s.phase, 'error');
  assert.equal(s.error.hubOnly, true);
  assert.equal(s.error.code, 'hub_only');
  assert.deepEqual(hubOnly.calls, [{ retentionDays: 60 }]);
});

test('a failed confirmation ends in error, not in a silent success', async () => {
  const calls = [];
  const request = async (body) => {
    calls.push(body);
    if (body.confirmErase) throw new ApiErrorLike(500, 'bad_request', '설정은 바뀌었고 정리는 곧 끝납니다');
    throw new ApiErrorLike(409, 'confirm_required', 'x', DETAIL);
  };
  const flow = createRetentionFlow({ request });
  await flow.submit('7');
  const s = await flow.confirm();
  assert.equal(s.phase, 'error');
  assert.equal(s.error.code, 'bad_request');
  assert.match(s.error.hubMessage, /정리는 곧/);
  assert.equal(calls.length, 2);
});

test('while a request is in flight a second press does nothing (no double send)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const flow = createRetentionFlow({ request: async (b) => { calls.push(b); await gate; return { retentionDays: b.retentionDays }; } });
  const first = flow.submit('60');
  const second = await flow.submit('90');
  assert.equal(second.phase, 'applying');
  release();
  await first;
  assert.equal(calls.length, 1);
});

test('onChange is told about every phase change', async () => {
  const hub = fakeHub({ current: 30 });
  const seen = [];
  const flow = createRetentionFlow({ request: hub.request, onChange: (s) => seen.push(s.phase) });
  await flow.submit('7');
  await flow.confirm();
  assert.deepEqual(seen, ['applying', 'preview', 'applying', 'applied']);
});

test('the preview words say what is erased, for how many devices, since when, in local time; the button says what it does', () => {
  const t = previewText(DETAIL, 7);
  assert.equal(t.headline, '보관 기간을 7일로 줄입니다');
  assert.equal(t.lines[0], '7일보다 오래된 기록 4개 기기분이 지워집니다.');
  assert.match(t.lines[1], /가장 오래된 기록은 2026년 11월 5일 15:20의 것입니다/);
  assert.match(t.lines.join(' '), /되돌릴 수 없습니다/);
  assert.equal(t.confirmLabel, '7일로 줄이고 오래된 기록 지우기');
  assert.match(t.cancelLabel, /바꾸지 않음/);
});

test('the preview with nothing to erase says so and the button does not claim an erasure', () => {
  const t = previewText({ olderThanDays: 20, deviceCount: 0, oldestTs: null }, 20);
  assert.match(t.lines[0], /지워지는 기록은 없습니다/);
  assert.equal(t.confirmLabel, '보관 기간을 20일로 줄이기');
});

test('formatLocalDateTime is the local wall clock', () => {
  assert.equal(formatLocalDateTime(new Date(2026, 0, 2, 3, 4).getTime()), '2026년 1월 2일 03:04');
});
