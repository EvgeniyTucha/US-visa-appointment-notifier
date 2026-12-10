// Candidate date selection (docs/adr/0002). Pure: works on ISO date strings
// (YYYY-MM-DD), which compare correctly as strings.
//
//   const {date, earliest, skipped, reason} = selectCandidateDate(['2030-04-01', ...], {
//       today: '2030-01-10', earliestDateShift: 2, bookedThreshold: '2030-05-30',
//       notifyBefore: '2031-01-01', excludedDates: [{from, to}],
//   });
//
// A date is dropped by the first rule it fails, in this order:
//   excluded  - inside an Excluded dates range (date-rules.json, docs/adr/0005)
//   tooSoon   - earlier than today + earliestDateShift days
//   notEarlier - not before the Booked appointment minus 2 days (bookedThreshold)
//   notBeforeNotify - not before notifyBefore (null: no limit)
// The earliest date left is the Candidate date (null when none is left).
// skipped counts only the dates earlier than the Candidate date (all of them when there is none).

const RULES = ['excluded', 'tooSoon', 'notEarlier', 'notBeforeNotify'];

const LABELS = {
    excluded: 'excluded',
    tooSoon: 'too soon',
    notEarlier: 'not earlier than the Booked appointment - 2 days',
    notBeforeNotify: 'not before the latest date (notifyBefore)',
};

// ISO date plus whole days, in UTC so no DST or time-zone shift can move it.
function addDaysIso(isoDate, days) {
    const date = new Date(isoDate + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() + Number(days));
    return date.toISOString().slice(0, 10);
}

function isExcluded(date, excludedDates = []) {
    return excludedDates.some(({from, to}) => date >= from && date <= to);
}

function selectCandidateDate(dates, {today, earliestDateShift, bookedThreshold, notifyBefore, excludedDates = []}) {
    const sorted = [...new Set(dates)].sort();
    const minDate = addDaysIso(today, earliestDateShift || 0);
    const skipped = {excluded: 0, tooSoon: 0, notEarlier: 0, notBeforeNotify: 0};
    let candidate = null;
    for (const date of sorted) {
        let rule = null;
        if (isExcluded(date, excludedDates)) rule = 'excluded';
        else if (date < minDate) rule = 'tooSoon';
        else if (!(date < bookedThreshold)) rule = 'notEarlier';
        else if (notifyBefore && !(date < notifyBefore)) rule = 'notBeforeNotify';
        if (rule) {
            skipped[rule]++;
            continue;
        }
        candidate = date;
        break;
    }
    return {
        date: candidate,
        earliest: sorted[0] || null,
        total: sorted.length,
        skipped,
        reason: candidate ? null : (sorted.length ? 'no date passes the rules' : 'no dates'),
    };
}

// "2 excluded, 5 too soon" for the dates skipped before (or instead of) the Candidate date.
function describeSkipped(skipped) {
    return RULES.filter(rule => skipped[rule] > 0).map(rule => `${skipped[rule]} ${LABELS[rule]}`).join(', ');
}

// "selected date: 2030-04-01" or "selected date: none (no date passes the rules: 3 excluded, 1 too soon)".
function describeSelection(selection) {
    if (selection.date) {
        const skipped = describeSkipped(selection.skipped);
        return `selected date: ${selection.date}` + (skipped ? ` (skipped ${skipped})` : '');
    }
    const skipped = describeSkipped(selection.skipped);
    return `selected date: none (${selection.reason}${skipped ? `: ${skipped}` : ''})`;
}

module.exports = {selectCandidateDate, describeSkipped, describeSelection, isExcluded, addDaysIso};
