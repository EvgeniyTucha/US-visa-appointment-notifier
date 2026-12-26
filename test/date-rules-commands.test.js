// Date rules from Telegram end to end through index.js (docs/adr/0005):
// commands write date-rules.json, the next Check reads it. Telegram, the browser
// and the log are mocked by the harness; date-rules.json is a real temp file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {setup} = require('./app-harness');
const dateRules = require('../date-rules');
const {ConfigError} = require('../config');

const ALWAYS = {OPERATING_HOURS: {start: 0, end: 24}};
const DAYS = [{date: '2030-04-01'}, {date: '2030-05-01'}];

function telegram() {
    const queue = [];
    let wake = null;
    let id = 0;
    const getUpdates = async () => {
        while (!queue.length) await new Promise(resolve => { wake = resolve; });
        return queue.splice(0);
    };
    const send = text => {
        queue.push({update_id: ++id, message: {chat: {id: 1}, from: {id: 7, username: 'alex'}, text}});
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
    const harness = await setup(DAYS, ['09:00'], {settings: ALWAYS, getUpdates: tg.getUpdates, ...options});
    harness.app.startCommands();
    const command = async text => {
        const before = harness.calls.replies.length;
        tg.send(text);
        await until(() => harness.calls.replies.length > before, `a reply to ${text}`);
        return harness.calls.replies.at(-1).text;
    };
    const stored = () => dateRules.readDateRules(harness.calls.dateRulesFile).rules;
    return {...harness, command, stored};
}

test('/exclude changes the next Check\'s Candidate date; the reply shows the new rules', async () => {
    const {app, calls, command, stored} = await withCommands({bookedDate: '1 May, 2030, 10:00'});
    const reply = await command('/exclude 2030-04-01');
    assert.match(reply, /^Excluded 2030-04-01\. Applies from the next Check\.\n\nDate rules:\nExcluded dates: 2030-04-01\nLatest date \(\/before\): before 2031-01-01\nMin days from today \(\/mindays\): 2\nChanged .* UTC by @alex$/);
    assert.equal(stored().updatedBy, '@alex');
    assert.ok(calls.logs.some(line => /^Account test: Date rules changed by @alex \(\/exclude 2030-04-01\): Date rules: 1 excluded range/.test(line)));
    await app.process();
    assert.ok(calls.logs.includes('selected date: 2030-05-01 (skipped 1 excluded)'));
    assert.deepEqual(calls.statuses, ['rescheduled']);
});

test('/exclude merges ranges and comma or space lists; /include splits a range or says nothing to remove', async () => {
    const {command, stored} = await withCommands();
    await command('/exclude 2030-04-01..2030-04-10, 2030-04-05..2030-04-20 2030-06-01');
    assert.deepEqual(stored().excludedDates, [{from: '2030-04-01', to: '2030-04-20'}, {from: '2030-06-01', to: '2030-06-01'}]);
    const split = await command('/include 2030-04-10..2030-04-12');
    assert.match(split, /^Removed 2030-04-10\.\.2030-04-12 from the Excluded dates\. Applies from the next Check\.\n\nDate rules:\nExcluded dates: 2030-04-01\.\.2030-04-09, 2030-04-13\.\.2030-04-20, 2030-06-01\n/);
    const updatedAt = stored().updatedAt;
    assert.match(await command('/include 2030-07-01'), /^Nothing to remove: 2030-07-01 is not in the Excluded dates\.\n\nDate rules:\n/);
    assert.equal(stored().updatedAt, updatedAt, 'nothing written');
    assert.equal(await command('/excluded'), 'Excluded dates: 2030-04-01..2030-04-09, 2030-04-13..2030-04-20, 2030-06-01');
    assert.match(await command('/exclude next week'), /^"next" is not a date or range/);
    assert.match(await command('/exclude'), /^Use \/exclude YYYY-MM-DD/);
});

test('ranges that have ended are pruned on every write', async () => {
    const {command, stored} = await withCommands({excludedDates: [{from: '2020-01-01', to: '2020-01-05'}, {from: '2030-04-01', to: '2030-04-01'}]});
    await command('/mindays 3');
    assert.deepEqual(stored().excludedDates, [{from: '2030-04-01', to: '2030-04-01'}]);
    assert.match(await command('/exclude 2020-02-01'), /^Nothing to exclude: these dates have passed\./);
});

test('warnings: an exclusion covering the Booked appointment, and a /before date after it', async () => {
    const records = [{timestamp: new Date().toISOString(), status: 'no-slots', bookedDate: '2030-05-05'}];
    const {command, stored} = await withCommands({records});
    const excluded = await command('/exclude 2030-05-01..2030-05-10');
    assert.match(excluded, /^Excluded 2030-05-01\.\.2030-05-10\. Applies from the next Check\.\nWarning: this covers your Booked appointment \(2030-05-05\)\. The bot only moves the appointment earlier, never later/);
    assert.doesNotMatch(await command('/exclude 2030-04-01'), /Warning/);
    const before = await command('/before 2030-06-01');
    assert.match(before, /^Only dates before 2030-06-01 now qualify\. Applies from the next Check\.\nNote: 2030-06-01 is after your Booked appointment \(2030-05-05\), so it has no effect/);
    assert.equal(stored().notifyBefore, '2030-06-01', 'accepted all the same');
    assert.doesNotMatch(await command('/before 2030-05-01'), /Note:/);
});

test('/before none, /mindays and /rules; bad arguments are refused without a write', async () => {
    const {app, calls, command, stored} = await withCommands();
    assert.match(await command('/before none'), /^No latest date now: only the Booked appointment limits\./);
    assert.equal(stored().notifyBefore, null);
    assert.match(await command('/mindays 0'), /^Dates must now be at least 0 days from today\./);
    assert.equal(stored().earliestDateShift, 0);
    const updatedAt = stored().updatedAt;
    assert.match(await command('/mindays 61'), /from 0 to 60/);
    assert.match(await command('/before 2020-01-01'), /is not after today/);
    assert.match(await command('/before'), /^Use \/before YYYY-MM-DD/);
    assert.equal(stored().updatedAt, updatedAt);
    assert.match(await command('/rules'), /^Date rules:\nExcluded dates: none\nLatest date \(\/before\): none \(only the Booked appointment limits\)\nMin days from today \(\/mindays\): 0\n/);
    await app.process();
    assert.deepEqual(calls.statuses, ['rescheduled'], 'notifyBefore null is no limit');
});

test('the help reply lists the Date rule commands', async () => {
    const {command} = await withCommands();
    const help = await command('/help');
    for (const name of ['/rules', '/excluded', '/exclude', '/include', '/before', '/mindays']) assert.ok(help.includes(name), name);
});

test('/status has a one-line summary of the Date rules', async () => {
    const {command} = await withCommands({excludedDates: [{from: '2030-04-01', to: '2030-04-03'}]});
    assert.match(await command('/status'), /^Account test: running\nNext Check: .*\nDate rules: 1 excluded range \(2030-04-01\.\.2030-04-03\), before 2031-01-01, min 2 days out\n\n/);
});

test('an invalid date-rules.json skips Checks with one alert, refuses writes and shows in /status', async () => {
    const {app, calls, command} = await withCommands();
    fs.writeFileSync(calls.dateRulesFile, '{"notifyBefore": "soon"}');
    assert.deepEqual(await app.process(), {status: 'config-invalid'});
    assert.deepEqual(await app.process(), {status: 'config-invalid'});
    assert.deepEqual(calls.urls, [], 'no login');
    assert.deepEqual(calls.entries, []);
    assert.equal(calls.messages.length, 1, 'one alert, not one per Check');
    assert.match(calls.messages[0], /^Account test: date-rules\.json: notifyBefore must be a date .*\. Skipping checks until date-rules\.json is fixed/);

    assert.match(await command('/exclude 2030-04-01'), /^Not changed: date-rules\.json: notifyBefore must be a date/);
    assert.match(await command('/mindays 3'), /^Not changed: /);
    assert.equal(fs.readFileSync(calls.dateRulesFile, 'utf8'), '{"notifyBefore": "soon"}', 'never overwritten');
    assert.match(await command('/rules'), /^The Date rules cannot be read: /);
    assert.match(await command('/status'), /\nDate rules: invalid \(date-rules\.json: notifyBefore must be a date .*\); Checks are skipped\n/);

    fs.unlinkSync(calls.dateRulesFile);
    await app.process();
    assert.deepEqual(calls.statuses, ['rescheduled'], 'Checks resume with the defaults once the file is gone');
});

test('upgrade: the old config.env values are copied once into date-rules.json, with one message, and Checks go on', async () => {
    const legacyDateRules = {EXCLUDED_DATES: '2030-04-01,2020-01-01', NOTIFY_ON_DATE_BEFORE: '2031-01-01', EARLIEST_DATE_SHIFT: '3'};
    const first = await setup(DAYS, ['09:00'], {dateRules: null, legacyDateRules});
    assert.deepEqual(dateRules.readDateRules(first.calls.dateRulesFile).rules, {
        excludedDates: [{from: '2030-04-01', to: '2030-04-01'}], notifyBefore: '2031-01-01', earliestDateShift: 3,
        updatedAt: dateRules.readDateRules(first.calls.dateRulesFile).rules.updatedAt, updatedBy: 'config.env'});
    assert.equal(first.calls.messages.length, 1);
    assert.match(first.calls.messages[0], /^Account test: the Date rules \(EXCLUDED_DATES, NOTIFY_ON_DATE_BEFORE, EARLIEST_DATE_SHIFT\) were copied from config\.env into date-rules\.json\. .* The lines in config\.env are now ignored and can be deleted\.\n\nDate rules:\nExcluded dates: 2030-04-01\n/);
    await first.app.process();
    assert.ok(first.calls.logs.includes('selected date: 2030-05-01 (skipped 1 excluded)'));

    // A restart with the lines still there: no second copy, only a warning, and the file wins.
    dateRules.writeDateRules(first.calls.dateRulesFile, dateRules.defaultRules());
    const second = await setup(DAYS, ['09:00'], {pausedFile: first.calls.pausedFile, legacyDateRules, settings: ALWAYS});
    assert.deepEqual(second.calls.messages, []);
    assert.ok(second.calls.logs.some(line => /^Warning: Account test: config\.env still has EXCLUDED_DATES, NOTIFY_ON_DATE_BEFORE, EARLIEST_DATE_SHIFT: ignored/.test(line)));
    assert.deepEqual(dateRules.readDateRules(first.calls.dateRulesFile).rules.excludedDates, []);
    await second.app.process();
    assert.ok(second.calls.logs.includes('selected date: 2030-04-01'));
    assert.match(await second.app.commandActions.status({id: 'test', config: {paths: {dateRules: first.calls.dateRulesFile}, legacyDateRules}}, {now: new Date()}),
        /\nWarning: config\.env still has EXCLUDED_DATES, NOTIFY_ON_DATE_BEFORE, EARLIEST_DATE_SHIFT: ignored, the Date rules are in date-rules\.json/);
});

test('upgrade: no old lines and no file means the defaults, and nothing is written', async () => {
    const {app, calls} = await setup(DAYS, ['09:00'], {dateRules: null});
    assert.equal(fs.existsSync(calls.dateRulesFile), false);
    assert.deepEqual(calls.messages, []);
    await app.process();
    assert.deepEqual(calls.statuses, ['rescheduled']);
});

test('upgrade: an old value that cannot be copied stops the bot at startup', async () => {
    await assert.rejects(setup(DAYS, ['09:00'], {dateRules: null, legacyDateRules: {NOTIFY_ON_DATE_BEFORE: 'soon'}}),
        err => err instanceof ConfigError && /cannot copy the Date rules from config\.env into date-rules\.json: NOTIFY_ON_DATE_BEFORE/.test(err.message));
});

test('a Date rule change does not end a Login stop', async () => {
    const records = [{timestamp: new Date().toISOString(), status: 'login-stop', configHash: 'hash-1'}];
    const {app, calls, command} = await withCommands({records});
    await command('/exclude 2030-04-01');
    assert.deepEqual(await app.process(), {status: 'login-stop'});
    assert.deepEqual(calls.urls, []);
});
