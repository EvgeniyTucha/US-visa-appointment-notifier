const test = require('node:test');
const assert = require('node:assert/strict');
const {format} = require('date-fns');
const time = require('../time');

const at = hour => new Date(2026, 11, 5, hour, 30);

test('OPERATING_HOURS 16-02 wraps past midnight', () => {
    const hours = time.parseOperatingHours('16-02');
    assert.deepEqual(hours, {start: 16, end: 2});
    assert.equal(time.isWithinOperatingHours(hours, at(15)), false);
    assert.equal(time.isWithinOperatingHours(hours, at(16)), true);
    assert.equal(time.isWithinOperatingHours(hours, at(23)), true);
    assert.equal(time.isWithinOperatingHours(hours, at(1)), true);
    assert.equal(time.isWithinOperatingHours(hours, at(2)), false);
});

test('OPERATING_HOURS daytime window and 00-24 always on', () => {
    const day = time.parseOperatingHours('08-20');
    assert.equal(time.isWithinOperatingHours(day, at(7)), false);
    assert.equal(time.isWithinOperatingHours(day, at(8)), true);
    assert.equal(time.isWithinOperatingHours(day, at(20)), false);
    const always = time.parseOperatingHours('00-24');
    for (let h = 0; h < 24; h++) assert.equal(time.isWithinOperatingHours(always, at(h)), true);
});

test('OPERATING_HOURS rejects malformed or empty windows', () => {
    for (const bad of ['', '16', '16-2', '25-02', '10-10', '24-05', 'a-b', '16:00-02:00']) {
        assert.throws(() => time.parseOperatingHours(bad), /OPERATING_HOURS/, bad);
    }
});

test('the booked date is parsed as a calendar date, whatever the time of day or time zone', () => {
    for (const text of ['1 April, 2030, 10:00', '1 April, 2030, 23:45', '1 April, 2030, 00:15']) {
        const date = time.parseBookedDate(text);
        assert.equal(format(date, 'yyyy-MM-dd'), '2030-04-01', text);
        assert.equal(date.getHours(), 0);
    }
    assert.equal(format(time.parseBookedDate('15 December, 2031, 08:00'), 'yyyy-MM-dd'), '2031-12-15');
    assert.equal(time.parseBookedDate('April 1, 2030'), null);
    assert.equal(time.parseBookedDate('31 February, 2030, 10:00'), null);
    assert.equal(time.parseBookedDate(null), null);
});

test('lastWindow: the Operating-hours window that ended most recently', () => {
    const {lastWindow} = require('../time');
    const hours = {start: 16, end: 2};
    assert.deepEqual(lastWindow(hours, new Date(2030, 0, 2, 2, 5)), {from: new Date(2030, 0, 1, 16), to: new Date(2030, 0, 2, 2)});
    assert.deepEqual(lastWindow(hours, new Date(2030, 0, 2, 1, 0)), {from: new Date(2029, 11, 31, 16), to: new Date(2030, 0, 1, 2)});
    assert.deepEqual(lastWindow({start: 8, end: 20}, new Date(2030, 0, 1, 20, 5)), {from: new Date(2030, 0, 1, 8), to: new Date(2030, 0, 1, 20)});
    assert.deepEqual(lastWindow({start: 0, end: 24}, new Date(2030, 0, 2, 0, 5)), {from: new Date(2030, 0, 1, 0), to: new Date(2030, 0, 2, 0)});
});
