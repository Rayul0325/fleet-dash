// Moving a device up or down the list (spec 3.1 `order`). Pure: gives the PATCH bodies to send.

/**
 * `order` values that make `id` move by `delta` places (-1 up, +1 down).
 * - Distinct order values: the two neighbours swap their values (two changes, gaps stay as they are).
 * - Equal values somewhere (a tie): the whole list is numbered 0, 1, 2, ... in its new sequence and only
 *   the devices whose number changes are returned.
 * @param {Array<{id:string, order:number}>} devices
 * @param {string} id @param {number} delta
 * @returns {Array<{id:string, order:number}>} nothing to do = empty list
 */
export function planMove(devices, id, delta) {
  const list = devices.map((d, i) => ({ id: d.id, order: d.order, i })).sort((a, b) => a.order - b.order || a.i - b.i);
  const from = list.findIndex((d) => d.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= list.length || delta === 0) return [];
  const orders = list.map((d) => d.order);
  if (new Set(orders).size === orders.length) {
    return [
      { id: list[from].id, order: list[to].order },
      { id: list[to].id, order: list[from].order },
    ];
  }
  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next.map((d, n) => ({ id: d.id, order: n })).filter((p) => list.find((d) => d.id === p.id)?.order !== p.order);
}

/**
 * The sequence of ids after applying patches (for a quick check and for the "moved to place N" message).
 * @param {Array<{id:string, order:number}>} devices @param {Array<{id:string, order:number}>} patches
 */
export function sequenceAfter(devices, patches) {
  const byId = new Map(patches.map((p) => [p.id, p.order]));
  return devices
    .map((d, i) => ({ id: d.id, order: byId.has(d.id) ? /** @type {number} */ (byId.get(d.id)) : d.order, i }))
    .sort((a, b) => a.order - b.order || a.i - b.i)
    .map((d) => d.id);
}
