const test = require('node:test');
const assert = require('node:assert/strict');
const {CheckError, classify, failureStreak, shouldAlert, loginStopState, shouldStopLogin} = require('../failures');

const at = minutes => new Date(Date.UTC(2030, 0, 1, 16, minutes)).toISOString();
const error = (kind, extra = {}) => ({timestamp: at(0), status: 'error', kind, message: 'x', ...extra});
const ok = {timestamp: at(0), status: 'no-slots', remaining: 2, bookedDate: '2032-01-01'};

test('classification: thrown kinds, timeouts, network failures and the rest', () => {
    assert.deepEqual(classify(new CheckError('No date found in the body text')), {kind: 'page-changed', message: 'No date found in the body text'});
    assert.equal(classify(new CheckError('Sign-in rejected', 'login')).kind, 'login');
    const timeout = new Error('Navigation timeout of 30000 ms exceeded');
    timeout.name = 'TimeoutError';
    assert.equal(classify(timeout).kind, 'timeout');
    assert.equal(classify(new Error('net::ERR_CONNECTION_RESET at https://ais.usvisa-info.com')).kind, 'portal-down');
    assert.equal(classify(new Error('read ECONNRESET')).kind, 'portal-down');
    assert.equal(classify(new TypeError("Cannot read properties of null (reading 'innerText')")).kind, 'unexpected');
    assert.equal(classify('plain string').kind, 'unexpected');
    const long = classify(new Error('a'.repeat(500) + '\nstack'));
    assert.equal(long.message.length, 200, 'the message is short and one line');
});

test('page-changed, login and unexpected alert once per Failure streak', () => {
    for (const kind of ['page-changed', 'login', 'unexpected']) {
        assert.equal(shouldAlert([ok], kind), true, `${kind} alerts on the first failure`);
        assert.equal(shouldAlert([ok, error(kind, {alerted: true})], kind), false, `${kind} alerts once per streak`);
        assert.equal(shouldAlert([ok, error(kind, {alerted: true}), error(kind), ok], kind), true, 'a success starts a new streak');
    }
});

test('a new alert in the streak only when the kind changes', () => {
    const streak = [ok, error('page-changed', {alerted: true}), error('page-changed')];
    assert.equal(shouldAlert(streak, 'unexpected'), true);
    assert.equal(shouldAlert([...streak, error('unexpected', {alerted: true})], 'unexpected'), false);
    assert.equal(shouldAlert([...streak, error('unexpected', {alerted: true})], 'page-changed'), true);
});

test('timeout alerts after 5 in a row, once', () => {
    const timeouts = n => Array.from({length: n}, () => error('timeout'));
    assert.equal(shouldAlert([ok, ...timeouts(3)], 'timeout'), false, 'the 4th timeout does not alert');
    assert.equal(shouldAlert([ok, ...timeouts(4)], 'timeout'), true, 'the 5th timeout alerts');
    assert.equal(shouldAlert([ok, ...timeouts(4), error('timeout', {alerted: true})], 'timeout'), false, 'the 6th does not');
    assert.equal(shouldAlert([ok, ...timeouts(2), error('portal-down'), ...timeouts(1)], 'timeout'), false, 'the 5 must be in a row');
});

test('portal-down never alerts', () => {
    assert.equal(shouldAlert([], 'portal-down'), false);
    assert.equal(shouldAlert(Array.from({length: 50}, () => error('portal-down')), 'portal-down'), false);
});

test('bookkeeping entries and old entries without a kind', () => {
    const records = [ok, error('page-changed', {alerted: true}), {timestamp: at(1), status: 'manual-reschedule'},
        {timestamp: at(2), status: 'dry-run'}];
    assert.equal(failureStreak(records).length, 1, 'bookkeeping and dry runs do not break the streak');
    assert.equal(shouldAlert(records, 'page-changed'), false);
    const old = [{timestamp: at(0), status: 'error'}, {timestamp: at(1), status: 'error'}];
    assert.equal(shouldAlert(old, 'page-changed'), true, 'old entries never count as an alert of this kind');
});

test('Login stop: set after 2 login failures in a row', () => {
    assert.equal(shouldStopLogin([ok, error('login')]), false);
    assert.equal(shouldStopLogin([ok, error('login'), error('login')]), true);
    assert.equal(shouldStopLogin([error('login'), ok, error('login')]), false, 'a success in between resets');
    assert.equal(shouldStopLogin([error('login'), error('timeout'), error('login')]), false, 'another kind in between resets');
    assert.equal(shouldStopLogin([error('login'), error('login'), {timestamp: at(3), status: 'login-stop', configHash: 'a'},
        {timestamp: at(4), status: 'login-cleared', configHash: 'b'}, error('login')]), false, 'counting restarts after a clear');
});

test('Login stop: lasts across restarts and clears only when config.env changes', () => {
    const stopped = [ok, error('login'), error('login'), {timestamp: at(5), status: 'login-stop', configHash: 'a'}];
    assert.deepEqual(loginStopState([ok], 'a'), {stopped: false, clear: false});
    assert.deepEqual(loginStopState(stopped, 'a'), {stopped: true, clear: false, since: at(5)});
    assert.deepEqual(loginStopState([...stopped, {timestamp: at(6), status: 'dry-run'}], 'a').stopped, true);
    assert.deepEqual(loginStopState(stopped, 'b'), {stopped: false, clear: true});
    assert.deepEqual(loginStopState([...stopped, {timestamp: at(7), status: 'login-cleared', configHash: 'b'}], 'b'),
        {stopped: false, clear: false});
});
