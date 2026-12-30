// Warning, top-process and spec panels (T13). One entry point:
//
//   import { install } from '/panels/index.js';
//   const uninstall = install(window.fleetDash);
//
// What it plugs into (web/README.md): the top-bar slot `bell`, the per-card slot
// `[data-card-slot="warnings"]`, the tile renderer of the `procs` chip, `setSpecCardOpener`,
// `setStorageHealthProvider`, and the live events `warning` and `procs` and the time selection.
// Style sheet: /panels/panels.css (link it after /styles/tiles.css).

import { installProcs } from './procs-ui.js';
import { installSpecCard } from './spec-ui.js';
import { installStorageHealth } from './storage-ui.js';
import { installWarnings } from './warnings-ui.js';

/**
 * @param {{store:any, api:any, bus:any, clock:{now():number}}} fleetDash the same object as `window.fleetDash`
 * @returns {() => void} uninstall
 */
export function install(fleetDash) {
  const { store, api, bus, clock } = fleetDash;
  if (!store || !api || !bus || !clock) throw new TypeError('install(fleetDash): store, api, bus and clock are required');
  const parts = [
    installWarnings({ store, api, bus, clock }),
    installProcs({ store, api, bus }),
    installSpecCard({ store, clock }),
    installStorageHealth({ clock }),
  ];
  let done = false;
  return function uninstall() {
    if (done) return;
    done = true;
    for (const p of parts.reverse()) p.destroy();
  };
}
