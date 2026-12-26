const test = require('node:test');
const assert = require('node:assert/strict');

const {createPoller, isConflict} = require('../telegram-poller');

// Shaped like node-telegram-bot-api's TelegramError.
function telegramError(code, description) {
    const err = new Error(`ETELEGRAM: ${code} ${description}`);
    err.code = 'ETELEGRAM';
    err.response = {statusCode: code, body: {ok: false, error_code: code, description}};
    return err;
}

const conflict = () => telegramError(409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running');

// getUpdates answers from a script: arrays are updates, errors are thrown. When
// the script runs out the poller is stopped.
function scripted(script, poller) {
    const calls = [];
    const getUpdates = async form => {
        calls.push(form);
        if (!script.length) { poller().stop(); return []; }
        const next = script.shift();
        if (next instanceof Error) throw next;
        return next;
    };
    return {getUpdates, calls};
}

test('409 Conflict is recognised from the status code, the body or the message', () => {
    assert.equal(isConflict(conflict()), true);
    assert.equal(isConflict({code: 'ETELEGRAM', message: 'ETELEGRAM: 409 Conflict: webhook is active'}), true);
    assert.equal(isConflict(telegramError(502, 'Bad Gateway')), false);
    assert.equal(isConflict(new Error('ECONNRESET')), false);
    assert.equal(isConflict(null), false);
});

test('a 409 Conflict stops polling and alerts once', async () => {
    let poller;
    const {getUpdates, calls} = scripted([conflict(), [{update_id: 1, message: {text: '/status'}}]], () => poller);
    const conflicts = [];
    const messages = [];
    const logs = [];
    poller = createPoller({getUpdates, onMessage: m => messages.push(m), onConflict: err => conflicts.push(err.message), log: l => logs.push(l), sleep: async () => {}});
    await poller.start();
    assert.equal(poller.stopped, true);
    assert.equal(conflicts.length, 1);
    assert.equal(calls.length, 1, 'no more polling after the conflict');
    assert.deepEqual(messages, []);
    assert.match(logs[0], /409 Conflict/);
});

test('other errors are logged and retried with growing backoff, then polling goes on', async () => {
    let poller;
    const {getUpdates} = scripted([new Error('ECONNRESET'), telegramError(502, 'Bad Gateway'), new Error('ETIMEDOUT'),
        [{update_id: 10, message: {text: '/status'}}], new Error('ECONNRESET')], () => poller);
    const sleeps = [];
    const messages = [];
    const conflicts = [];
    const logs = [];
    poller = createPoller({getUpdates, onMessage: m => messages.push(m.text), onConflict: () => conflicts.push(1), log: l => logs.push(l),
        sleep: async ms => sleeps.push(ms), backoffMs: [1000, 2000, 5000]});
    await poller.start();
    assert.deepEqual(sleeps, [1000, 2000, 5000, 1000], 'backoff grows and resets after a success');
    assert.deepEqual(messages, ['/status']);
    assert.deepEqual(conflicts, [], 'never alerts');
    assert.equal(logs.length, 4);
    assert.match(logs[0], /Telegram polling error \(ECONNRESET\); retrying in 1 s/);
});

test('the offset moves past every update, and a failing handler does not stop polling', async () => {
    let poller;
    const {getUpdates, calls} = scripted([
        [{update_id: 5, message: {text: 'a'}}, {update_id: 6, edited_message: {text: 'b'}}],
        [{update_id: 7, message: {text: 'c'}}],
    ], () => poller);
    const seen = [];
    const logs = [];
    poller = createPoller({getUpdates, log: l => logs.push(l), onMessage: m => {
        seen.push(m.text);
        if (m.text === 'a') throw new Error('boom');
    }});
    await poller.start();
    assert.deepEqual(seen, ['a', 'c']);
    assert.deepEqual(calls.map(c => c.offset), [undefined, 7, 8]);
    assert.deepEqual(calls[0].allowed_updates, ['message']);
    assert.equal(calls[0].timeout, 30);
    assert.deepEqual(logs, ['Telegram command failed: boom']);
});
