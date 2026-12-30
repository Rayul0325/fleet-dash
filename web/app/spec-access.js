// Which devices need an extra way to open their spec card. The card header of the automatic by-device layout
// has a spec button; the by-metric and compare layouts open the card from the device chip (hover, long press).
// A hand-made by-device layout has neither a card header nor chip hover, so the screen offers one button per
// device in a small row above the grid. No DOM.

/**
 * @param {{mode:string, handMade:boolean, tiles:{deviceId?:string|null}[], devices:{id:string}[]}} o
 *   `devices` in screen order (the selected devices)
 * @returns {string[]} device ids
 */
export function specAccessDevices({ mode, handMade, tiles, devices }) {
  if (mode !== 'by-device' || !handMade) return [];
  const withTile = new Set(tiles.map((t) => t.deviceId).filter(Boolean));
  return devices.filter((d) => withTile.has(d.id)).map((d) => d.id);
}
