// Operating hours and booked-date parsing. Both use the process's local time
// zone (set TZ to your zone).
const {parse, isValid} = require('date-fns');

// "HH-HH" in whole hours, end exclusive. A window may wrap past midnight
// ("16-02"); "00-24" means always on.
function parseOperatingHours(value) {
    const match = /^(\d{2})-(\d{2})$/.exec(String(value));
    const start = match && Number(match[1]);
    const end = match && Number(match[2]);
    if (!match || start > 23 || end > 24 || start === end) {
        throw new Error(`OPERATING_HOURS must look like 16-02 (start-end hours, 00-24 for always on), got "${value}"`);
    }
    return {start, end};
}

function isWithinOperatingHours({start, end}, now = new Date()) {
    const hour = now.getHours();
    return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

// The most recent Operating-hours window that has ended by `now`: {from, to}.
// "00-24" is a 24-hour window ending at midnight.
function lastWindow({start, end}, now = new Date()) {
    const to = new Date(now);
    to.setHours(end % 24, 0, 0, 0);
    if (to > now) to.setDate(to.getDate() - 1);
    const hours = (end - start + 24) % 24 || 24;
    const from = new Date(to);
    from.setHours(from.getHours() - hours);
    return {from, to};
}

// The portal shows the booked appointment as "1 April, 2030, 10:00" in the
// consulate's local time. Only the calendar date matters, so it is returned as
// local midnight of that date, with no time-zone conversion.
function parseBookedDate(text) {
    const match = /^(\d{1,2} \w+, \d{4})/.exec(String(text || '').trim());
    if (!match) return null;
    const date = parse(match[1], 'd MMMM, yyyy', new Date(2000, 0, 1));
    return isValid(date) ? date : null;
}

module.exports = {parseOperatingHours, isWithinOperatingHours, lastWindow, parseBookedDate};
