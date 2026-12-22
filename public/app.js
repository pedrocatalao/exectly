// Exectly UI: plain DOM and native ES modules (one per area, in js/), no build step. One page, with what's selected in the query:
//   /?org=<login>&repo=<id>&wf=<id>&show=scheduled&status=failed
// and pages that open in a modal over it:
//   /s/<id>       one schedule          /new?repo=<id>&workflow=<id>   a new schedule
//   /chain/<id>   one chain             /chain/new, /notify
// The router (js/router.js) lists the page's paths.

// Every area, so each sets up what it listens for (dropdowns, keys, live updates) before the first render.
import './js/core.js';
import './js/format.js';
import './js/status.js';
import './js/dropdown.js';
import './js/activity.js';
import './js/chainFlow.js';
import './js/chainForm.js';
import './js/chains.js';
import './js/data.js';
import './js/dialogs.js';
import './js/flow.js';
import './js/home.js';
import './js/layout.js';
import './js/modals.js';
import './js/notify.js';
import './js/scheduleForm.js';
import './js/schedules.js';
import './js/stats.js';
import './js/version.js';
import './js/workflowFiles.js';
import { boot, showStars } from './js/router.js';

showStars();

boot();
