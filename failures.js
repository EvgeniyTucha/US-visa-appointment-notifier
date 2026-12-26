// Failed Checks: error kinds, live alerts once per Failure streak, and
// the Login stop. Pure: works on attempt-log records (attempt-state.js).

const KINDS = ['login', 'portal-down', 'page-changed', 'timeout', 'unexpected'];
// Failed Checks of one kind in a row before a live alert. portal-down never alerts.
const ALERT_AFTER = {'login': 1, 'page-changed': 1, 'unexpected': 1, 'timeout': 5, 'portal-down': Infinity};
const LOGIN_STOP_AFTER = 2;
const MESSAGE_MAX = 200;
// Entries that are not a Check: they neither break nor extend a Failure streak.
const NOT_CHECKS = new Set(['manual-reschedule', 'released', 'reset', 'dry-run', 'login-stop', 'login-cleared']);
const LOGIN_MARKERS = new Set(['login-stop', 'login-cleared']);
const PORTAL_DOWN = /net::ERR_|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/i;

// A failure whose kind the code knows where it is thrown (a missing selector is
// page-changed, a rejected sign-in is login, a 5xx is portal-down).
class CheckError extends Error {
    constructor(message, kind = 'page-changed') {
        super(message);
        this.name = 'CheckError';
        this.kind = kind;
    }
}

function shortMessage(err) {
    const text = String((err && err.message) || err || 'Unknown error').split('\n')[0].trim();
    return text.length > MESSAGE_MAX ? text.slice(0, MESSAGE_MAX - 1) + '…' : text;
}

function classify(err) {
    const message = shortMessage(err);
    if (err && KINDS.includes(err.kind)) return {kind: err.kind, message};
    if (err && err.name === 'TimeoutError') return {kind: 'timeout', message};
    if (PORTAL_DOWN.test(String(err && err.message))) return {kind: 'portal-down', message};
    return {kind: 'unexpected', message};
}

// The failed Checks since the last Check that did not fail. Old error entries
// without a kind stay in the streak but match no kind.
function failureStreak(records) {
    const checks = records.filter(record => !NOT_CHECKS.has(record.status));
    let i = checks.length;
    while (i > 0 && checks[i - 1].status === 'error') i--;
    return checks.slice(i);
}

// Whether a failed Check of `kind`, about to be logged after `records`, sends a
// live alert: its kind reached its threshold in a row, and the streak's last alert
// (if any) was about another kind.
function shouldAlert(records, kind) {
    const streak = failureStreak(records);
    let run = 1;
    for (let i = streak.length - 1; i >= 0 && streak[i].kind === kind; i--) run++;
    if (run < (ALERT_AFTER[kind] || 1)) return false;
    const lastAlert = [...streak].reverse().find(record => record.alerted === true);
    return !lastAlert || lastAlert.kind !== kind;
}

function formatAlert({kind, message}) {
    return `Check failed (${kind}): ${message}`;
}

// Login stop: on while the last login-stop entry is not followed by login-cleared.
// `clear` is true when config.env changed since the stop was recorded.
function loginStopState(records, configHash) {
    const last = [...records].reverse().find(record => LOGIN_MARKERS.has(record.status));
    if (!last || last.status === 'login-cleared') return {stopped: false, clear: false};
    if (configHash === undefined || last.configHash === configHash) return {stopped: true, clear: false, since: last.timestamp};
    return {stopped: false, clear: true};
}

// After the latest entry: were the last LOGIN_STOP_AFTER Checks login failures,
// with no Login stop or clear in between?
function shouldStopLogin(records) {
    let count = 0;
    for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i];
        if (LOGIN_MARKERS.has(record.status)) break;
        if (NOT_CHECKS.has(record.status)) continue;
        if (record.status !== 'error' || record.kind !== 'login') break;
        count++;
    }
    return count >= LOGIN_STOP_AFTER;
}

module.exports = {KINDS, ALERT_AFTER, LOGIN_STOP_AFTER, NOT_CHECKS, CheckError, classify, failureStreak,
    shouldAlert, formatAlert, loginStopState, shouldStopLogin};
