const test = require('node:test');
const assert = require('node:assert/strict');
const {hourlyStats, nightlySummary, currentMode} = require('../stats');

// Local times, so the HH:mm in the messages does not depend on the time zone.
const local = (day, hour, minute = 0) => new Date(2030, 0, day, hour, minute);
const entry = (day, hour, minute, status, fields = {}) => ({timestamp: local(day, hour, minute).toISOString(), status, ...fields});
const check = {remaining: 2, bookedDate: '2032-01-01'};

const sample = [
    entry(1, 15, 50, 'no-slots', {...check, earliestDate: '2031-06-01', candidateDate: null, closestDate: null, closestTime: null}),
    entry(1, 16, 5, 'no-slots', {...check, earliestDate: '2030-03-01', candidateDate: '2030-04-01', closestDate: '2030-04-01', closestTime: '09:00'}),
    entry(1, 16, 10, 'error', {kind: 'portal-down', message: 'net::ERR_CONNECTION_RESET'}),
    entry(1, 16, 15, 'error', {kind: 'portal-down', message: 'net::ERR_CONNECTION_RESET'}),
    entry(1, 16, 20, 'error', {kind: 'page-changed', message: 'No date found', alerted: true}),
    entry(1, 16, 25, 'error'), // an old entry without a kind
    entry(1, 16, 30, 'dry-run'),
    entry(1, 16, 40, 'no-slots', {...check, earliestDate: '2030-02-01', candidateDate: '2030-05-01', closestDate: '2030-05-01', closestTime: null}),
    entry(1, 18, 0, 'no-slots', {...check, earliestDate: '2030-03-01', candidateDate: '2030-03-15', closestDate: '2030-03-15', closestTime: '08:30'}),
    entry(1, 20, 0, 'no-slots', {...check, candidateDate: '2030-04-01', closestDate: '2030-04-01', closestTime: '08:00'}),
    entry(1, 21, 0, 'no-slots', {...check, candidateDate: '2030-06-01', closestDate: '2030-06-01', closestTime: '10:00'}),
    entry(1, 22, 0, 'no-slots', {...check, candidateDate: '2030-07-01', closestDate: '2030-07-01', closestTime: '10:00'}),
];
const options = {reserve: 1, cooldownHours: 12, now: local(2, 2, 5)};

test('hourly stats: Checks by kind, best Candidate date, raw earliest, booked, remaining, Reserve, mode', () => {
    const text = hourlyStats(sample, {...options, from: local(1, 16), to: local(1, 17), now: local(1, 17)});
    assert.equal(text, [
        'Hourly stats 16:00-17:00',
        'Checks: 2 ok, 4 failed (portal-down 2, page-changed 1, unknown 1)',
        'Candidate date: 2030-04-01 (raw earliest: 2030-02-01)',
        'Booked: 2032-01-01, remaining 2, Reserve 1',
        'Mode: auto',
    ].join('\n'));
});

test('hourly stats are sent even with 0 Checks', () => {
    const text = hourlyStats(sample, {...options, from: local(1, 17), to: local(1, 18), now: local(1, 18)});
    assert.match(text, /^Hourly stats 17:00-18:00\nChecks: 0 ok, 0 failed\nCandidate date: none \(raw earliest: none\)/);
    assert.equal(hourlyStats([], {...options, from: local(1, 17), to: local(1, 18)}).split('\n')[3], 'Booked: unknown, remaining unknown, Reserve 1');
});

test('nightly summary: totals, failures by kind, 3 best Candidate dates with times, Reschedules, mode', () => {
    const records = [...sample,
        entry(1, 23, 0, 'rescheduled', {...check, bookedDate: '2030-03-15', candidateDate: '2030-03-15', closestDate: '2030-03-15', closestTime: '08:30'}),
        entry(2, 1, 0, 'no-slots', {remaining: 1, bookedDate: '2030-03-15'}),
    ];
    const text = nightlySummary(records, {...options, from: local(1, 16), to: local(2, 2)});
    assert.equal(text, [
        'Nightly summary 2030-01-01 16:00 - 2030-01-02 02:00',
        'Checks: 12 (8 ok, 4 failed)',
        'Failures: portal-down 2, page-changed 1, unknown 1',
        'Best Candidate dates: 2030-03-15 08:30, 2030-04-01 08:00, 2030-06-01 10:00',
        'Reschedules made: 1',
        'Booked: 2030-03-15, remaining 1, Reserve 1',
        'Mode: notify-only (reserve)',
    ].join('\n'));
});

test('mode: auto, notify-only (reason), stopped (login)', () => {
    const now = local(2, 0);
    assert.equal(currentMode([], {...options, now}), 'unknown');
    assert.equal(currentMode(sample, {...options, now}), 'auto');
    assert.equal(currentMode([...sample, entry(1, 23, 0, 'no-slots', {remaining: null, bookedDate: '2032-01-01'})], {...options, now}),
        'notify-only (count-unreadable)');
    assert.equal(currentMode([...sample, entry(1, 23, 0, 'rescheduled', check)], {...options, now}), 'notify-only (cooldown)');
    const stopped = [...sample, entry(1, 23, 0, 'login-stop', {configHash: 'a'})];
    assert.equal(currentMode(stopped, {...options, now, configHash: 'a'}), 'stopped (login)');
    assert.equal(currentMode(stopped, {...options, now, configHash: 'b'}), 'auto', 'a changed config.env ends the Login stop');
});

test('while paused, hourly stats and the nightly summary show mode: paused since …', () => {
    const pause = {since: local(1, 18, 30), until: local(3, 0)};
    const hourly = hourlyStats(sample, {...options, from: local(1, 20), to: local(1, 21), now: local(1, 21), pause});
    assert.match(hourly, /\nMode: paused since 2030-01-01 18:30 \(until 2030-01-03 00:00\)$/);
    const nightly = nightlySummary(sample, {...options, from: local(1, 16), to: local(2, 2), pause: {since: local(1, 18, 30), until: null}});
    assert.match(nightly, /\nMode: paused since 2030-01-01 18:30 \(until \/resume\)$/);
    assert.equal(currentMode(sample, {...options, pause: null}), 'auto');
});
