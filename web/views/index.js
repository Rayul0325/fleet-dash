// Saved views ("내 보기", spec 7.5): the list in the top-bar slot `views`.
//
//   import { install } from '/views/index.js';
//   const uninstall = install(window.fleetDash);
//
// It loads its own stylesheet (`/views/views.css`) and needs nothing else from the page: no change to
// index.html is required beyond loading this module after `/app/main.js`.

import { getSlot } from '../app/extensions.js';
import { ensureStylesheet } from './assets.js';
import { acquireController } from './registry.js';
import { mountViewsMenu } from './menu.js';
import { clearToast } from './toast.js';

/**
 * @param {{store:any, api:any}} fleetDash the object `window.fleetDash`
 * @returns {() => void} uninstall: puts the slot back as it was
 */
export function install(fleetDash) {
  const slot = getSlot('views');
  if (!slot) throw new Error('the top bar has no `views` slot');
  ensureStylesheet(new URL('./views.css', import.meta.url).href);
  const { controller, release } = acquireController(fleetDash);
  const placeholder = [...slot.childNodes];
  const menu = mountViewsMenu({ controller, store: fleetDash.store });
  slot.replaceChildren(menu.el);
  return function uninstall() {
    menu.destroy();
    slot.replaceChildren(...placeholder);
    release();
    clearToast();
  };
}
