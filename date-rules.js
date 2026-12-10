// Date rules (docs/adr/0005): Excluded dates, the latest date to look at
// (notifyBefore) and the minimum days from today (earliestDateShift), kept in
// date-rules.json in the Account folder.
//
//   const rules = readDateRules(paths.dateRules);       // defaults when absent; throws DateRulesError when invalid
//   writeDateRules(paths.dateRules, {...rules, updatedAt, updatedBy}); // atomic
//
// Dates are ISO strings (YYYY-MM-DD); ranges are inclusive. Everything except
// readDateRules and writeDateRules is pure.
const nodeFs = require('fs');
const path = require('path');
const {addDaysIso} = require('./date-selection');

// The three keys that lived in config.env before ADR 0005.
const LEGACY_KEYS = ['EXCLUDED_DATES', 'NOTIFY_ON_DATE_BEFORE', 'EARLIEST_DATE_SHIFT'];
const DEFAULT_SHIFT = 2;
const FILE_KEYS = ['excludedDates', 'notifyBefore', 'earliestDateShift', 'updatedAt', 'updatedBy'];

// The file is broken: Checks are skipped and writes refused until it is fixed.
class DateRulesError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DateRulesError';
    }
}

// A value the human can correct; the message says how.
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







module.exports = {
    LEGACY_KEYS, DEFAULT_SHIFT, DateRulesError, RuleArgError,
    defaultRules, isIsoDate, parseDateList, normalizeRanges,
    validateRules, readDateRules, writeDateRules, rulesFromLegacy,
};
