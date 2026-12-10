const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rules = require('../date-rules');

const TODAY = '2030-01-15';

function tempFile(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'date-rules-test-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return path.join(dir, 'date-rules.json');
}

function withExcluded(text) {
    return {...rules.defaultRules(), excludedDates: rules.parseDateList(text)};
}

test('parseDateList accepts dates, ranges and whitespace and rejects the rest', () => {
    assert.deepEqual(rules.parseDateList(' 2030-03-10 , 2030-04-01..2030-04-07 '), [
        {from: '2030-03-10', to: '2030-03-10'},
        {from: '2030-04-01', to: '2030-04-07'},
    ]);
    assert.deepEqual(rules.parseDateList(''), []);
    for (const bad of ['2030-02-30', 'monday', '2030-04-01..', '2030-04-01,,2030-04-02', '2030-4-1', '2030-04-07..2030-04-01']) {
        assert.throws(() => rules.parseDateList(bad), rules.RuleArgError, bad);
    }
});

test('defaults: no exclusions, no latest date, 2 days', () => {
    assert.deepEqual(rules.defaultRules(), {excludedDates: [], notifyBefore: null, earliestDateShift: 2, updatedAt: null, updatedBy: null});
});

test('normalizeRanges sorts, merges overlapping and touching ranges and prunes ended ones', () => {
    const ranges = rules.parseDateList('2030-03-05..2030-03-10,2030-01-01..2030-01-14,2030-03-01..2030-03-06,2030-03-11,2030-01-10..2030-01-15,2030-05-01');
    assert.deepEqual(rules.normalizeRanges(ranges, TODAY), [
        {from: '2030-01-10', to: '2030-01-15'},
        {from: '2030-03-01', to: '2030-03-11'},
        {from: '2030-05-01', to: '2030-05-01'},
    ]);
});

test('a missing file gives the defaults; a written file reads back; the write leaves no temp file', t => {
    const file = tempFile(t);
    assert.deepEqual(rules.readDateRules(file), {rules: rules.defaultRules(), exists: false});
    const written = {excludedDates: [{from: '2030-02-01', to: '2030-02-03'}], notifyBefore: '2030-06-01', earliestDateShift: 5,
        updatedAt: '2030-01-15T10:00:00.000Z', updatedBy: '@alex'};
    rules.writeDateRules(file, written);
    assert.deepEqual(rules.readDateRules(file), {rules: written, exists: true});
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['date-rules.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), written);
});

test('the write is a rename: a failed write leaves the old file as it was', t => {
    const file = tempFile(t);
    rules.writeDateRules(file, {...rules.defaultRules(), earliestDateShift: 3});
    const failing = {...fs, renameSync: () => { throw new Error('disk full'); }};
    assert.throws(() => rules.writeDateRules(file, {...rules.defaultRules(), earliestDateShift: 9}, {fs: failing}), /disk full/);
    assert.equal(rules.readDateRules(file).rules.earliestDateShift, 3);
});

test('missing fields take the defaults', t => {
    const file = tempFile(t);
    fs.writeFileSync(file, '{"notifyBefore": "2030-06-01"}');
    assert.deepEqual(rules.readDateRules(file).rules, {...rules.defaultRules(), notifyBefore: '2030-06-01'});
});

test('an invalid file throws DateRulesError naming the problem', t => {
    const file = tempFile(t);
    const cases = {
        '{not json': /not valid JSON/,
        '[]': /JSON object/,
        '{"excludedDates": "2030-01-01"}': /excludedDates must be a list/,
        '{"excludedDates": [{"from": "2030-02-10", "to": "2030-02-01"}]}': /invalid entry/,
        '{"notifyBefore": "soon"}': /notifyBefore must be a date/,
        '{"earliestDateShift": -1}': /earliestDateShift must be a whole number/,
        '{"earliestDateShift": "2"}': /earliestDateShift must be a whole number/,
        '{"excludeDates": []}': /unknown key.*excludeDates/,
        '{"updatedBy": 5}': /updatedBy must be text/,
    };
    for (const [text, message] of Object.entries(cases)) {
        fs.writeFileSync(file, text);
        assert.throws(() => rules.readDateRules(file), err => err instanceof rules.DateRulesError && message.test(err.message), text);
    }
});

test('rulesFromLegacy copies the old config.env values, with defaults for what is missing or empty', () => {
    assert.deepEqual(rules.rulesFromLegacy({EXCLUDED_DATES: '2030-02-05,2030-02-01..2030-02-04,2029-01-01', NOTIFY_ON_DATE_BEFORE: '2031-01-01', EARLIEST_DATE_SHIFT: '7'}, TODAY),
        {...rules.defaultRules(), excludedDates: [{from: '2030-02-01', to: '2030-02-05'}], notifyBefore: '2031-01-01', earliestDateShift: 7});
    assert.deepEqual(rules.rulesFromLegacy({EXCLUDED_DATES: '', NOTIFY_ON_DATE_BEFORE: ''}, TODAY), rules.defaultRules());
    assert.throws(() => rules.rulesFromLegacy({NOTIFY_ON_DATE_BEFORE: 'soon'}, TODAY), /NOTIFY_ON_DATE_BEFORE/);
    assert.throws(() => rules.rulesFromLegacy({EARLIEST_DATE_SHIFT: 'two'}, TODAY), /EARLIEST_DATE_SHIFT/);
    assert.throws(() => rules.rulesFromLegacy({EXCLUDED_DATES: 'monday'}, TODAY), /EXCLUDED_DATES/);
});
