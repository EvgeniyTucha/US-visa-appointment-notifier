const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const {redactText, sanitizeStep} = require('../limit-capture');

test('redacts emails, schedule ids and passport-like numbers', () => {
    assert.equal(
        redactText('jane.doe@example.com /en-ca/niv/schedule/51234567/appointment AB1234567 AA00ABCDEF'),
        '<email> /en-ca/niv/schedule/<id>/appointment <id> <id>'
    );
    assert.equal(redactText('You have 2 remaining attempt(s)'), 'You have 2 remaining attempt(s)');
});

test('keeps limit-related form values and redacts the rest', () => {
    const step = sanitizeStep('appointment', 'https://x/schedule/51234567/appointment', {
        title: 'Schedule',
        headings: ['Scheduling Limit Warning'],
        snippets: [{tag: 'p', className: '', text: 'You have 1 remaining attempt(s)', html: '<p>You have <b>1</b> remaining attempt(s)</p>'}],
        forms: [{id: 'f', method: 'post', action: '/en-ca/niv/schedule/51234567/appointment', fields: [
            {name: 'authenticity_token', type: 'hidden', value: 'secret-token'},
            {name: 'confirmed_limit_message', type: 'hidden', value: '1'},
            {name: 'use_consulate_appointment_capacity', type: 'hidden', value: 'true'},
            {name: 'applicant_name', type: 'text', value: 'Jane Doe'},
            {name: 'agree', type: 'checkbox', value: 'yes', checked: true},
        ]}],
    });
    assert.equal(step.url, 'https://x/schedule/<id>/appointment');
    assert.equal(step.forms[0].action, '/en-ca/niv/schedule/<id>/appointment');
    assert.deepEqual(step.forms[0].fields.map(f => f.value), ['<redacted>', '1', 'true', '<redacted>', '<redacted>']);
    assert.equal(step.forms[0].fields[4].checked, true);
    assert.equal(step.limitText[0].text, 'You have 1 remaining attempt(s)');
    assert.ok(!JSON.stringify(step).includes('secret-token'));
    assert.ok(!JSON.stringify(step).includes('Jane'));
});

async function setupCapture() {
    const calls = {urls: [], evaluations: [], messages: [], written: null};
    let url;
    const field = {type: async () => {}, click: async () => {}};
    const readPage = () => {};
    let signInLookups = 0;
    const page = {
        goto: async value => { url = value; calls.urls.push(value); },
        url: () => url,
        on: () => {},
        setUserAgent: async () => {},
        // The sign-in form is gone after a successful sign-in.
        $: async selector => selector === 'form#sign_in_form' && signInLookups++ > 0 ? null : {$: async () => field},
        waitForNavigation: async () => {},
        evaluate: async fn => {
            calls.evaluations.push(fn);
            if (fn === readPage) return {title: url, headings: [], snippets: [], forms: []};
            return '1 January, 2032, 10:00';
        },
        close: async () => {},
    };
    const realCapture = require('../limit-capture');
    const replacements = {
        'puppeteer-extra': {use: () => {}, launch: async () => ({newPage: async () => page, close: async () => {}})},
        'puppeteer-extra-plugin-stealth': () => () => {},
        './limit-capture': {...realCapture, readPage, writeCapture: (capture, dir) => { calls.written = capture; calls.writtenDir = dir; return 'file.json'; }},
        './utils': {delay: async () => {}, logStep: () => {}},
        './notifier': {
            configureNotifier: value => (calls.notifierConfig || []).push(value),
            sendTelegramNotification: async msg => calls.messages.push(msg),
            sendTelegramScreenshot: async () => calls.messages.push('screenshot'),
            sendTelegramScreenshotSecure: async () => calls.messages.push('screenshot'),
        },
        './config': {
            loadSettings: () => ({STATE_DIR: 'state', DATA_DIR: 'data'}),
            findAccount: () => ({id: 'test', dir: 'acct'}),
            loadAccount: () => ({
                id: 'test',
                paths: {dir: 'acct', config: 'acct/config.env', screenshots: 'acct/screenshots'},
                siteInfo: {LOGIN_URL: 'login', APPOINTMENTS_URL: 'appointment', BASE_DATA_URL: 'base', SCHEDULE_ID: '51234567'},
                loginCred: {EMAIL: 'test', PASSWORD: 'test'},
                NOTIFY_TG_CHAT_ID: '1',
            }),
        },
        './data-folder': {permissionWarnings: () => [], migrateLegacyState: () => ({}), describeMigration: () => null},
        'fs': {mkdirSync: () => {}},
    };
    const originalLoad = Module._load;
    const indexPath = require.resolve('../index');
    delete require.cache[indexPath];
    Module._load = function(request, parent) {
        if (parent && parent.filename === indexPath && Object.hasOwn(replacements, request)) return replacements[request];
        return originalLoad.apply(this, arguments);
    };
    let app;
    try {
        app = require('../index');
    } finally {
        Module._load = originalLoad;
        delete require.cache[indexPath];
    }
    await app.start();
    return {app, calls};
}

test('capture mode only reads pages and never posts or notifies', async () => {
    const {app, calls} = await setupCapture();
    const {file} = await app.captureLimit();
    assert.equal(file, 'file.json');
    assert.deepEqual(calls.urls, ['login', 'base/schedule/51234567/continue_actions', 'appointment', 'appointment?confirmed_limit_message=1&commit=Continue']);
    assert.deepEqual(calls.written.steps.map(s => s.label), ['account', 'continue_actions', 'appointment', 'appointment_confirmed']);
    assert.equal(calls.written.steps[1].url, 'base/schedule/<id>/continue_actions');
    assert.ok(calls.evaluations.every(fn => !fn.toString().includes('fetch(')));
    assert.deepEqual(calls.messages, []);
    assert.equal(calls.written.error, undefined);
    // Captures go to the Account folder, never next to the code (docs/adr/0003).
    assert.equal(calls.writtenDir.split(path.sep).join('/'), 'acct/captures');
});
