// Check page script: installs the saved-views list and the edit mode into the real screen
// (window.fleetDash is created synchronously by /app/main.js, which runs before this module).
import { install as installViews } from '/views/index.js';
import { install as installEdit } from './index.js';

const offViews = installViews(window.fleetDash);
const offEdit = installEdit(window.fleetDash);
window.__uninstallAll = () => { offEdit(); offViews(); };
