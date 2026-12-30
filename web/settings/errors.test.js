import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES } from '../../hub/contract.js';
import { DOCUMENTED_CODES, explainError, explainHelperResult } from './errors.js';

const hubError = (code, message = '본체의 설명', status = 400, detail = null) => ({ name: 'ApiError', code, message, status, detail });

test('the codes handled here are exactly the codes of the hub contract', () => {
  assert.deepEqual([...DOCUMENTED_CODES].sort(), Object.keys(ERROR_CODES).sort());
});

test('every documented code gets a plain Korean explanation of its own, with the hub message and the code kept', () => {
  const seen = new Set();
  for (const code of DOCUMENTED_CODES) {
    const x = explainError(hubError(code, `허브가 한 말 (${code})`, ERROR_CODES[code]), 'general');
    assert.equal(x.code, code);
    assert.match(x.message, /[가-힣]/, code);
    assert.ok(x.message.length > 15, code);
    if (code !== 'bad_request') assert.ok(!seen.has(x.message), `explanation of ${code} is shared`);
    seen.add(x.message);
    assert.equal(x.hubMessage, `허브가 한 말 (${code})`, code);
    assert.doesNotMatch(x.message, /[A-Za-z_]{4,}_[a-z]+/, `${code}: no internal code in the sentence`);
  }
});

test('the eight codes of the settings brief are covered by name', () => {
  for (const code of ['invalid_name', 'unknown_host_name', 'duplicate', 'cannot_remove_self', 'not_found', 'bad_request', 'hub_only', 'confirm_required']) {
    assert.ok(explainError(hubError(code)).message.length > 0, code);
  }
});

test('invalid_name / unknown_host_name / duplicate tell what to do next', () => {
  assert.match(explainError(hubError('invalid_name')).message, /영문자/);
  assert.match(explainError(hubError('unknown_host_name')).message, /SSH 설정/);
  assert.match(explainError(hubError('duplicate')).message, /이미 화면에 있는/);
  assert.match(explainError(hubError('cannot_remove_self')).message, /본체/);
});

test('hub_only is flagged so the screen shows the read-only notice instead of a raw error', () => {
  const x = explainError(hubError('hub_only', 'x', 403), 'rule');
  assert.equal(x.hubOnly, true);
  assert.equal(explainError(hubError('bad_request')).hubOnly, false);
  assert.match(x.message, /맥 스튜디오/);
});

test('not_found and duplicate ask the screen to read the state again', () => {
  assert.equal(explainError(hubError('not_found', 'x', 404)).reread, true);
  assert.equal(explainError(hubError('duplicate', 'x', 409)).reread, true);
  assert.equal(explainError(hubError('invalid_name')).reread, false);
});

test('bad_request is worded for what was being changed', () => {
  const by = (ctx) => explainError(hubError('bad_request'), ctx).message;
  assert.match(by('rename'), /이름/);
  assert.match(by('rule'), /경고 기준/);
  assert.match(by('retention'), /보관 기간/);
  assert.match(by('color'), /색/);
  assert.notEqual(by('rename'), by('rule'));
  assert.match(by('general'), /요청 내용/);
});

test('no answer at all is told as a connection problem, not as a hub error', () => {
  const x = explainError({ name: 'ApiError', code: 'network', message: '본체와 연결할 수 없습니다', status: 0 });
  assert.equal(x.code, 'network');
  assert.match(x.message, /연결/);
  assert.equal(x.hubMessage, null);
});

test('an unknown code or a thrown plain error still produces a sentence', () => {
  assert.match(explainError(hubError('something_new', 'm')).message, /[가-힣]/);
  assert.match(explainError(new Error('boom')).message, /[가-힣]/);
  assert.match(explainError(undefined).message, /[가-힣]/);
  assert.equal(explainError(hubError('something_new', 'm')).hubMessage, 'm');
});

test('the hub message is dropped when it only repeats the explanation', () => {
  const same = explainError(hubError('cannot_remove_self')).message;
  assert.equal(explainError(hubError('cannot_remove_self', same)).hubMessage, null);
});

test('helper results: ok, and every reason of a refused reinstall', () => {
  assert.deepEqual(explainHelperResult({ ok: true, message: '다시 설치했습니다.' }), { ok: true, message: '다시 설치했습니다.' });
  for (const reason of ['not_needed', 'unreachable', 'auth_failed', 'unsupported', 'failed', 'stopped']) {
    const r = explainHelperResult({ ok: false, reason, message: '본체 설명' });
    assert.equal(r.ok, false, reason);
    assert.match(r.message, /[가-힣]/);
    assert.match(r.message, /본체 설명/);
  }
  assert.equal(explainHelperResult({ ok: false, reason: 'unreachable' }).message.includes('본체의 설명'), false);
  assert.equal(explainHelperResult(null).ok, false);
});
