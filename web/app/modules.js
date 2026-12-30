// Registers the feature modules into the screen. Runs right after `app/main.js` (module scripts run in
// document order), so `window.fleetDash` exists and the screen has been built but has not read any state yet.
//
// Order matters: the saved-views list first, then the edit mode (it saves through the same controller),
// then settings and the warning/process/spec panels. One module failing to start must not take the others
// down, so each install is guarded; a failure is printed to the console (the screen check treats that as an error).

import { install as installViews } from '/views/index.js';
import { install as installEdit } from '/edit/index.js';
import { install as installSettings } from '/settings/index.js';
import { install as installPanels } from '/panels/index.js';

const MODULES = [
  ['views', installViews],
  ['edit', installEdit],
  ['settings', installSettings],
  ['panels', installPanels],
];

function start() {
  const fleetDash = /** @type {any} */ (window).fleetDash;
  if (!fleetDash) {
    console.error('fleet-dash: window.fleetDash is missing; /app/main.js did not run first');
    return;
  }
  /** @type {Array<[string, () => void]>} */
  const installed = [];
  /** @type {string[]} */
  const failed = [];
  for (const [name, install] of MODULES) {
    try {
      installed.push([name, install(fleetDash)]);
    } catch (err) {
      failed.push(name);
      console.error(`fleet-dash: the ${name} module could not start`, err);
    }
  }
  fleetDash.modules = {
    installed: installed.map(([n]) => n),
    failed,
    /** Take every module out again (newest first). */
    uninstall() {
      for (const [, off] of [...installed].reverse()) off();
      installed.length = 0;
    },
  };
}

start();
