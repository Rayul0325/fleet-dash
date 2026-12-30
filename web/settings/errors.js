// What a failed request says on screen: every documented error code (spec 10.1) gets a plain Korean
// explanation with the next step, shown next to where it happened. The hub's own message is kept and
// shown beside it, and the code is shown small, for support. Pure: no DOM.

/** @typedef {'add'|'remove'|'rename'|'color'|'order'|'helper'|'rule'|'retention'|'general'} ErrorContext */
/**
 * @typedef {{code:string, message:string, hubMessage:string|null, hubOnly:boolean, reread:boolean, status:number}} Explained
 */

/** Codes the hub documents (spec 10.1), plus `network` for "no answer at all". */
export const DOCUMENTED_CODES = Object.freeze([
  'invalid_name', 'unknown_host_name', 'duplicate', 'duplicate_name', 'cannot_remove_self',
  'not_found', 'hub_only', 'confirm_required', 'bad_request',
]);

const GENERIC = '요청을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';

/** @type {Record<string, string>} */
const MESSAGES = {
  invalid_name: '접속 이름의 형식이 맞지 않습니다. 영문자나 숫자로 시작하고, 영문자·숫자·점(.)·밑줄(_)·하이픈(-)만 써서 64자 안이어야 합니다. 목록에서 골라 추가하면 이 문제는 생기지 않습니다.',
  unknown_host_name: '이 이름은 맥 스튜디오의 SSH 설정에 없습니다. 먼저 맥 스튜디오의 SSH 설정에 이름을 넣은 뒤, 목록을 새로 고쳐서 골라 주세요.',
  duplicate: '이미 화면에 있는 기기입니다. 목록을 새로 고쳐 다시 확인해 주세요.',
  duplicate_name: '같은 이름이 이미 있습니다. 다른 이름을 써 주세요.',
  cannot_remove_self: '이 기기는 대시보드 본체가 돌아가는 컴퓨터 자신이라 삭제할 수 없습니다.',
  not_found: '그 기기를 찾을 수 없습니다. 다른 곳에서 이미 삭제했을 수 있어 최신 목록을 다시 불러왔습니다.',
  hub_only: '이 화면은 맥 스튜디오가 아닌 곳에서 열려 있어 바꿀 수 없습니다. 맥 스튜디오에서 이 화면을 열거나, 맥 스튜디오에서 명령으로 바꿔 주세요.',
  confirm_required: '보관 기간을 줄이려면 지워질 기록을 확인하는 절차가 필요합니다.',
  network: '본체와 연결되지 않아 바꾸지 못했습니다. 연결 상태를 확인하고 다시 시도해 주세요.',
};

/** `bad_request` says different things depending on what was being changed. @type {Record<string, string>} */
const BAD_REQUEST_BY_CONTEXT = {
  rename: '이름을 저장하지 못했습니다. 1자 이상 40자 이하인지, 줄바꿈이 없는지 확인해 주세요.',
  color: '색을 바꾸지 못했습니다. 목록에 있는 색 중에서 다시 골라 주세요.',
  order: '순서를 바꾸지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
  add: '기기를 추가하지 못했습니다. 목록에서 이름을 다시 골라 주세요.',
  remove: '기기를 삭제하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
  helper: '보조 프로그램을 다시 설치하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
  rule: '경고 기준을 저장하지 못했습니다. 기준값과 지속 시간이 범위 안의 숫자인지 확인해 주세요.',
  retention: '보관 기간을 바꾸지 못했습니다. 1일부터 365일 사이의 정수인지 확인해 주세요.',
};

/**
 * @param {unknown} err an `ApiError` of web/app/api.js (`status`, `code`, `message`, `detail`) or anything thrown
 * @param {ErrorContext} [context]
 * @returns {Explained}
 */
export function explainError(err, context = 'general') {
  const e = /** @type {any} */ (err);
  const code = typeof e?.code === 'string' && e.code ? e.code : 'bad_request';
  const status = Number.isFinite(e?.status) ? e.status : 0;
  const hubMessage = typeof e?.message === 'string' && e.message.trim() ? e.message.trim() : null;
  let message;
  if (code === 'bad_request') message = BAD_REQUEST_BY_CONTEXT[context] ?? '요청 내용이 올바르지 않아 처리하지 못했습니다. 입력을 확인하고 다시 해 주세요.';
  else message = MESSAGES[code] ?? GENERIC;
  const showHub = code !== 'network' && hubMessage !== null && hubMessage !== message;
  return {
    code,
    message,
    hubMessage: showHub ? hubMessage : null,
    hubOnly: code === 'hub_only',
    reread: code === 'not_found' || code === 'duplicate',
    status,
  };
}

/**
 * The answer of "reinstall the helper" is a 200 with `ok:false` and a `reason` when it could not be done.
 * @param {{ok?:boolean, reason?:string, message?:string}|null|undefined} result
 * @returns {{ok:boolean, message:string}}
 */
export function explainHelperResult(result) {
  if (result?.ok === true) return { ok: true, message: cleanText(result.message) || '보조 프로그램을 다시 설치했습니다.' };
  /** @type {Record<string, string>} */
  const byReason = {
    not_needed: '이 기기에는 보조 프로그램이 필요하지 않습니다.',
    unreachable: '기기가 응답하지 않아 설치하지 못했습니다. 기기가 켜져 있고 연결된 뒤에 다시 눌러 주세요.',
    auth_failed: '기기가 접속을 거부해 설치하지 못했습니다. 위의 안내대로 접속을 먼저 확인해 주세요.',
    unsupported: '지원하지 않는 종류의 기기라 설치할 수 없습니다.',
    failed: '보조 프로그램을 설치하지 못했습니다. 이유는 기기 줄에 적혀 있습니다.',
    stopped: '기기 측정이 멈춰 있어 설치하지 못했습니다. 잠시 뒤 다시 시도해 주세요.',
  };
  const base = byReason[result?.reason ?? ''] ?? '보조 프로그램을 설치하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
  const hub = cleanText(result?.message);
  return { ok: false, message: hub && hub !== base ? `${base} (본체의 설명: ${hub})` : base };
}

/** @param {unknown} s */
function cleanText(s) {
  return typeof s === 'string' ? s.trim() : '';
}
