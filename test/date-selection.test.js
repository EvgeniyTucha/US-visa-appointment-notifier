const test = require('node:test');
const assert = require('node:assert/strict');
const {selectCandidateDate, describeSelection, isExcluded, addDaysIso} = require('../date-selection');
const {parseDateList: parseExcludedDates} = require('../date-rules');

const rules = (overrides = {}) => ({
    today: '2030-01-10',
    earliestDateShift: 5,
    bookedThreshold: '2030-06-01',
    notifyBefore: '2031-01-01',
    excludedDates: [],
    ...overrides,
});

test('the earliest date is the Candidate date when it passes every rule', () => {
    const selection = selectCandidateDate(['2030-04-01', '2030-03-01', '2030-05-01'], rules());
    assert.equal(selection.date, '2030-03-01');
    assert.equal(selection.earliest, '2030-03-01');
    assert.deepEqual(selection.skipped, {excluded: 0, tooSoon: 0, notEarlier: 0, notBeforeNotify: 0});
    assert.equal(describeSelection(selection), 'selected date: 2030-03-01');
});

test('an excluded earliest date falls through to the next date', () => {
    const excludedDates = parseExcludedDates('2030-03-01,2030-03-05..2030-03-07');
    const selection = selectCandidateDate(['2030-03-01', '2030-03-05', '2030-03-07', '2030-03-08'], rules({excludedDates}));
    assert.equal(selection.date, '2030-03-08');
    assert.equal(selection.earliest, '2030-03-01', 'the raw earliest is still reported');
    assert.equal(selection.skipped.excluded, 3, 'range ends are inclusive');
    assert.equal(describeSelection(selection), 'selected date: 2030-03-08 (skipped 3 excluded)');
});

test('a too-soon earliest date falls through; today + shift itself is allowed', () => {
    const selection = selectCandidateDate(['2030-01-12', '2030-01-14', '2030-01-15'], rules());
    assert.equal(selection.date, '2030-01-15');
    assert.equal(selection.skipped.tooSoon, 2);
});

test('no candidate: every date is excluded, too soon or not earlier', () => {
    const selection = selectCandidateDate(['2030-01-11', '2030-02-02', '2030-06-01', '2030-07-01'],
        rules({excludedDates: parseExcludedDates('2030-02-01..2030-02-28')}));
    assert.equal(selection.date, null);
    assert.equal(selection.earliest, '2030-01-11');
    assert.deepEqual(selection.skipped, {excluded: 1, tooSoon: 1, notEarlier: 2, notBeforeNotify: 0});
    assert.equal(describeSelection(selection),
        'selected date: none (no date passes the rules: 1 excluded, 1 too soon, 2 not earlier than the Booked appointment - 2 days)');
});

test('dates on or after notifyBefore or the booked threshold are not candidates', () => {
    assert.equal(selectCandidateDate(['2030-03-01'], rules({notifyBefore: '2030-03-01'})).date, null);
    assert.equal(selectCandidateDate(['2030-03-01'], rules({notifyBefore: null})).date, '2030-03-01', 'null: no limit');
    assert.equal(selectCandidateDate(['2030-06-01'], rules({notifyBefore: null, bookedThreshold: '2030-06-01'})).date, null,
        'only the Booked appointment limits');
    assert.equal(selectCandidateDate(['2030-03-01'], rules({bookedThreshold: '2030-03-01'})).date, null);
    assert.equal(selectCandidateDate(['2030-02-28'], rules({bookedThreshold: '2030-03-01'})).date, '2030-02-28');
});

test('earlier only: a Booked appointment inside an excluded range never moves later', () => {
    const selection = selectCandidateDate(['2030-06-10', '2030-07-01'],
        rules({bookedThreshold: '2030-06-03', excludedDates: parseExcludedDates('2030-06-01..2030-06-07')}));
    assert.equal(selection.date, null);
});

test('no dates at all', () => {
    const selection = selectCandidateDate([], rules());
    assert.deepEqual({date: selection.date, earliest: selection.earliest}, {date: null, earliest: null});
    assert.equal(describeSelection(selection), 'selected date: none (no dates)');
});

test('past exclusions are accepted and have no effect', () => {
    const excludedDates = parseExcludedDates('2020-01-01,2020-02-01..2020-02-10');
    assert.equal(selectCandidateDate(['2030-03-01'], rules({excludedDates})).date, '2030-03-01');
});

test('helpers: isExcluded and addDaysIso', () => {
    assert.equal(isExcluded('2030-04-07', [{from: '2030-04-01', to: '2030-04-07'}]), true);
    assert.equal(isExcluded('2030-04-08', [{from: '2030-04-01', to: '2030-04-07'}]), false);
    assert.equal(addDaysIso('2030-12-30', 3), '2031-01-02');
    assert.equal(addDaysIso('2030-03-30', '2'), '2030-04-01', 'string shifts are coerced');
});
