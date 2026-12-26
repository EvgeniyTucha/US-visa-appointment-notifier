const fs = require('node:fs');
const path = require('node:path');
const {TextDecoder} = require('node:util');

// Check outcomes, plus bookkeeping entries for the Reschedule cap (see docs/adr/0001):
// `manual-reschedule` and `released` reconcile the log with the portal count,
// `reset` starts counting afresh for a new appointment. `login-stop` and
// `login-cleared` record the Login stop (failures.js).
const STATUSES = new Set(['error', 'dry-run', 'rescheduled', 'no-slots', 'unconfirmed',
    'manual-reschedule', 'released', 'reset', 'login-stop', 'login-cleared']);
const BOOKKEEPING = ['manual-reschedule', 'released', 'reset', 'login-stop', 'login-cleared'];
const AVAILABILITY_STATUSES = new Set(['rescheduled', 'no-slots', 'unconfirmed']);
// `kind`, `message` and `alerted` describe a failed Check; `configHash` a Login stop.
// Every field is optional, so older entries stay valid.
const EXTRA_FIELDS = ['remaining', 'bookedDate', 'alertedDate', 'earliestDate', 'candidateDate',
    'kind', 'message', 'alerted', 'configHash'];
const COOLDOWN_MS = 30 * 60 * 1000;

// The log lives in the Account folder (docs/adr/0003); there is no default path.
function logPath(options) {
    if (!options.path) throw new TypeError('The attempt log path is required');
    return options.path;
}

function appendAttempt(status, options = {}) {
    if (!STATUSES.has(status)) throw new TypeError('Invalid attempt status');
    const timestamp = new Date(options.now === undefined ? Date.now() : options.now).toISOString();
    const record = {timestamp, status};
    if (AVAILABILITY_STATUSES.has(status) && options.availability) {
        record.closestDate = options.availability.closestDate;
        record.closestTime = options.availability.closestTime;
    }
    for (const field of EXTRA_FIELDS) {
        if (options[field] !== undefined) record[field] = options[field];
    }
    fs.appendFileSync(logPath(options), JSON.stringify(record) + '\n', 'utf8');
}

function isNullable(value, type) {
    return value === undefined || value === null || typeof value === type;
}

// Reads and validates the whole log. Throws on anything malformed; a missing log is empty.
function readRecords(options = {}) {
    let content;
    try {
        content = new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(logPath(options)));
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    if (content === '') return [];
    const lines = content.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines.map(line => {
        const record = JSON.parse(line);
        if (!record || typeof record !== 'object' || Array.isArray(record) ||
            !STATUSES.has(record.status) || typeof record.timestamp !== 'string' ||
            !isNullable(record.remaining, 'number') || !isNullable(record.bookedDate, 'string') ||
            !isNullable(record.alertedDate, 'string') || !isNullable(record.earliestDate, 'string') ||
            !isNullable(record.candidateDate, 'string') || !isNullable(record.kind, 'string') ||
            !isNullable(record.message, 'string') || !isNullable(record.alerted, 'boolean') ||
            !isNullable(record.configHash, 'string')) {
            throw new Error('Invalid attempt record');
        }
        const date = new Date(record.timestamp);
        if (!Number.isFinite(date.getTime()) || date.toISOString() !== record.timestamp) {
            throw new Error('Invalid attempt timestamp');
        }
        return record;
    });
}

// Blocks a Check before the browser opens. The Reschedule cap itself needs the
// portal count, so it is decided during the Check (reschedule-cap.js).
function checkGuard(options = {}) {
    try {
        const now = new Date(options.now === undefined ? Date.now() : options.now).getTime();
        if (!Number.isFinite(now)) throw new Error('Invalid current time');
        const records = readRecords(options).filter(record => !BOOKKEEPING.includes(record.status));
        if (records.length >= 3 && records.slice(-3).every(record => record.status === 'error') &&
            now - new Date(records[records.length - 1].timestamp).getTime() < COOLDOWN_MS) {
            return {blocked: true, reason: 'errors'};
        }
        return {blocked: false, reason: null};
    } catch (error) {
        return {blocked: true, reason: 'invalid-log'};
    }
}

module.exports = {appendAttempt, checkGuard, readRecords, STATUSES};
