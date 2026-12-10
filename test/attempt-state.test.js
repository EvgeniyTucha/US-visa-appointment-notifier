const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {appendAttempt, checkGuard, readRecords} = require('../attempt-state');

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(__dirname, 'attempt-state-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return path.join(dir, 'attempts.jsonl');
}

const now = new Date('2030-01-01T12:00:00.000Z');

test('persists each status as a JSON line and requires an explicit path', t => {
    const file = fixture(t);
    for (const status of ['error', 'dry-run', 'rescheduled', 'no-slots']) {
        appendAttempt(status, {path: file, now});
    }
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(lines, ['error', 'dry-run', 'rescheduled', 'no-slots'].map(status => ({timestamp: now.toISOString(), status})));
    assert.throws(() => appendAttempt('error', {now}), /path is required/, 'no default path outside the Account folder');
    assert.equal(checkGuard({path: file, now}).blocked, false);
    assert.throws(() => appendAttempt('unknown', {path: file, now}));
    assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 4);
});

test('missing or empty log permits attempts; a reschedule no longer stops Checks (the cap decides)', t => {
    const file = fixture(t);
    assert.equal(checkGuard({path: file, now}).blocked, false);
    fs.writeFileSync(file, '');
    assert.equal(checkGuard({path: file, now}).blocked, false);
    appendAttempt('rescheduled', {path: file, now});
    assert.equal(checkGuard({path: file, now}).blocked, false);
});

test('persists cap fields and bookkeeping statuses, and reads them back', t => {
    const file = fixture(t);
    appendAttempt('unconfirmed', {path: file, now, remaining: 2, bookedDate: '2030-06-01', availability: {closestDate: '2030-04-01', closestTime: '09:00'}});
    appendAttempt('released', {path: file, now});
    appendAttempt('manual-reschedule', {path: file, now});
    appendAttempt('no-slots', {path: file, now, remaining: null, bookedDate: '2030-06-01', alertedDate: '2030-04-01'});
    appendAttempt('reset', {path: file, now});
    const records = readRecords({path: file});
    assert.deepEqual(records.map(r => r.status), ['unconfirmed', 'released', 'manual-reschedule', 'no-slots', 'reset']);
    assert.deepEqual(records[0], {timestamp: now.toISOString(), status: 'unconfirmed', closestDate: '2030-04-01', closestTime: '09:00', remaining: 2, bookedDate: '2030-06-01'});
    assert.equal(records[3].remaining, null);
    assert.equal(records[3].alertedDate, '2030-04-01');
    assert.equal(checkGuard({path: file, now}).blocked, false);
    fs.appendFileSync(file, JSON.stringify({timestamp: now.toISOString(), status: 'no-slots', remaining: '2'}) + '\n');
    assert.equal(checkGuard({path: file, now}).reason, 'invalid-log');
});

test('bookkeeping entries do not break the error streak', t => {
    const file = fixture(t);
    for (let i = 0; i < 3; i++) {
        appendAttempt('error', {path: file, now});
        appendAttempt('manual-reschedule', {path: file, now});
    }
    assert.equal(checkGuard({path: file, now}).reason, 'errors');
});

test('persists availability without changing guard behavior', t => {
    const file = fixture(t);
    const availability = {closestDate: '2030-04-01', closestTime: '09:00'};
    appendAttempt('rescheduled', {path: file, now, availability});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {timestamp: now.toISOString(), status: 'rescheduled', ...availability});
});

test('omits availability for error and dry-run records', t => {
    const file = fixture(t);
    const availability = {closestDate: '2030-04-01', closestTime: '09:00'};
    for (const status of ['error', 'dry-run']) appendAttempt(status, {path: file, now, availability});
    const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(records, ['error', 'dry-run'].map(status => ({timestamp: now.toISOString(), status})));
});

test('three consecutive errors block for less than 30 minutes from the latest', t => {
    const file = fixture(t);
    appendAttempt('error', {path: file, now});
    appendAttempt('error', {path: file, now});
    assert.equal(checkGuard({path: file, now}).blocked, false);
    appendAttempt('error', {path: file, now});
    assert.equal(checkGuard({path: file, now: new Date(now.getTime() + 1799999)}).blocked, true);
    assert.equal(checkGuard({path: file, now: new Date(now.getTime() + 1800000)}).blocked, false);
    assert.equal(checkGuard({path: file, now: new Date(now.getTime() - 1)}).blocked, true);
    appendAttempt('no-slots', {path: file, now});
    appendAttempt('error', {path: file, now});
    assert.equal(checkGuard({path: file, now}).blocked, false);
});

test('malformed records and read failures fail closed', t => {
    const file = fixture(t);
    for (const content of [
        'not json\n',
        '{"timestamp":"2030-01-01T12:00:00.000Z","status":"unknown"}\n',
        '{"timestamp":"invalid","status":"error"}\n',
        '{"status":"error"}\n',
        'null\n',
        '\n',
        '{"timestamp":"2030-01-01T12:00:00.000Z","status":"dry-run"}\n\n',
        'not json\n{"timestamp":"2030-01-01T12:00:00.000Z","status":"dry-run"}\n',
    ]) {
        fs.writeFileSync(file, content);
        assert.equal(checkGuard({path: file, now}).blocked, true, content);
    }
    assert.equal(checkGuard({path: path.dirname(file), now}).blocked, true);
    assert.equal(checkGuard({path: file, now: new Date('invalid')}).blocked, true);
});
test('error kinds and the Login stop are persisted; old entries without them stay valid', t => {
    const file = fixture(t);
    fs.writeFileSync(file, JSON.stringify({timestamp: now.toISOString(), status: 'error'}) + '\n');
    appendAttempt('error', {path: file, now, kind: 'page-changed', message: 'No date found', alerted: true});
    appendAttempt('login-stop', {path: file, now, configHash: 'abc'});
    appendAttempt('login-cleared', {path: file, now, configHash: 'def'});
    const records = readRecords({path: file});
    assert.deepEqual(records[0], {timestamp: now.toISOString(), status: 'error'});
    assert.deepEqual(records[1], {timestamp: now.toISOString(), status: 'error', kind: 'page-changed', message: 'No date found', alerted: true});
    assert.deepEqual(records.slice(2).map(r => [r.status, r.configHash]), [['login-stop', 'abc'], ['login-cleared', 'def']]);
    assert.equal(checkGuard({path: file, now}).blocked, false, 'Login stop entries do not extend the error streak');
    fs.appendFileSync(file, JSON.stringify({timestamp: now.toISOString(), status: 'error', alerted: 'yes'}) + '\n');
    assert.equal(checkGuard({path: file, now}).reason, 'invalid-log');
});
