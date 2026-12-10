// Starts Reschedule counting afresh (new appointment): appends a `reset` entry to
// the attempt log. The portal's own remaining-count still applies.
require('dotenv').config();
const {appendAttempt} = require('./attempt-state');
const {ATTEMPT_LOG} = require('./config');

try {
    appendAttempt('reset', {path: ATTEMPT_LOG});
    console.log(`Appended a reset entry to ${ATTEMPT_LOG}. Reschedules logged before it no longer count toward the cap.`);
} catch (err) {
    console.error(err.message);
    process.exitCode = 1;
}
