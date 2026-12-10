const test = require('node:test');
const assert = require('node:assert/strict');
const {assess, parseReserve, parseCooldownHours} = require('../reschedule-cap');

const now = new Date('2030-01-02T12:00:00.000Z');
const hoursAgo = h => new Date(now.getTime() - h * 3600000).toISOString();
const options = {now, reserve: 1, cooldownHours: 12};
const check = (status, remaining, extra = {}) => ({timestamp: hoursAgo(extra.h || 24), status, remaining, bookedDate: '2030-06-01', ...extra});
const reading = (remaining, bookedDate = '2030-06-01') => ({remaining, bookedDate});

test('fresh log and full portal count allow a reschedule', () => {
    const result = assess([], reading(3), options);
    assert.deepEqual(result.reconcile, []);
    assert.deepEqual(result.alerts, []);
    assert.equal(result.effectiveRemaining, 3);
    assert.equal(result.canReschedule, true);
});

test('only the Reserve left means notify-only', () => {
    const result = assess([check('no-slots', 1)], reading(1), options);
    assert.equal(result.canReschedule, false);
    assert.equal(result.reason, 'reserve');
});

test('the lower of portal and log counts wins, with a mismatch alert', () => {
    // The log already holds two bot reschedules, but the portal still shows 3.
    const log = [check('rescheduled', 3, {h: 48}), check('rescheduled', 2, {h: 30}), check('no-slots', 3, {h: 20})];
    const result = assess(log, reading(3), options);
    assert.equal(result.effectiveRemaining, 1);
    assert.equal(result.canReschedule, false);
    assert.equal(result.reason, 'reserve');
});

test('lost log: first reading below the limit is reported once', () => {
    const first = assess([], reading(2), options);
    assert.equal(first.alerts.length, 1);
    assert.match(first.alerts[0], /log implies 3/);
    assert.equal(first.effectiveRemaining, 2);
    const second = assess([check('no-slots', 2)], reading(2), options);
    assert.deepEqual(second.alerts, []);
});

test('a portal drop without the bot is recorded as manual reschedules and starts the cool-down', () => {
    const result = assess([check('no-slots', 3)], reading(2), options);
    assert.deepEqual(result.reconcile, ['manual-reschedule']);
    assert.match(result.alerts[0], /dropped from 3 to 2/);
    assert.equal(result.effectiveRemaining, 2);
    assert.equal(result.reason, 'cooldown');
    const twoDrops = assess([check('no-slots', 3)], reading(1), options);
    assert.deepEqual(twoDrops.reconcile, ['manual-reschedule', 'manual-reschedule']);
});

test('a bot reschedule followed by the expected drop raises nothing', () => {
    const result = assess([check('rescheduled', 3, {h: 13})], reading(2), options);
    assert.deepEqual(result.reconcile, []);
    assert.deepEqual(result.alerts, []);
    assert.equal(result.canReschedule, true);
});

test('cool-down blocks for the configured hours after a spend', () => {
    assert.equal(assess([check('rescheduled', 3, {h: 11})], reading(2), options).reason, 'cooldown');
    assert.equal(assess([check('rescheduled', 3, {h: 11})], reading(2), {...options, cooldownHours: 0}).canReschedule, true);
});

test('unconfirmed counts as spent until the portal shows it was not', () => {
    const log = [check('unconfirmed', 3, {h: 13})];
    const spent = assess(log, reading(2), options);
    assert.deepEqual(spent.reconcile, []);
    assert.deepEqual(spent.alerts, []);
    assert.equal(spent.logSpent, 1);

    const notSpent = assess(log, reading(3), options);
    assert.deepEqual(notSpent.reconcile, ['released']);
    assert.match(notSpent.alerts[0], /released/);
    assert.equal(notSpent.logSpent, 0);
    assert.equal(notSpent.effectiveRemaining, 3);

    const unreadable = assess(log, reading(null, '2030-04-01'), options);
    assert.equal(unreadable.reason, 'count-unreadable');
    assert.deepEqual(unreadable.reconcile, [], 'a pending unconfirmed explains a booked-date change');
});

test('released and reset entries are counted', () => {
    const log = [check('unconfirmed', 3, {h: 30}), {timestamp: hoursAgo(20), status: 'released'}, check('no-slots', 3, {h: 20})];
    const result = assess(log, reading(3), options);
    assert.equal(result.logSpent, 0);
    assert.deepEqual(result.alerts, []);
    const reset = assess([check('rescheduled', 3, {h: 30}), check('rescheduled', 2, {h: 20}), {timestamp: hoursAgo(19), status: 'reset'}], reading(3), options);
    assert.equal(reset.logSpent, 0);
    assert.equal(reset.canReschedule, true);
});

test('unreadable count fails closed and alerts once', () => {
    const first = assess([check('no-slots', 3)], reading(null), options);
    assert.equal(first.canReschedule, false);
    assert.equal(first.reason, 'count-unreadable');
    assert.equal(first.effectiveRemaining, null);
    assert.equal(first.alerts.length, 1);
    assert.deepEqual(assess([check('no-slots', null)], reading(null), options).alerts, []);
});

test('with an unreadable count a booked-date change is a manual reschedule', () => {
    const result = assess([check('no-slots', 3)], reading(null, '2030-04-01'), options);
    assert.deepEqual(result.reconcile, ['manual-reschedule']);
    assert.match(result.alerts.join(' '), /2030-06-01 to 2030-04-01/);
});

test('dry-run entries never count as readings', () => {
    const log = [check('no-slots', 3), {timestamp: hoursAgo(1), status: 'dry-run', remaining: 2}];
    assert.deepEqual(assess(log, reading(3), options).reconcile, []);
});

test('alertedDate is remembered per booked date', () => {
    const log = [check('no-slots', 1, {alertedDate: '2030-03-01'})];
    assert.equal(assess(log, reading(1), options).alertedDate, '2030-03-01');
    assert.equal(assess(log, reading(1, '2030-05-01'), options).alertedDate, null);
});

test('RESERVE and cool-down settings are validated', () => {
    assert.equal(parseReserve(undefined), 1);
    assert.equal(parseReserve('2'), 2);
    for (const bad of ['0', '-1', '1.5', 'x']) assert.throws(() => parseReserve(bad), /RESERVE/);
    assert.equal(parseCooldownHours(undefined), 12);
    assert.equal(parseCooldownHours('0'), 0);
    assert.throws(() => parseCooldownHours('-1'), /COOLDOWN/);
});
