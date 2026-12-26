// Hourly stats and the nightly summary, built only from the attempt
// log. Pure: records in, message text out.
const {format} = require('date-fns');
const {NOT_CHECKS, loginStopState} = require('./failures');
const rescheduleCap = require('./reschedule-cap');
const {describePause} = require('./pause');

const OK = new Set(['no-slots', 'rescheduled']);

function time(record) {
    return new Date(record.timestamp).getTime();
}

function checksIn(records, from, to) {
    return records.filter(record => !NOT_CHECKS.has(record.status) &&
        time(record) >= from.getTime() && time(record) < to.getTime());
}

function lastWith(records, field) {
    return [...records].reverse().find(record => !NOT_CHECKS.has(record.status) && record[field] !== undefined);
}

function minOf(values) {
    const present = values.filter(value => typeof value === 'string').sort();
    return present.length ? present[0] : null;
}

// {ok, failed, byKind: {kind: n}}. Unconfirmed reschedules count as failed.
function tally(checks) {
    const byKind = {};
    let ok = 0;
    for (const record of checks) {
        if (OK.has(record.status)) { ok++; continue; }
        const kind = record.status === 'unconfirmed' ? 'unconfirmed' : (record.kind || 'unknown');
        byKind[kind] = (byKind[kind] || 0) + 1;
    }
    const failed = Object.values(byKind).reduce((a, b) => a + b, 0);
    return {ok, failed, byKind};
}

function describeKinds(byKind) {
    return Object.entries(byKind).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([kind, n]) => `${kind} ${n}`).join(', ');
}

// 'paused since …', 'auto', 'notify-only (<reason>)', 'stopped (login)' or 'unknown'
// (no reading yet). pause: the Account's Pause (pause.js), or null.
function currentMode(records, {now, reserve, cooldownHours, configHash, pause}) {
    if (pause) return describePause(pause);
    if (loginStopState(records, configHash).stopped) return 'stopped (login)';
    const last = [...records].reverse().find(record => !NOT_CHECKS.has(record.status) && record.status !== 'error' &&
        record.remaining !== undefined);
    if (!last) return 'unknown';
    const cap = rescheduleCap.assess(records, {remaining: last.remaining, bookedDate: last.bookedDate || null},
        {now, reserve, cooldownHours});
    return cap.canReschedule ? 'auto' : `notify-only (${cap.reason})`;
}

function stateLines(records, options) {
    const booked = lastWith(records, 'bookedDate');
    const reading = lastWith(records, 'remaining');
    const remaining = reading && typeof reading.remaining === 'number' ? reading.remaining : 'unknown';
    return [
        `Booked: ${booked && booked.bookedDate ? booked.bookedDate : 'unknown'}, remaining ${remaining}, Reserve ${options.reserve}`,
        `Mode: ${currentMode(records, options)}`,
    ];
}

/**
 * @param options {from, to, now, reserve, cooldownHours, configHash}
 */
function hourlyStats(records, options) {
    const checks = checksIn(records, options.from, options.to);
    const {ok, failed, byKind} = tally(checks);
    const candidate = minOf(checks.map(record => record.candidateDate));
    const earliest = minOf(checks.map(record => record.earliestDate));
    return [
        `Hourly stats ${format(options.from, 'HH:mm')}-${format(options.to, 'HH:mm')}`,
        `Checks: ${ok} ok, ${failed} failed${failed ? ` (${describeKinds(byKind)})` : ''}`,
        `Candidate date: ${candidate || 'none'} (raw earliest: ${earliest || 'none'})`,
        ...stateLines(records, options),
    ].join('\n');
}

// The best Candidate dates that had times, each with its earliest time.
function bestCandidates(checks, n = 3) {
    const best = new Map();
    for (const record of checks) {
        if (!record.candidateDate || record.closestDate !== record.candidateDate || !record.closestTime) continue;
        const known = best.get(record.candidateDate);
        if (!known || record.closestTime < known) best.set(record.candidateDate, record.closestTime);
    }
    return [...best.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, n).map(([date, t]) => `${date} ${t}`);
}

function nightlySummary(records, options) {
    const checks = checksIn(records, options.from, options.to);
    const {ok, failed, byKind} = tally(checks);
    const inWindow = records.filter(record => time(record) >= options.from.getTime() && time(record) < options.to.getTime());
    const made = inWindow.filter(record => record.status === 'rescheduled').length;
    const manual = inWindow.filter(record => record.status === 'manual-reschedule').length;
    const best = bestCandidates(checks);
    return [
        `Nightly summary ${format(options.from, 'yyyy-MM-dd HH:mm')} - ${format(options.to, 'yyyy-MM-dd HH:mm')}`,
        `Checks: ${checks.length} (${ok} ok, ${failed} failed)`,
        `Failures: ${failed ? describeKinds(byKind) : 'none'}`,
        `Best Candidate dates: ${best.length ? best.join(', ') : 'none'}`,
        `Reschedules made: ${made}${manual ? ` (+${manual} by hand)` : ''}`,
        ...stateLines(records, options),
    ].join('\n');
}

module.exports = {hourlyStats, nightlySummary, currentMode, tally, bestCandidates};
