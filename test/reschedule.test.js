const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Loads index.js with fake dependencies and a fake page that plays the portal.
// options.warning: /appointment shows the Scheduling Limit Warning first.
// options.bookedAfter: the booked date the account page shows after the POST.
function setup(options = {}) {
    const calls = {urls: [], headers: [], posts: [], messages: [], logs: []};
    let url;
    const form = {
        $eval: async selector => `value-of-${/name="([^"]+)"/.exec(selector)[1]}`,
        evaluate: async () => 'https://portal/appointment',
    };
    const page = {
        goto: async value => { url = value; calls.urls.push(value); },
        setExtraHTTPHeaders: async value => calls.headers.push(value),
        $: async selector => {
            assert.equal(selector, 'form#appointment-form');
            if (options.formMissing) return null;
            if (options.warning && !url.includes('confirmed_limit_message=1')) return null;
            return form;
        },
        evaluate: async (fn, ...args) => {
            const source = fn.toString();
            if (source.includes('remaining attempt')) return 2;
            if (source.includes('fetch(')) {
                calls.posts.push({action: args[0], formData: args[1]});
                return {status: 200, ok: true, redirected: true, url: 'done'};
            }
            if (url === 'base') return options.bookedAfter || '1 April, 2030, 10:00';
            throw new Error('Unexpected page evaluation on ' + url);
        },
    };
    const replacements = {
        'puppeteer-extra': {use: () => {}},
        './utils': {delay: async () => {}, logStep: msg => calls.logs.push(msg)},
        './notifier': {
            sendTelegramNotification: async msg => calls.messages.push(msg),
            sendTelegramScreenshot: async () => {},
            sendTelegramScreenshotSecure: async () => {},
        },
        './cronJob': {},
        './config': {
            siteInfo: {APPOINTMENTS_URL: 'appointment', BASE_DATA_URL: 'base'},
            OPERATING_HOURS: {start: 0, end: 24},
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
        return {app: require('../index'), calls, page};
    } finally {
        Module._load = originalLoad;
        delete require.cache[indexPath];
    }
}

const date = new Date(2030, 3, 1);

test('follows the Scheduling Limit Warning Continue link and posts the form', async () => {
    const {app, calls, page} = setup({warning: true});
    await app.reschedule(page, date, '09:00', '95');
    assert.deepEqual(calls.urls, ['appointment', 'appointment?confirmed_limit_message=1&commit=Continue', 'base']);
    assert.deepEqual(calls.headers[0], {}, 'the HTML pages are opened without the JSON/XHR headers');
    assert.ok(calls.logs.some(line => line.includes('remaining attempts: 2')));
    assert.equal(calls.posts.length, 1);
    assert.deepEqual(calls.posts[0], {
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
    });
    assert.match(calls.messages[0], /Rescheduled Successfully! 2030-04-01 09:00/);
});

test('posts straight away when the form is shown without the warning', async () => {
    const {app, calls, page} = setup();
    await app.reschedule(page, date, '09:00', '95');
    assert.deepEqual(calls.urls, ['appointment', 'base']);
    assert.equal(calls.posts.length, 1);
});

test('reports a failure with the response status when the booked date did not change', async () => {
    const {app, calls, page} = setup({warning: true, bookedAfter: '2 May, 2030, 10:00'});
    await app.reschedule(page, date, '09:00', '95');
    assert.match(calls.messages[0], /Reschedule Failed\. 2030-04-01 09:00\. Status: 200/);
});

test('does not post when the form is missing even after the warning', async () => {
    const {app, calls, page} = setup({formMissing: true});
    await app.reschedule(page, date, '09:00', '95');
    assert.equal(calls.posts.length, 0);
    assert.match(calls.messages[0], /Reschedule form not found after the Scheduling Limit Warning/);
});
