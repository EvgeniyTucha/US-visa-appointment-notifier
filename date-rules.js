// Date rules (docs/adr/0005): Excluded dates, the latest date to
// look at (notifyBefore) and the minimum days from today (earliestDateShift),
// kept in the bot-owned date-rules.json in the Account folder.
//
//   const rules = readDateRules(paths.dateRules);       // defaults when absent; throws DateRulesError when invalid
//   const {rules: next, added} = addExclusions(rules, parseDateList('2027-01-10..2027-01-20'), today);
//   writeDateRules(paths.dateRules, {...next, updatedAt, updatedBy}); // atomic
//
// Dates are ISO strings (YYYY-MM-DD); ranges are inclusive. Everything except
// readDateRules and writeDateRules is pure.
const nodeFs = require('fs');
const path = require('path');
const {addDaysIso} = require('./date-selection');

// The three keys that lived in config.env before ADR 0005.
const LEGACY_KEYS = ['EXCLUDED_DATES', 'NOTIFY_ON_DATE_BEFORE', 'EARLIEST_DATE_SHIFT'];
const DEFAULT_SHIFT = 2;
const MAX_MINDAYS = 60;
const FILE_KEYS = ['excludedDates', 'notifyBefore', 'earliestDateShift', 'updatedAt', 'updatedBy'];

// The file is broken: Checks are skipped and writes refused until it is fixed.
class DateRulesError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DateRulesError';
    }
}

// A command argument the human can correct; the reply shows the message.
class RuleArgError extends Error {}

function defaultRules() {
    return {excludedDates: [], notifyBefore: null, earliestDateShift: DEFAULT_SHIFT, updatedAt: null, updatedBy: null};
}

function isIsoDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// "2027-03-10, 2027-04-01..2027-04-07" -> [{from, to}]. Throws RuleArgError naming the bad entry.
function parseDateList(value) {
    const text = String(value || '').trim();
    if (text === '') return [];
    return text.split(',').map(item => {
        const [from, to = from, ...rest] = item.trim().split('..');
        if (rest.length || !isIsoDate(from) || !isIsoDate(to) || to < from) {
            throw new RuleArgError(`"${item.trim()}" is not a date or range; use YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD, comma-separated`);
        }
        return {from, to};
    });
}

// Sorted, overlapping and touching ranges merged, ranges that ended before today dropped.
function normalizeRanges(ranges, today) {
    const sorted = ranges.filter(range => !today || range.to >= today)
        .map(({from, to}) => ({from, to}))
        .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    const merged = [];
    for (const range of sorted) {
        const last = merged.at(-1);
        if (last && range.from <= addDaysIso(last.to, 1)) {
            if (range.to > last.to) last.to = range.to;
        } else {
            merged.push(range);
        }
    }
    return merged;
}

function overlaps(a, b) {
    return a.from <= b.to && b.from <= a.to;
}

// Returns {rules, past}: past lists the given ranges that had already ended.
function addExclusions(rules, ranges, today) {
    const past = ranges.filter(range => range.to < today);
    return {rules: {...rules, excludedDates: normalizeRanges([...rules.excludedDates, ...ranges], today)}, past};
}

// Removes dates, splitting ranges where needed. removed is false when no excluded date matched.
function removeExclusions(rules, ranges, today) {
    let current = normalizeRanges(rules.excludedDates, today);
    let removed = false;
    for (const cut of ranges) {
        const next = [];
        for (const range of current) {
            if (!overlaps(range, cut)) {
                next.push(range);
                continue;
            }
            removed = true;
            if (range.from < cut.from) next.push({from: range.from, to: addDaysIso(cut.from, -1)});
            if (range.to > cut.to) next.push({from: addDaysIso(cut.to, 1), to: range.to});
        }
        current = next;
    }
    return {rules: {...rules, excludedDates: normalizeRanges(current, today)}, removed};
}

// "none" -> null; a date after today -> that date.
function parseBefore(arg, today) {
    const text = String(arg || '').trim().toLowerCase();
    if (text === 'none') return null;
    if (!isIsoDate(text)) throw new RuleArgError(`Cannot read "${arg || ''}": use /before YYYY-MM-DD, or /before none for no limit.`);
    if (text <= today) throw new RuleArgError(`${text} is not after today: no date could qualify. Use a later date, or /before none.`);
    return text;
}

function parseMinDays(arg) {
    const text = String(arg || '').trim();
    if (!/^\d+$/.test(text) || Number(text) > MAX_MINDAYS) {
        throw new RuleArgError(`Cannot read "${text}": use /mindays with a whole number of days from 0 to ${MAX_MINDAYS}.`);
    }
    return Number(text);
}

// Checks the parsed file; returns the rules with defaults for the optional fields.
function validateRules(data) {
    const fail = message => new DateRulesError(message);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('it must be a JSON object');
    const unknown = Object.keys(data).filter(key => !FILE_KEYS.includes(key));
    if (unknown.length) throw fail(`unknown key(s): ${unknown.join(', ')}`);
    const rules = defaultRules();
    if (data.excludedDates !== undefined) {
        if (!Array.isArray(data.excludedDates)) throw fail('excludedDates must be a list of {"from", "to"}');
        rules.excludedDates = data.excludedDates.map(range => {
            if (!range || !isIsoDate(range.from) || !isIsoDate(range.to) || range.to < range.from) {
                throw fail(`excludedDates has an invalid entry ${JSON.stringify(range)}; use {"from": "YYYY-MM-DD", "to": "YYYY-MM-DD"}`);
            }
            return {from: range.from, to: range.to};
        });
    }
    if (data.notifyBefore !== undefined && data.notifyBefore !== null) {
        if (!isIsoDate(data.notifyBefore)) throw fail(`notifyBefore must be a date as YYYY-MM-DD or null, got ${JSON.stringify(data.notifyBefore)}`);
        rules.notifyBefore = data.notifyBefore;
    }
    if (data.earliestDateShift !== undefined) {
        if (!Number.isInteger(data.earliestDateShift) || data.earliestDateShift < 0) {
            throw fail(`earliestDateShift must be a whole number of days, got ${JSON.stringify(data.earliestDateShift)}`);
        }
        rules.earliestDateShift = data.earliestDateShift;
    }
    for (const key of ['updatedAt', 'updatedBy']) {
        if (data[key] !== undefined && data[key] !== null && typeof data[key] !== 'string') throw fail(`${key} must be text or null`);
        if (typeof data[key] === 'string') rules[key] = data[key];
    }
    return rules;
}

