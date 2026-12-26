// Telegram commands end to end through index.js: the poller feeds
// messages, index.js acts on the Pause file and the Checks; Telegram, the browser
// and the log are mocked by the harness.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {setup} = require('./app-harness');
const pauseState = require('../pause');

const ALWAYS = {OPERATING_HOURS: {start: 0, end: 24}};
const MIN = 60 * 1000;

// A getUpdates that long-polls a queue; send() puts a message from a chat on it.
function telegram() {
    const queue = [];
    let wake = null;
    let id = 0;
    const getUpdates = async () => {
        while (!queue.length) await new Promise(resolve => { wake = resolve; });
        return queue.splice(0);
    };
    const send = (text, chatId = 1) => {
        queue.push({update_id: ++id, message: {chat: {id: chatId}, from: {id: 7, username: 'alex'}, text}});
        if (wake) wake();
    };
    return {getUpdates, send};
}

async function until(condition, what) {
    for (let i = 0; i < 200; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.fail(`timed out waiting for ${what}`);
}

async function withCommands(options = {}) {
    const tg = telegram();
    const harness = await setup([{date: '2030-04-01'}], ['09:00'], {settings: ALWAYS, getUpdates: tg.getUpdates, ...options});
    harness.app.startCommands();
    const command = async text => {
        const before = harness.calls.replies.length;
        tg.send(text);
        await until(() => harness.calls.replies.length > before, `a reply to ${text}`);
        return harness.calls.replies.at(-1);
    };
    return {...harness, tg, command};
}

test('/pause writes the Pause file; after a restart the bot stays paused and says so', async () => {
    const first = await withCommands();
    const reply = await first.command('/pause');
    assert.equal(reply.chatId, 1);
    assert.match(reply.text, /^Account test paused since \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(until \/resume\)\. No Checks run until \/resume\.$/);
    const stored = pauseState.readPause(first.calls.pausedFile);
    assert.equal(stored.until, null);
    assert.equal(stored.by, '@alex');

    // A restart: a new process with the same Account folder.
    const {app, calls} = await setup([{date: '2030-04-01'}], ['09:00'], {settings: ALWAYS, pausedFile: first.calls.pausedFile});
    assert.match(await app.announcePause(), /^Bot started\. Account test is paused since .* \(until \/resume\): no Checks until \/resume\./);
    assert.deepEqual(await app.loopIteration(), {paused: true});
    assert.deepEqual(calls.urls, [], 'no Check while paused');
    assert.deepEqual(calls.statuses, []);
});

test('a timed Pause ends on its own with a message, and the Check runs', async () => {
    const {app, calls} = await setup([{date: '2030-04-01'}], ['09:00'], {settings: ALWAYS});
    pauseState.writePause(calls.pausedFile, {since: new Date(Date.now() - 3 * 60 * MIN), until: new Date(Date.now() - MIN)});
    await app.loopIteration();
    assert.match(calls.messages[0], /^Pause for Account test ended at .*\. Checks run again\.$/);
    assert.equal(fs.existsSync(calls.pausedFile), false);
    assert.equal(calls.urls[0], 'login', 'the Check ran');
});

test('/pause with a duration ends then; the reply and /status say until when', async () => {
    const {command, calls} = await withCommands();
    const reply = await command('/pause 3h');
    assert.match(reply.text, /\(until .*\)\. No Checks run until then; the Pause ends on its own\.$/);
    assert.ok(pauseState.readPause(calls.pausedFile).until > new Date(Date.now() + 179 * MIN));
    const status = await command('/status');
    assert.match(status.text, /^Account test: paused since .* \(until .*\)\nNext Check: none while paused\nDate rules: no excluded dates, before 2031-01-01, min 2 days out\n\nHourly stats /);
    assert.match(status.text, /\nMode: paused since /);
    assert.match((await command('/pause tomorrow')).text, /^Cannot read "tomorrow"/);
});

test('/resume removes the Pause; a second /resume says it is not paused', async () => {
    const {command, calls} = await withCommands();
    await command('/pause');
    assert.match((await command('/resume')).text, /^Account test resumed\. Checks run again from now\.$/);
    assert.equal(fs.existsSync(calls.pausedFile), false);
    assert.equal((await command('/resume')).text, 'Account test is not paused.');
    assert.match((await command('/status')).text, /^Account test: running\n/);
});

test('/check while paused runs a Dry run and writes no cap entries', async () => {
    const {command, calls} = await withCommands();
    await command('/pause');
    const reply = await command('/check');
    assert.match(reply.text, /^Dry run started\./);
    await until(() => calls.messages.some(m => /^Dry run successful/.test(m)), 'the dry-run report');
    assert.match(calls.messages.find(m => /^Dry run/.test(m)), /Candidate date 2030-04-01; available times: 09:00\. No appointment was changed/);
    assert.deepEqual(calls.statuses, ['dry-run']);
    assert.deepEqual(calls.entries, [{status: 'dry-run'}], 'no remaining, bookedDate or reconcile entries');
    assert.deepEqual(calls.posts, []);
    assert.ok(fs.existsSync(calls.pausedFile), 'still paused');
});

test('/check is refused within 10 minutes of the last Check and during a Login stop', async () => {
    const recent = [{timestamp: new Date(Date.now() - 4 * MIN).toISOString(), status: 'no-slots'}];
    const one = await withCommands({records: recent});
    assert.match((await one.command('/check')).text, /^\/check Not run: the last Check was 4 min ago\. Try again in 6 min\.$/);
    assert.deepEqual(one.calls.urls, []);

    const stopped = [{timestamp: new Date(Date.now() - 60 * MIN).toISOString(), status: 'login-stop', configHash: 'hash-1'}];
    const two = await withCommands({records: stopped});
    assert.match((await two.command('/check')).text, /^\/check Not run: Login stop since /);
    assert.deepEqual(two.calls.urls, []);
});

test('/check right after another /check is refused by the 10-minute gap', async () => {
    const {command, calls} = await withCommands();
    await command('/check');
    await until(() => calls.statuses.length === 1, 'the first Dry run');
    assert.match((await command('/check')).text, /Not run: the last Check was 0 min ago/);
    assert.deepEqual(calls.statuses, ['dry-run']);
});

test('messages from other chats get no reply and do not act', async () => {
    const {tg, command, calls} = await withCommands();
    tg.send('/pause', 999);
    tg.send('/pause', 999);
    // A reply to a later command from the Account chat shows the earlier ones were handled.
    await command('/status');
    assert.equal(calls.replies.length, 1);
    assert.equal(fs.existsSync(calls.pausedFile), false);
    assert.equal(calls.logs.filter(l => /Ignoring Telegram messages from chat 999/.test(l)).length, 1);
});

test('unknown text gets the help reply', async () => {
    const {command} = await withCommands();
    assert.match((await command('hi bot')).text, /^Commands:\n\/pause - /);
});

test('a 409 Conflict stops polling with one alert, and Checks go on', async () => {
    let polls = 0;
    const getUpdates = async () => {
        polls++;
        const err = new Error('ETELEGRAM: 409 Conflict: terminated by other getUpdates request');
        err.code = 'ETELEGRAM';
        err.response = {statusCode: 409};
        throw err;
    };
    const {app, calls} = await setup([], [], {settings: ALWAYS, getUpdates});
    const poller = app.startCommands();
    await until(() => poller.stopped && calls.messages.length === 1, 'the conflict alert');
    assert.match(calls.messages[0], /^Telegram commands stopped: another instance is polling this bot token \(409 Conflict\)\. Checks continue here\./);
    assert.equal(polls, 1);
    await app.loopIteration();
    assert.equal(calls.urls[0], 'login', 'the Check still runs');
    assert.deepEqual(calls.statuses, ['no-slots']);
    assert.equal(calls.messages.filter(m => /409/.test(m)).length, 1, 'one alert only');
});

test('TELEGRAM_COMMANDS=off never polls', async () => {
    let polls = 0;
    const {app, calls} = await setup([], [], {settings: {...ALWAYS, TELEGRAM_COMMANDS: false}, getUpdates: async () => { polls++; return []; }});
    assert.equal(app.startCommands(), null);
    assert.equal(polls, 0);
    assert.ok(calls.logs.includes('Telegram commands are off (TELEGRAM_COMMANDS=off)'));
});

test('hourly stats keep coming while paused, with mode: paused since', async () => {
    const {app, calls} = await setup([], [], {settings: ALWAYS});
    pauseState.writePause(calls.pausedFile, {since: new Date(2030, 0, 1, 18, 30)});
    const hour = new Date();
    hour.setMinutes(0, 0, 0);
    const text = await app.sendHourlyStats(hour);
    assert.match(text, /\nMode: paused since 2030-01-01 18:30 \(until \/resume\)$/);
});
