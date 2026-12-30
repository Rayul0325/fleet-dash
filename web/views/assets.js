// Loading a module's own stylesheet from its own folder, so `install()` is all an integrator has to
// call. The page's policy allows same-origin stylesheets; a `<link>` the page already carries is not added twice.

/**
 * @param {string} href absolute URL (build it with `new URL('./x.css', import.meta.url).href`)
 * @returns {void}
 */
export function ensureStylesheet(href) {
  const present = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) => /** @type {HTMLLinkElement} */ (l).href === href);
  if (present) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.fleetDashModule = 'true';
  document.head.appendChild(link);
}

/** Does `window` look like a phone-sized screen? (spec 7.6: 640px and below) */
export const PHONE_QUERY = '(max-width: 640px)';
