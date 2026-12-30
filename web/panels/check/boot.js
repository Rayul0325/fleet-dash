// Installs the panels into the real screen (the skeleton is loaded by /app/main.js just before this
// script runs; module scripts run in document order). Only for the check page of web/panels.
import { install } from '../index.js';

const fleetDash = /** @type {any} */ (window).fleetDash;
if (!fleetDash) throw new Error('window.fleetDash is missing: /app/main.js did not run first');
/** @type {any} */ (window).__panels = { uninstall: install(fleetDash) };