// {rules, exists}. A missing file gives the defaults; an unreadable or invalid one throws DateRulesError.
function readDateRules(file, {fs = nodeFs} = {}) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return {rules: defaultRules(), exists: false};
        throw new DateRulesError(`cannot read ${file}: ${err.message}`);
    }
    let data;
    try {
        data = JSON.parse(text);
    } catch (err) {
        throw new DateRulesError(`${path.basename(file)} is not valid JSON (${err.message})`);
    }
    try {
        return {rules: validateRules(data), exists: true};
    } catch (err) {
        throw new DateRulesError(`${path.basename(file)}: ${err.message}`);
    }
}

// Temp file and rename, so a crash never leaves a half-written file.
function writeDateRules(file, rules, {fs = nodeFs} = {}) {
    const data = {
        excludedDates: rules.excludedDates.map(({from, to}) => ({from, to})),
        notifyBefore: rules.notifyBefore,
        earliestDateShift: rules.earliestDateShift,
        updatedAt: rules.updatedAt || null,
        updatedBy: rules.updatedBy || null,
    };
    const temp = `${file}.${global.process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
}

// Upgrade (ADR 0005): the raw config.env values of LEGACY_KEYS -> rules. Throws RuleArgError.
function rulesFromLegacy(values, today) {
    const rules = defaultRules();
    if (values.EXCLUDED_DATES !== undefined) {
        try {
            rules.excludedDates = normalizeRanges(parseDateList(values.EXCLUDED_DATES), today);
        } catch (err) {
            throw new RuleArgError(`EXCLUDED_DATES: ${err.message}`);
        }
    }
    const before = String(values.NOTIFY_ON_DATE_BEFORE || '').trim();
    if (before !== '') {
        if (!isIsoDate(before)) throw new RuleArgError(`NOTIFY_ON_DATE_BEFORE must be a date as YYYY-MM-DD, got "${before}"`);
        rules.notifyBefore = before;
    }
    const shift = String(values.EARLIEST_DATE_SHIFT || '').trim();
    if (shift !== '') {
        if (!/^\d+$/.test(shift)) throw new RuleArgError(`EARLIEST_DATE_SHIFT must be a whole number of days, got "${shift}"`);
        rules.earliestDateShift = Number(shift);
    }
    return rules;
}

function describeRange({from, to}) {
    return from === to ? from : `${from}..${to}`;
}

function describeExcluded(rules) {
    return rules.excludedDates.length ? rules.excludedDates.map(describeRange).join(', ') : 'none';
}

// The full list, shown after every change and by /rules.
function describeRules(rules) {
    return [
        'Date rules:',
        `Excluded dates: ${describeExcluded(rules)}`,
        `Latest date (/before): ${rules.notifyBefore ? `before ${rules.notifyBefore}` : 'none (only the Booked appointment limits)'}`,
        `Min days from today (/mindays): ${rules.earliestDateShift}`,
        ...(rules.updatedAt ? [`Changed ${rules.updatedAt.slice(0, 16).replace('T', ' ')} UTC${rules.updatedBy ? ` by ${rules.updatedBy}` : ''}`] : []),
    ].join('\n');
}

// One line for /status.
function summarizeRules(rules) {
    const count = rules.excludedDates.length;
    return `Date rules: ${count ? `${count} excluded range${count === 1 ? '' : 's'} (${describeExcluded(rules)})` : 'no excluded dates'}, ` +
        `before ${rules.notifyBefore || 'any date'}, min ${rules.earliestDateShift} day${rules.earliestDateShift === 1 ? '' : 's'} out`;
}

// Warnings for a change, given the Booked appointment (ISO date or null).
function exclusionWarning(ranges, bookedDate) {
    if (!bookedDate || !ranges.some(range => range.from <= bookedDate && bookedDate <= range.to)) return null;
    return `Warning: this covers your Booked appointment (${bookedDate}). The bot only moves the appointment earlier, ` +
        'never later: to move it after these dates, book the new date by hand on the portal.';
}

function beforeNote(notifyBefore, bookedDate) {
    if (!notifyBefore || !bookedDate || notifyBefore <= bookedDate) return null;
    return `Note: ${notifyBefore} is after your Booked appointment (${bookedDate}), so it has no effect: ` +
        'the bot only takes dates earlier than the Booked appointment minus 2 days.';
}

module.exports = {
    LEGACY_KEYS, DEFAULT_SHIFT, MAX_MINDAYS, DateRulesError, RuleArgError,
    defaultRules, isIsoDate, parseDateList, normalizeRanges, addExclusions, removeExclusions,
    parseBefore, parseMinDays, validateRules, readDateRules, writeDateRules, rulesFromLegacy,
    describeRange, describeExcluded, describeRules, summarizeRules, exclusionWarning, beforeNote,
};
