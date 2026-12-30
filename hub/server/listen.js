// Where the hub listens (spec 9): always 127.0.0.1, plus the machine's Tailscale IPv4 address when
// it has one. Never 0.0.0.0 and never any other interface. In development mode only 127.0.0.1.
//
// The Tailscale address is looked up when the hub starts and again every 30 s while it runs (hub.js,
// `watchAddresses`): a hub that came up before Tailscale opens that address as soon as it exists.

import { networkInterfaces } from 'node:os';

export const LOOPBACK_ADDRESS = '127.0.0.1';

/**
 * Is this IPv4 address inside 100.64.0.0/10 (the range Tailscale hands out)?
 * @param {unknown} address
 * @returns {boolean}
 */
export function isTailscaleRangeAddress(address) {
  if (typeof address !== 'string') return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (m === null) return false;
  const [a, b, c, d] = [m[1], m[2], m[3], m[4]].map(Number);
  if ([a, b, c, d].some((x) => x > 255)) return false;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Does this interface name mark a tunnel / Tailscale interface (`utun*` on macOS, `tailscale*`)?
 * A carrier-grade-NAT address on Wi-Fi or Ethernet (`en0`, `eth0`, ...) is not Tailscale's.
 * @param {string} name
 * @returns {boolean}
 */
export function isTunnelInterfaceName(name) {
  return /^(tailscale|utun\d*$)/i.test(name);
}

/**
 * Find the Tailscale IPv4 address from a `os.networkInterfaces()`-shaped object: an address of
 * 100.64.0.0/10 on an interface whose name marks a tunnel (`isTunnelInterfaceName`), and on no other
 * interface. Exactly one address is ever returned (the first such one).
 * @param {Record<string, Array<{address: string, family: string|number, internal?: boolean}>|undefined>} interfaces
 * @returns {string|null}
 */
export function findTailscaleAddress(interfaces) {
  /** @type {Array<{name: string, address: string}>} */
  const found = [];
  for (const [name, list] of Object.entries(interfaces ?? {})) {
    for (const info of list ?? []) {
      const v4 = info.family === 'IPv4' || info.family === 4;
      if (v4 && !info.internal && isTunnelInterfaceName(name) && isTailscaleRangeAddress(info.address)) found.push({ name, address: info.address });
    }
  }
  if (found.length === 0) return null;
  return found[0].address;
}

/**
 * The exact list of addresses to bind.
 * @param {{dev?: boolean, interfaces?: () => Record<string, any>}} [options]
 *   `interfaces` is injectable (default `os.networkInterfaces`)
 * @returns {{addresses: string[], tailscale: string|null, note: string|null}}
 *   `note` is a Korean sentence for the log when only the loopback address is used
 */
export function resolveListenAddresses(options = {}) {
  if (options.dev) {
    return { addresses: [LOOPBACK_ADDRESS], tailscale: null, note: '개발 모드라서 이 컴퓨터(127.0.0.1)에서만 열었습니다.' };
  }
  let interfaces;
  try {
    interfaces = (options.interfaces ?? networkInterfaces)();
  } catch {
    interfaces = {};
  }
  const tailscale = findTailscaleAddress(interfaces);
  if (tailscale === null) {
    return {
      addresses: [LOOPBACK_ADDRESS],
      tailscale: null,
      note: '테일스케일 주소를 찾지 못해 이 컴퓨터(127.0.0.1)에서만 열었습니다. 테일스케일이 켜지면 잠시 뒤(30초 안팎) 그 주소로도 저절로 열립니다.',
    };
  }
  return { addresses: [LOOPBACK_ADDRESS, tailscale], tailscale, note: null };
}
