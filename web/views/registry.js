// One saved-view controller per screen (`window.fleetDash`), shared by the views menu and the edit
// mode, whichever is installed first. Counted, so the controller ends with the last module that used it.

import { createViewController } from './controller.js';
import { showToast } from './toast.js';

/** @type {WeakMap<object, {controller:ReturnType<typeof createViewController>, refs:number}>} */
const entries = new WeakMap();

/**
 * @param {{store:any, api:any}} fleetDash
 * @returns {{controller:ReturnType<typeof createViewController>, release():void}}
 */
export function acquireController(fleetDash) {
  let entry = entries.get(fleetDash);
  if (!entry) {
    const controller = createViewController({ store: fleetDash.store, api: fleetDash.api, notify: showToast });
    controller.start();
    entry = { controller, refs: 0 };
    entries.set(fleetDash, entry);
  }
  const e = entry;
  e.refs++;
  let released = false;
  return {
    controller: e.controller,
    release() {
      if (released) return;
      released = true;
      if (--e.refs <= 0) {
        e.controller.dispose();
        entries.delete(fleetDash);
      }
    },
  };
}
