const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {parsePauseArg, PauseArgError, readPause, writePause, clearPause, isExpired, describePause} = require('../pause');

const HOUR = 60 * 60 * 1000;
const now = new Date(2026, 11, 5, 14, 0);

function tempFile() {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pause-')), 'paused');
}

test('/pause without an argument lasts until /resume', () => {
    assert.deepEqual(parsePauseArg('', now), {until: null});
    assert.deepEqual(parsePauseArg(undefined, now), {until: null});
});

test('/pause with a duration ends that long from now', () => {
    assert.equal(parsePauseArg('3h', now).until.getTime(), now.getTime() + 3 * HOUR);
    assert.equal(parsePauseArg('90m', now).until.getTime(), now.getTime() + 1.5 * HOUR);
    assert.equal(parsePauseArg('45min', now).until.getTime(), now.getTime() + 0.75 * HOUR);
    assert.equal(parsePauseArg('2D', now).until.getTime(), now.getTime() + 48 * HOUR);
    assert.equal(parsePauseArg('3 h', now).until.getTime(), now.getTime() + 3 * HOUR);
});

test('/pause with a date ends at local midnight starting that day', () => {
    assert.deepEqual(parsePauseArg('2026-12-20', now), {until: new Date(2026, 11, 20)});
});

test('/pause rejects past dates, zero, nonsense and impossible dates', () => {
    assert.throws(() => parsePauseArg('2026-12-05', now), PauseArgError);
    assert.throws(() => parsePauseArg('2026-01-01', now), /not in the future/);
    assert.throws(() => parsePauseArg('0h', now), /greater than 0/);
    assert.throws(() => parsePauseArg('soon', now), /Cannot read "soon"/);
    assert.throws(() => parsePauseArg('3w', now), PauseArgError);
    assert.throws(() => parsePauseArg('2026-02-30', now), PauseArgError);
    assert.throws(() => parsePauseArg('3h extra', now), PauseArgError);
});

test('a Pause is written, read back after a restart, and cleared', () => {
    const file = tempFile();
    assert.equal(readPause(file), null);
    writePause(file, {since: now, until: new Date(now.getTime() + 3 * HOUR), by: '@alex'});
    // A new read is what a restarted process sees.
    assert.deepEqual(readPause(file), {since: now, until: new Date(now.getTime() + 3 * HOUR), by: '@alex'});
    assert.equal(clearPause(file), true);
    assert.equal(readPause(file), null);
    assert.equal(clearPause(file), false, 'nothing to clear');
});

test('a Pause without an end time is stored with until null', () => {
    const file = tempFile();
    writePause(file, {since: now});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {since: now.toISOString(), until: null, by: null});
    assert.deepEqual(readPause(file), {since: now, until: null, by: null});
});

test('an unreadable Pause file still pauses, until /resume, and is logged', () => {
    const file = tempFile();
    fs.writeFileSync(file, 'not json');
    const logs = [];
    assert.deepEqual(readPause(file, {log: line => logs.push(line)}), {since: null, until: null, by: null});
    assert.match(logs[0], /invalid/);
    fs.writeFileSync(file, JSON.stringify({since: 'yesterday'}));
    assert.deepEqual(readPause(file), {since: null, until: null, by: null});
});

test('a timed Pause expires at its end time; an open one never does', () => {
    const pause = {since: now, until: new Date(now.getTime() + HOUR)};
    assert.equal(isExpired(pause, new Date(now.getTime() + HOUR - 1)), false);
    assert.equal(isExpired(pause, new Date(now.getTime() + HOUR)), true);
    assert.equal(isExpired({since: now, until: null}, new Date(2099, 0, 1)), false);
    assert.equal(isExpired(null, now), false);
});

test('describePause names the start and the end', () => {
    assert.equal(describePause({since: now, until: new Date(2026, 11, 20)}), 'paused since 2026-12-05 14:00 (until 2026-12-20 00:00)');
    assert.equal(describePause({since: now, until: null}), 'paused since 2026-12-05 14:00 (until /resume)');
    assert.equal(describePause({since: null, until: null}), 'paused since an unknown time (until /resume)');
});
