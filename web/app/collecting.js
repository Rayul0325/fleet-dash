// "Still collecting" state of a live chart (pure, no DOM). On a fresh hub or after a device came back, the
// live window holds only seconds of data; a chart with a short stub on its right edge looks broken, so
// the tile says that data is being collected until there is enough to read a line from.

/** A live chart whose data spans less than this is still "collecting". */
export const COLLECTING_SPAN_MS = 30_000;

/**
 * @param {ReadonlyArray<ReadonlyArray<readonly [number, ...number[]]>>} lists points of every line (`[ts, value, ...]`, ts in ms)
 * @param {string} range
 * @returns {boolean} true when the range is live, there is some data, and all of it spans less than `COLLECTING_SPAN_MS`
 */
export function isCollecting(lists, range) {
  if (range !== 'live') return false;
  let first = Infinity;
  let last = -Infinity;
  let any = false;
  for (const list of lists) {
    if (list.length === 0) continue;
    any = true;
    first = Math.min(first, list[0][0]);
    last = Math.max(last, list[list.length - 1][0]);
  }
  return any && last - first < COLLECTING_SPAN_MS;
}

export const COLLECTING_TEXT = '데이터를 모으는 중입니다';
