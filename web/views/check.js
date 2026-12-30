// Check page script: installs the saved-views module into the real screen (window.fleetDash is
// created synchronously by /app/main.js, which runs before this module).
import { install } from './index.js';

window.__uninstallViews = install(window.fleetDash);
