// Plain-Korean output of the live check: an aligned table (double-width Korean characters handled) and
// the per-device detail blocks. Pure text in, text out.

/**
 * How many terminal columns a character takes: 2 for Hangul, CJK and full-width forms, 0 for combining
 * marks and zero-width joiners, 1 otherwise.
 * @param {number} cp code point
 */
function charWidth(cp) {
  if (cp === 0x200d || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

/** Display width in terminal columns. @param {string} s */
export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(/** @type {number} */ (ch.codePointAt(0)));
  return w;
}

/**
 * Pad to a display width.
 * @param {string} s @param {number} width @param {'left'|'right'} [align]
 */
export function padWidth(s, width, align = 'left') {
  const gap = Math.max(0, width - displayWidth(s));
  return align === 'right' ? ' '.repeat(gap) + s : s + ' '.repeat(gap);
}

/**
 * Cut to a display width, adding `...` when something was cut.
 * @param {string} s @param {number} width
 */
export function clipWidth(s, width) {
  if (displayWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of String(s)) {
    const cw = charWidth(/** @type {number} */ (ch.codePointAt(0)));
    if (w + cw > width - 3) break;
    out += ch;
    w += cw;
  }
  return `${out}...`;
}

/**
 * An ASCII-bordered table; every line has the same display width.
 * @param {string[]} headers
 * @param {string[][]} rows
 * @param {{align?: Array<'left'|'right'>}} [options]
 * @returns {string}
 */
export function renderTable(headers, rows, options = {}) {
  const align = options.align ?? [];
  const widths = headers.map((h, i) => Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ''))));
  const line = (cells, head = false) => `| ${cells.map((c, i) => padWidth(c ?? '', widths[i], head ? 'left' : (align[i] ?? 'left'))).join(' | ')} |`;
  const rule = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
  return [rule, line(headers, true), rule, ...rows.map((r) => line(r)), rule].join('\n');
}

/** @param {number|null|undefined} ms @returns {string} */
export function fmtSeconds(ms) {
  return ms === null || ms === undefined ? '-' : `${(ms / 1000).toFixed(1)}초`;
}

/** @param {number|null|undefined} bytes */
export function fmtBytes(bytes) {
  if (typeof bytes !== 'number') return '-';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
}

const STATUS_KO = { online: '연결됨', unreachable: '응답 없음', auth_failed: '접속 거부', connecting: '연결 중', unsupported: '지원하지 않는 종류', unknown: '알 수 없음' };
const KIND_KO = { mac: '맥', windows: '윈도우', unsupported: '미지원', unknown: '-' };

/** @param {any} d a DeviceVerdict @returns {string} */
function intervalCell(d) {
  const s = d.samples;
  if (s.avgMs === null) return '-';
  return `${(s.avgMs / 1000).toFixed(2)} / ${(s.minMs / 1000).toFixed(2)} / ${(s.maxMs / 1000).toFixed(2)}`;
}

/** @param {any} d @returns {string} */
function costCell(d) {
  if (d.kind !== 'mac' || !d.cost) return '-';
  const pct = d.cost.steadyPct ?? d.cost.sincePct;
  return typeof pct === 'number' ? `${pct.toFixed(2)}%` : '재지 못함';
}

/** @param {any} d @returns {string} */
function helperCell(d) {
  if (d.kind !== 'mac' || !d.helper) return '-';
  return d.helper.state === 'installed' ? '설치됨' : d.helper.state === 'failed' ? '실패' : d.helper.state === 'pending' ? '설치 중' : d.helper.state;
}

/**
 * The summary table, one row per device.
 * @param {any[]} devices DeviceVerdicts
 * @returns {string}
 */
export function renderSummaryTable(devices) {
  const headers = ['기기', '종류', '상태', '판정', '연결까지', '표본 수', '간격 평균/최소/최대(초)', '보조 프로그램', '수집기 부담'];
  const rows = devices.map((d) => [
    d.id,
    KIND_KO[d.kind ?? 'unknown'] ?? String(d.kind),
    STATUS_KO[d.finalStatus] ?? d.finalStatus,
    d.pass ? '통과' : '실패',
    d.onlineAtMs !== null ? fmtSeconds(d.onlineAtMs) : d.unreachableAtMs !== null ? `${fmtSeconds(d.unreachableAtMs)}(응답 없음)` : '-',
    String(d.samples.count),
    intervalCell(d),
    helperCell(d),
    costCell(d),
  ]);
  return renderTable(headers, rows, { align: ['left', 'left', 'left', 'left', 'right', 'right', 'right', 'left', 'right'] });
}

/** @param {Array<{name: string, last: number|null}>} list */
const listNames = (list) => (list.length === 0 ? '없음' : list.map((x) => `${x.name}${typeof x.last === 'number' ? `=${Math.round(x.last * 10) / 10}` : ''}`).join(', '));

/**
 * The detail block of one device.
 * @param {any} d a DeviceVerdict
 * @returns {string}
 */
