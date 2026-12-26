// Reschedule cap policy (docs/adr/0001-reschedule-cap-policy.md). Pure: given the
// attempt log and this Check's portal reading, decides what to reconcile, what to
// alert about and whether an automatic Reschedule is allowed.

// The portal's Reschedule limit per appointment. Only the log-side bound uses it;
// the portal's own remaining-count always wins when it is lower.
const LIMIT = 3;
const SPENDS = new Set(['rescheduled', 'unconfirmed', 'manual-reschedule']);
// Entries that are not a Check: bookkeeping and dry runs never carry a usable reading.
const NOT_CHECKS = new Set(['manual-reschedule', 'released', 'reset', 'dry-run', 'login-stop', 'login-cleared']);

function parseReserve(value) {
    if (value === undefined || value === '') return 1;
    const reserve = Number(value);
    if (!Number.isInteger(reserve) || reserve < 1) {
        throw new Error(`RESERVE must be a whole number of at least 1 (got "${value}")`);
    }
    return reserve;
}

function parseCooldownHours(value) {
    if (value === undefined || value === '') return 12;
    const hours = Number(value);
    if (!Number.isFinite(hours) || hours < 0) {
        throw new Error(`RESCHEDULE_COOLDOWN_HOURS must be a number of at least 0 (got "${value}")`);
    }
    return hours;
}

function sinceReset(records) {
    let start = 0;
    records.forEach((record, i) => { if (record.status === 'reset') start = i + 1; });
    return records.slice(start);
}

function hasReading(record) {
    return !NOT_CHECKS.has(record.status) && typeof record.remaining === 'number';
}

/**
 * @param records  attempt-log records (all of them; only those since the last reset count)
 * @param reading  {remaining: number|null, bookedDate: string|null} read in this Check
 * @param options  {now, reserve, cooldownHours}
 * @returns {{reconcile: string[], alerts: string[], logSpent: number, effectiveRemaining: number|null,
 *            canReschedule: boolean, reason: string|null, alertedDate: string|null}}
 */
function assess(records, reading, options) {
    const now = new Date(options.now === undefined ? Date.now() : options.now).getTime();
    const {reserve, cooldownHours} = options;
    const log = sinceReset(records);
    const reconcile = [];
    const alerts = [];
    const remaining = typeof reading.remaining === 'number' ? reading.remaining : null;

    let logSpent = 0;
    for (const record of log) {
        if (SPENDS.has(record.status)) logSpent++;
        if (record.status === 'released') logSpent--;
    }

    const lastReadingIndex = log.map(hasReading).lastIndexOf(true);
    const lastReading = lastReadingIndex >= 0 ? log[lastReadingIndex] : null;
    // An unconfirmed POST is settled by the first later Check that reads the count.
    const pending = lastReading && lastReading.status === 'unconfirmed' ? lastReading : null;
    const checks = log.filter(record => !NOT_CHECKS.has(record.status));
    const previousCheck = checks[checks.length - 1];

    if (remaining !== null) {
        let released = 0;
        if (pending && remaining >= pending.remaining) {
            reconcile.push('released');
            released = 1;
            logSpent--;
            alerts.push(`The unconfirmed reschedule did not count on the portal (remaining is still ${remaining}). It is released.`);
        }
        if (lastReading) {
            let known = lastReading.remaining + released;
            for (const record of log.slice(lastReadingIndex)) {
                if (SPENDS.has(record.status)) known--;
                if (record.status === 'released') known++;
            }
            if (remaining < known) {
                const drop = known - remaining;
                for (let i = 0; i < drop; i++) reconcile.push('manual-reschedule');
                logSpent += drop;
                alerts.push(`Portal remaining attempts dropped from ${known} to ${remaining} without the bot: recorded ${drop} manual reschedule(s).`);
            } else if (remaining > known && (lastReading.remaining !== remaining || SPENDS.has(lastReading.status))) {
                alerts.push(`Portal shows ${remaining} remaining attempt(s) but the log expected ${known}. Using the lower of the portal count and the log count.`);
            }
        } else if (remaining !== LIMIT - logSpent) {
            alerts.push(`Portal shows ${remaining} remaining attempt(s) but the log implies ${LIMIT - logSpent}. Using the lower of the two.`);
        }
    } else {
        if (!previousCheck || previousCheck.remaining !== null) {
            alerts.push('Could not read the remaining reschedule attempts from the portal. Automatic rescheduling is off until it can be read again (notify-only).');
        }
        const lastBooked = [...log].reverse().find(record => typeof record.bookedDate === 'string');
        if (!pending && reading.bookedDate && lastBooked && lastBooked.bookedDate !== reading.bookedDate) {
            reconcile.push('manual-reschedule');
            logSpent++;
            alerts.push(`Booked appointment changed from ${lastBooked.bookedDate} to ${reading.bookedDate} without the bot: recorded a manual reschedule.`);
        }
    }

    const effectiveRemaining = remaining === null ? null : Math.min(remaining, LIMIT - logSpent);

    const spendTimes = log.filter(record => SPENDS.has(record.status)).map(record => new Date(record.timestamp).getTime());
    if (reconcile.includes('manual-reschedule')) spendTimes.push(now);
    const lastSpend = spendTimes.length ? Math.max(...spendTimes) : null;

    let reason = null;
    if (remaining === null) reason = 'count-unreadable';
    else if (effectiveRemaining <= reserve) reason = 'reserve';
    else if (lastSpend !== null && now - lastSpend < cooldownHours * 60 * 60 * 1000) reason = 'cooldown';

    const alerted = [...log].reverse().find(record =>
        typeof record.alertedDate === 'string' && record.bookedDate === reading.bookedDate);

    return {
        reconcile,
        alerts,
        logSpent,
        effectiveRemaining,
        canReschedule: reason === null,
        reason,
        alertedDate: alerted ? alerted.alertedDate : null,
    };
}

function describeReason(reason) {
    return {
        'count-unreadable': 'the remaining attempts could not be read',
        'reserve': 'only the Reserve is left',
        'cooldown': 'a reschedule happened within the cool-down',
    }[reason] || reason;
}

module.exports = {LIMIT, assess, parseReserve, parseCooldownHours, describeReason};
