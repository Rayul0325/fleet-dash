// Text and shape of the "value state" flag next to a number (legend, meter row, big number).
// Pure: no DOM. States are encoded with words and a shape, never colour alone.

import { VALUE_LABELS } from './contract.js';
import { UNSUPPORTED_KIND_TEXT } from './classify.js';
import { formatClock } from './format.js';

/**
 * @param {import('./tile-model.js').LineValue} value @param {number} now
 * @param {{text:string, kind?:string}|null} [away] the device is not online (see classify.awayNotice): a row that
 *   still holds a number says so instead of presenting it as current. A value that has no number
 *   (unsupported, never) keeps its own flag.
 * @returns {{valueText:string|null, flagText:string|null, flagTitle:string|null, icon:'warn'|'dash'|'dots'|'ring'|null}}
 *   `valueText` replaces the number when there is none to show.
 */
export function legendFlag(value, now, away = null) {
  if (away && value.state !== 'unsupported' && value.state !== 'kind' && value.state !== 'never') {
    return { valueText: null, flagText: away.text, flagTitle: awayTitle(away.kind, value.value !== null), icon: 'ring' };
  }
  switch (value.state) {
    case 'unsupported':
      return { valueText: '', flagText: VALUE_LABELS.unsupported, flagTitle: '이 기기는 이 값을 낼 수 없습니다', icon: 'dash' };
    case 'kind':
      return { valueText: '', flagText: UNSUPPORTED_KIND_TEXT, flagTitle: '이 기기는 맥도 윈도우도 아니어서 측정하지 않습니다', icon: 'dash' };
    case 'never':
      return { valueText: '', flagText: VALUE_LABELS.neverConnected, flagTitle: '이 기기는 아직 한 번도 연결되지 않았습니다', icon: 'dots' };
    case 'failed': {
      const when = lastGoodText(value.lastGoodAt, now);
      return {
        valueText: null,
        flagText: when ? `${VALUE_LABELS.failed} · ${when}` : VALUE_LABELS.failed,
        flagTitle: when ? `이번에 읽지 못했습니다. 마지막으로 정상이던 때: ${when}` : '이번에 읽지 못했습니다',
        icon: 'warn',
      };
    }
    case 'pending':
      return { valueText: '', flagText: '읽는 중…', flagTitle: null, icon: null };
    default:
      return { valueText: null, flagText: null, flagTitle: null, icon: null };
  }
}

/**
 * Tooltip of the away flag: why the row is not a current reading, by device status and by whether a
 * number is shown (a number is only the last one received; without one nothing is claimed about it).
 * @param {string|undefined} kind `deviceNotice` kind @param {boolean} hasNumber
 * @returns {string}
 */
export function awayTitle(kind, hasNumber) {
  const cause = kind === 'unreachable' ? '기기가 응답하지 않아' : kind === 'auth_failed' ? '기기가 접속을 거부해' : kind === 'connecting' ? '기기에 연결하는 중이라' : '';
  if (hasNumber) return `지금 값이 아닙니다. ${cause ? `${cause} ` : ''}마지막으로 받은 값입니다`;
  // without a number the cause is not claimed (the read may have failed before the device went away),
  // except while connecting, where no value has arrived yet in this connection
  return kind === 'connecting' ? `${cause} 아직 받은 값이 없습니다` : '받은 값이 없습니다';
}

/**
 * The state that styles a row: an away device's number is not a current reading whatever its value
 * state was, so the row is styled by the away mark alone ('away' clears the failed / pending look).
 * @param {import('./tile-model.js').LineValue} value @param {{text:string}|null} [away]
 * @returns {string}
 */
export function displayState(value, away = null) {
  return away && value.state !== 'unsupported' && value.state !== 'kind' && value.state !== 'never' ? 'away' : value.state;
}

/**
 * Clock text of the last good read: `12:03`, with the date when it is not today.
 * @param {number|null} at @param {number} now
 * @returns {string|null}
 */
export function lastGoodText(at, now) {
  if (typeof at !== 'number') return null;
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return `${formatClock(at, { withDate: !sameDay })} 마지막 정상`;
}

/**
 * How full a meter / per-core bar is, 0..1. `null` when the value has no number (failed without a
 * previous number, pending, unsupported): such a bar is not drawn at all. A real 0 is `0` and keeps
 * its visible stub, so a missing value never looks like a real zero.
 * @param {number|null} value @param {number} max
 * @returns {number|null}
 */
export function barFraction(value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !(max > 0)) return null;
  return Math.max(0, Math.min(1, value / max));
}
