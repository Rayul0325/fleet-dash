// Check page glue: the real screen (web/app/main.js has run and made window.fleetDash) plus the settings module.
import { install } from './index.js';

window.fleetDashSettings = { uninstall: install(window.fleetDash) };
