// Starts Reschedule counting afresh (new appointment or Account): appends a `reset`
// entry to the Account's attempt log. The portal's own remaining-count still applies.
require('dotenv').config();
const {appendAttempt} = require('./attempt-state');
const config = require('./config');

try {
    const settings = config.loadSettings();
    const {paths} = config.loadAccount(config.findAccount(settings.DATA_DIR));
    appendAttempt('reset', {path: paths.attemptLog});
    console.log(`Appended a reset entry to ${paths.attemptLog}. Reschedules logged before it no longer count toward the cap.`);
} catch (err) {
    console.error(err.message);
    process.exitCode = 1;
}
