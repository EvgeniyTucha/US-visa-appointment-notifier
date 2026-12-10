const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// Loads index.js with fake dependencies and a fake page that plays the portal.
// options.warning: /appointment shows the Scheduling Limit Warning (default true).
// options.remaining: the count on the warning (default 3; null = unreadable).
// options.booked / options.bookedAfter: booked date before / after the POST.
// options.dates / options.times: the days.json and times.json answers.
async function setup(t, options = {}) {
    const dir = fs.mkdtempSync(path.join(__dirname, 'reschedule-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const accountDir = path.join(dir, 'accounts', 'test');
    fs.mkdirSync(accountDir, {recursive: true});
    fs.writeFileSync(path.join(accountDir, 'config.env'), [
        "EMAIL='test@example.com'", "PASSWORD='test'", "COUNTRY_CODE='en-ca'", "SCHEDULE_ID='1'", "FACILITY_ID='95'",
        "NOTIFY_TG_CHAT_ID='1'",
    ].join('\n') + '\n');
    if (options.dateRules !== null) {
        fs.writeFileSync(path.join(accountDir, 'date-rules.json'), JSON.stringify(
            options.dateRules || {excludedDates: [], notifyBefore: '2031-01-01', earliestDateShift: 2}));
    }
    if (options.legacy) fs.appendFileSync(path.join(accountDir, 'config.env'), options.legacy);
    const attemptLog = path.join(accountDir, 'attempt-log.jsonl');
    const warning = options.warning !== false;
    const calls = {urls: [], headers: [], posts: [], messages: [], screenshots: [], logs: [],
        trace: {events: [], keeps: 0, saves: [], snapshots: []}};
    let url;
    let posted = false;
    let navigated = false;
    const field = {type: async () => {}, click: async () => {}};
    const form = {
        $eval: async selector => `value-of-${/name="([^"]+)"/.exec(selector)[1]}`,
        evaluate: async () => 'https://portal/appointment',
    };
    const page = {
        goto: async value => { url = value; calls.urls.push(value); },
        setUserAgent: async () => {},
        waitForNavigation: async () => { navigated = true; },
        setExtraHTTPHeaders: async value => calls.headers.push(value),
        $: async selector => {
            // After submitting, the portal shows the sign-in form again only when it rejected the login.
            if (selector === 'form#sign_in_form') return navigated && !options.loginRejected ? null : {$: async () => field};
            assert.equal(selector, 'form#appointment-form');
            if (options.formMissing) return null;
            if (warning && !url.includes('confirmed_limit_message=1')) return null;
            return form;
        },
        evaluate: async (fn, ...args) => {
            const source = fn.toString();
            if (source.includes('remaining attempt')) return options.remaining === undefined ? 3 : options.remaining;
            if (source.includes('fetch(')) {
                posted = true;
                calls.posts.push({action: args[0], formData: args[1]});
                return {status: 200, ok: true, redirected: true, url: 'done'};
            }
            if (source.includes('flash_messages')) return 'Invalid email or password.';
            if (url.endsWith('/users/sign_in')) return options.booked || '1 June, 2030, 10:00';
            if (url.endsWith('/niv')) return posted ? (options.bookedAfter || '1 April, 2030, 10:00') : (options.booked || '1 June, 2030, 10:00');
            if (url.includes('/days/')) return options.daysBody !== undefined ? options.daysBody : JSON.stringify((options.dates || ['2030-04-01']).map(date => ({date})));
            if (url.includes('/times/')) return JSON.stringify({available_times: options.times || ['09:00']});
            throw new Error('Unexpected page evaluation on ' + url);
        },
        close: async () => {},
    };
    const browser = {newPage: async () => page, close: async () => {}};
    const replacements = {
        'puppeteer-extra': {use: () => {}, launch: async () => browser},
        'puppeteer-extra-plugin-stealth': () => () => {},
        './utils': {delay: async () => {}, logStep: msg => calls.logs.push(msg)},
        './notifier': {
            configureNotifier: () => {},
            sendTelegramNotification: async msg => calls.messages.push(msg),
            sendTelegramScreenshot: async (p, name) => calls.screenshots.push(name),
            sendTelegramScreenshotSecure: async () => {},
        },
        './trace': {
            noopTrace: {event() {}, async snapshot() {}},
            createTrace: traceOptions => (calls.trace.options = traceOptions, {
                keep() { calls.trace.keeps++; },
                get important() { return calls.trace.keeps > 0; },
                event(step, data) { calls.trace.events.push({step, ...data}); },
                error(err) { calls.trace.events.push({step: 'error', message: err.message}); },
                attachPage() {},
                async snapshot(p, label) { calls.trace.snapshots.push(label); },
                save(outcome) { calls.trace.saves.push(outcome); return 'trace.json'; },
            }),
        },
    };
    const originalLoad = Module._load;
    const indexPath = require.resolve('../index');
    delete require.cache[indexPath];
    Module._load = function (request, parent) {
        if (parent && parent.filename === indexPath && Object.hasOwn(replacements, request)) return replacements[request];
        return originalLoad.apply(this, arguments);
    };
    try {
        const log = () => fs.existsSync(attemptLog)
            ? fs.readFileSync(attemptLog, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
            : [];
        const app = require('../index');
        await app.start({env: {DATA_DIR: dir}, appDir: dir});
        return {app, calls, page, log, attemptLog};
    } finally {
        Module._load = originalLoad;
        delete require.cache[indexPath];
    }
}

const date = new Date(2030, 3, 1);
const APPOINTMENT = 'https://ais.usvisa-info.com/en-ca/niv/schedule/1/appointment';
const CONFIRMED = APPOINTMENT + '?confirmed_limit_message=1&commit=Continue';
const BASE = 'https://ais.usvisa-info.com/en-ca/niv';

test('reschedule follows the Scheduling Limit Warning Continue link and posts the form', async t => {
    const {app, calls, page} = await setup(t);
    await app.reschedule(page, date, '09:00', '95');
    assert.deepEqual(calls.urls, [APPOINTMENT, CONFIRMED, BASE]);
    assert.deepEqual(calls.headers[0], {}, 'the HTML pages are opened without the JSON/XHR headers');
    assert.ok(calls.logs.some(line => line.includes('remaining attempts: 3')));
    assert.deepEqual(calls.posts, [{
        action: 'https://portal/appointment',
        formData: {
            authenticity_token: 'value-of-authenticity_token',
            confirmed_limit_message: 'value-of-confirmed_limit_message',
            use_consulate_appointment_capacity: 'value-of-use_consulate_appointment_capacity',
            'appointments[consulate_appointment][facility_id]': '95',
            'appointments[consulate_appointment][date]': '2030-04-01',
            'appointments[consulate_appointment][time]': '09:00',
            commit: 'Reschedule',
        },
    }]);
    assert.match(calls.messages[0], /Rescheduled Successfully! 2030-04-01 09:00/);
});

test('reschedule posts straight away when the form is shown without the warning', async t => {
    const {app, calls, page} = await setup(t, {warning: false});
    await app.reschedule(page, date, '09:00', '95');
    assert.deepEqual(calls.urls, [APPOINTMENT, BASE]);
    assert.equal(calls.posts.length, 1);
});

test('reschedule alerts once and rethrows when the booked date did not change', async t => {
    const {app, calls, page} = await setup(t, {bookedAfter: '2 May, 2030, 10:00'});
    const error = await app.reschedule(page, date, '09:00', '95').then(() => null, err => err);
    assert.match(error.message, /not confirmed/);
    assert.equal(error.alerted, true);
    assert.match(calls.messages[0], /Reschedule Failed\. 2030-04-01 09:00\. Status: 200/);
});

test('reschedule does not post when the form is missing or the count changed', async t => {
    const missing = await setup(t, {formMissing: true});
    await assert.rejects(missing.app.reschedule(missing.page, date, '09:00', '95'), /Reschedule form not found/);
    assert.equal(missing.calls.posts.length, 0);
    const changed = await setup(t, {remaining: 2});
    await assert.rejects(changed.app.reschedule(changed.page, date, '09:00', '95', () => {}, {expectedRemaining: 3}), /changed from 3 to 2/);
    assert.equal(changed.calls.posts.length, 0);
});

test('a check reschedules while more than the Reserve remains and logs it', async t => {
    const {app, calls, log} = await setup(t);
    assert.deepEqual(await app.process(), {status: 'rescheduled'});
    assert.equal(calls.posts.length, 1);
    assert.deepEqual(log().map(r => [r.status, r.remaining, r.bookedDate, r.closestDate]),
        [['rescheduled', 3, '2030-04-01', '2030-04-01']]);
});

test('only the Reserve left: notify-only, once per new earlier date', async t => {
    const first = await setup(t, {remaining: 1});
    assert.deepEqual(await first.app.process(), {status: 'no-slots'});
    assert.equal(first.calls.posts.length, 0);
    assert.match(first.calls.messages.join('\n'), /Earlier date available: 2030-04-01.*only the Reserve is left/);
    assert.equal(first.log()[0].alertedDate, '2030-04-01');

    const again = await setup(t, {remaining: 1});
    fs.copyFileSync(first.attemptLog, again.attemptLog);
    await again.app.process();
    assert.deepEqual(again.calls.messages, [], 'the same date is not alerted twice');
});

test('an unreadable count fails closed', async t => {
    const {app, calls} = await setup(t, {remaining: null});
    await app.process();
    assert.equal(calls.posts.length, 0);
    assert.match(calls.messages.join('\n'), /Could not read the remaining reschedule attempts/);
});

test('a POST that is not confirmed is logged as unconfirmed and alerted once', async t => {
    const {app, calls, log} = await setup(t, {bookedAfter: '1 June, 2030, 10:00'});
    assert.deepEqual(await app.process(), {status: 'unconfirmed'});
    assert.equal(log()[0].status, 'unconfirmed');
    assert.equal(calls.messages.filter(msg => msg.startsWith('Huston we have a problem:')).length, 0, 'no second alert');
});

test('a dry run reports the cap decision, opens the form and never posts', async t => {
    const {app, calls, log} = await setup(t, {remaining: 1});
    assert.deepEqual(await app.process(true), {status: 'dry-run'});
    assert.equal(calls.posts.length, 0);
    assert.match(calls.messages[0], /Dry run successful: Candidate date 2030-04-01; available times: 09:00\. No appointment was changed\. Remaining attempts: 1, Reserve: 1; the bot would not reschedule \(only the Reserve is left\)/);
    assert.ok(calls.urls.includes(CONFIRMED));
    assert.deepEqual(log().map(r => r.status), ['dry-run']);
    assert.equal(log()[0].remaining, undefined, 'dry runs record no cap fields');
});

test('an invalid attempt log stops checks before the browser opens', async t => {
    const {app, calls, attemptLog} = await setup(t);
    fs.writeFileSync(attemptLog, 'not json\n');
    assert.deepEqual(await app.process(), {blocked: true, reason: 'invalid-log', stop: true});
    assert.deepEqual(calls.urls, []);
});

test('an invalid config.env skips the check and alerts once until it is fixed', async t => {
    const {app, calls, attemptLog} = await setup(t);
    const configFile = path.join(path.dirname(attemptLog), 'config.env');
    const valid = fs.readFileSync(configFile, 'utf8');
    fs.writeFileSync(configFile, valid.replace("FACILITY_ID='95'", "FACILITY_ID='x'"));
    assert.deepEqual(await app.process(), {status: 'config-invalid'});
    assert.deepEqual(await app.process(), {status: 'config-invalid'});
    assert.equal(calls.messages.filter(msg => /FACILITY_ID must be a number/.test(msg)).length, 1);
    assert.deepEqual(calls.urls, [], 'no login with an invalid config');
    fs.writeFileSync(configFile, valid);
    assert.deepEqual(await app.process(), {status: 'rescheduled'});
});

test('the Candidate date skips excluded dates; times are fetched only for it', async t => {
    const {app, calls, log} = await setup(t, {
        dates: ['2030-03-01', '2030-04-01', '2030-04-02'],
        dateRules: {excludedDates: [{from: '2030-03-01', to: '2030-03-01'}, {from: '2030-04-01', to: '2030-04-01'}], notifyBefore: null, earliestDateShift: 2},
        bookedAfter: '2 April, 2030, 10:00',
    });
    assert.deepEqual(await app.process(), {status: 'rescheduled'});
    assert.equal(calls.posts[0].formData['appointments[consulate_appointment][date]'], '2030-04-02');
    assert.equal(calls.urls.filter(url => url.includes('/times/')).length, 1);
    assert.deepEqual([log()[0].earliestDate, log()[0].candidateDate], ['2030-03-01', '2030-04-02']);
});

test('no Candidate date: no times lookup and no reschedule', async t => {
    const {app, calls} = await setup(t, {dates: ['2030-06-01'], booked: '1 June, 2030, 10:00'});
    assert.deepEqual(await app.process(), {status: 'no-slots'});
    assert.equal(calls.urls.filter(url => url.includes('/times/')).length, 0);
    assert.equal(calls.posts.length, 0);
    assert.ok(calls.logs.some(line => line.startsWith('selected date: none')));
});

test('an invalid date-rules.json skips checks with one alert', async t => {
    const {app, calls, attemptLog} = await setup(t);
    fs.writeFileSync(path.join(path.dirname(attemptLog), 'date-rules.json'), '{"notifyBefore": "soon"}');
    assert.deepEqual(await app.process(), {status: 'config-invalid'});
    assert.deepEqual(await app.process(), {status: 'config-invalid'});
    assert.equal(calls.messages.filter(msg => /notifyBefore/.test(msg)).length, 1);
    assert.deepEqual(calls.urls, []);
});

test('the old Date rule keys in config.env are copied into date-rules.json once', async t => {
    const {calls, attemptLog} = await setup(t, {dateRules: null, legacy: "NOTIFY_ON_DATE_BEFORE='2031-01-01'\nEARLIEST_DATE_SHIFT='3'\n"});
    const rules = JSON.parse(fs.readFileSync(path.join(path.dirname(attemptLog), 'date-rules.json'), 'utf8'));
    assert.deepEqual([rules.notifyBefore, rules.earliestDateShift, rules.updatedBy], ['2031-01-01', 3, 'config.env']);
    assert.equal(calls.messages.filter(msg => /were copied from config.env/.test(msg)).length, 1);
});

test('two rejected sign-ins in a row set a Login stop: no more logins until the login keys change', async t => {
    const {app, calls, log, attemptLog} = await setup(t, {loginRejected: true});
    assert.deepEqual(await app.process(), {status: 'error'});
    assert.match(calls.messages.join('\n'), /Sign-in rejected: Invalid email or password/);
    assert.deepEqual(await app.process(), {status: 'error'});
    assert.match(calls.messages.at(-1), /Login stop for Account test: login failed 2 times in a row/);
    assert.deepEqual(log().map(r => r.status), ['error', 'error', 'login-stop']);
    const logins = calls.urls.length;
    assert.deepEqual(await app.process(), {status: 'login-stop'});
    assert.equal(calls.urls.length, logins, 'no login while stopped');
    const configFile = path.join(path.dirname(attemptLog), 'config.env');
    fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace("PASSWORD='test'", "PASSWORD='new'"));
    await app.process();
    assert.match(calls.messages.join('\n'), /Login stop is cleared/);
    assert.ok(calls.urls.length > logins, 'logs in again');
});

test('a failure of the same kind alerts once per Failure streak', async t => {
    const {app, calls} = await setup(t, {daysBody: '<html>maintenance</html>'});
    await app.process();
    await app.process();
    assert.equal(calls.messages.filter(msg => /page-changed/i.test(msg)).length, 1);
});

test('hourly stats are built from the attempt log and sent inside Operating hours', async t => {
    const {app, calls} = await setup(t);
    await app.process();
    const text = await app.sendHourlyStats(new Date(Date.now() + 60 * 60 * 1000));
    assert.match(text, /Checks: 1/);
    assert.equal(calls.messages.at(-1), text);
});

test('a trace is saved for a reschedule and an error, not for an ordinary check', async t => {
    const done = await setup(t);
    assert.deepEqual(await done.app.process(), {status: 'rescheduled'});
    assert.deepEqual(done.calls.trace.saves, ['rescheduled']);
    assert.ok(done.calls.trace.events.some(e => e.step === 'reschedule-post'));
    assert.match(done.calls.trace.options.dir, /accounts[\\/]test[\\/]traces$/);

    const quiet = await setup(t, {dates: ['2030-06-01'], booked: '1 June, 2030, 10:00'});
    await quiet.app.process();
    assert.deepEqual(quiet.calls.trace.saves, []);

    const failed = await setup(t, {daysBody: 'not json'});
    await failed.app.process();
    assert.deepEqual(failed.calls.trace.saves, ['error']);
    assert.ok(failed.calls.trace.snapshots.includes('on-error'));
});