export function renderDeviceBlock(d) {
  const out = [];
  out.push(`${d.pass ? '[통과]' : '[실패]'} ${d.id}${d.owner ? ` - ${d.owner}` : ''}`);
  for (const c of d.checks) {
    const tag = c.ok ? (c.severity === 'note' ? '참고' : '통과') : (c.severity === 'note' ? '주의' : '실패');
    out.push(`  ${c.ok ? ' ' : '>'} ${tag}  ${c.label}: ${c.detail}`);
  }
  if (d.series.length > 0) out.push(`  알린 값 이름 ${d.series.length}개${d.conditions && Object.keys(d.conditions).length > 0 ? ` (조건: ${Object.entries(d.conditions).map(([k, v]) => `${k}=${v ? '예' : '아니오'}`).join(', ')})` : ''}`);
  if (d.helper) {
    out.push(`  보조 프로그램이 낸 값 - 팬: ${listNames(d.helper.delivered.fan ?? [])}`);
    out.push(`    온도: ${listNames(d.helper.delivered.temp ?? [])}`);
    out.push(`    전력: ${listNames(d.helper.delivered.power ?? [])}`);
    out.push(`    SSD: ${listNames(d.helper.delivered.ssd ?? [])}`);
    out.push(`    코어별 CPU: ${(d.helper.delivered.cores ?? []).length}개`);
  }
  if (d.procs.sample) {
    const names = (rows) => (rows ?? []).map((r) => r.name).join(', ') || '-';
    out.push(`  프로그램 목록(마지막): CPU순 ${names(d.procs.sample.cpu)} / 메모리순 ${names(d.procs.sample.ram)} / GPU순 ${d.procs.sample.gpu === null ? '(없음)' : names(d.procs.sample.gpu)}`);
  }
  if (d.spec.values) {
    const s = d.spec.values;
    out.push(`  사양 카드: ${[`기종 ${s.model ?? '알 수 없음'}`, `칩 ${s.chip ?? '알 수 없음'}`, `코어 ${s.cores ?? '알 수 없음'}`, `RAM ${typeof s.ramTotal === 'number' ? `${Math.round(s.ramTotal / 1024 ** 3)}GB` : '알 수 없음'}`, `그래픽 ${Array.isArray(s.gpus) && s.gpus.length > 0 ? s.gpus.map((g) => g.name ?? '알 수 없음').join(' + ') : '알 수 없음'}`, `${s.osName ?? '알 수 없음'} ${s.osVersion ?? ''}`.trim()].join(' / ')}`);
    out.push(`    알 수 없는 항목: ${d.spec.unknown.length === 0 ? '없음' : d.spec.unknown.join(', ')}`);
  }
  if (d.cost) out.push(`  부담 측정 방법: ${d.cost.method ?? '-'}`);
  return out.join('\n');
}

/**
 * Side checks (Windows nothing written, Mac folder only, nothing left running) as readable lines.
 * @param {Array<{ok: boolean, device: string, label: string, detail: string}>} checks
 * @returns {string}
 */
export function renderSideChecks(checks) {
  if (checks.length === 0) return '  (없음)';
  return checks
    .map((c) => {
      const mark = c.ok ? '통과' : c.severity === 'note' ? '주의' : '실패';
      return `  ${c.ok ? ' ' : '>'} ${mark}  ${c.device} - ${c.label}: ${c.detail}`;
    })
    .join('\n');
}

/**
 * The whole report.
 * @param {any} result the object `runCheck` returns
 * @returns {string}
 */
export function renderReport(result) {
  const out = [];
  out.push(`실기기 점검 결과 (${result.startedAtText}, 관찰 ${result.watchSeconds}초)`);
  out.push('');
  out.push('1) 기기별 판정표');
  out.push(renderSummaryTable(result.devices));
  out.push('');
  out.push('2) 기기별 자세한 내용');
  for (const d of result.devices) {
    out.push(renderDeviceBlock(d));
    out.push('');
  }
  out.push('3) 윈도우 기기에 아무것도 쓰지 않았는지 (점검 전 / 후 읽기 전용 목록 비교)');
  out.push(renderSideChecks(result.windowsChecks));
  out.push('');
  out.push('4) 맥에는 보조 프로그램 폴더만 남았는지, 남은 프로세스가 없는지');
  out.push(renderSideChecks(result.macChecks));
  out.push('');
  out.push('5) 점검용 본체가 내려간 뒤');
  out.push(renderSideChecks(result.stopChecks));
  out.push('');
  const failing = result.devices.filter((d) => !d.pass).map((d) => d.id);
  const failingSide = [...result.windowsChecks, ...result.macChecks, ...result.stopChecks].filter((c) => !c.ok && c.severity !== 'note');
  out.push(result.pass
    ? '종합: 통과 - 응답하는 기기는 모두 기대대로이고, 응답 없는 기기는 응답 없음으로 잡혔으며, 기기에 남긴 것이 없습니다.'
    : `종합: 실패 - 문제가 있는 기기: ${failing.length === 0 ? '없음' : failing.join(', ')}${failingSide.length > 0 ? ` / 문제가 있는 부가 점검 ${failingSide.length}건` : ''}.`);
  return out.join('\n');
}
