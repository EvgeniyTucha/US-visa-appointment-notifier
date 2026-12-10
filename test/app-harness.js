// Loads index.js with the browser, portal, log and Telegram mocked (shared by the index-level tests).
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dateRules = require('../date-rules');

function tempPausedFile() {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'visa-pause-')), 'paused');
}

// options.dateRules: fields of the date-rules.json written before start (the
// defaults with notifyBefore 2031-01-01 otherwise); null writes no file.
// options.excludedDates is a shortcut. The file sits next to the Pause file.
async function setup(dates, times, options = {}) {
    const pausedFile = options.pausedFile || tempPausedFile();
    const dateRulesFile = path.join(path.dirname(pausedFile), 'date-rules.json');
    if (options.dateRules !== null && !options.pausedFile) {
        dateRules.writeDateRules(dateRulesFile, {...dateRules.defaultRules(), notifyBefore: '2031-01-01',
            excludedDates: options.excludedDates || [], ...(options.dateRules || {})});
    }
    const calls = {pausedFile, dateRulesFile, replies: [], log: [...(options.records || [])],notifierConfig: [], loads: 0, appendedTo: [], rows: [], entries: [], urls: [], messages: [], screenshots: [], logs: [], evaluations: [], statuses: [], attempts: [], headers: [], posts: [], trace: {events: [], keeps: 0, saves: [], snapshots: []}};
    let url;
    const formMissing = options.formMissing === undefined ? true : options.formMissing;
    const remainingSeq = options.remaining === undefined ? [2] : [].concat(options.remaining);
    const field = {type: async () => {}, click: async () => {}};
    let signInLookups = 0;
    const form = {$eval: async () => 'value', evaluate: async () => 'https://portal/appointment'};
    const page = {
        goto: async value => { url = value; calls.urls.push(value); if (value === 'login') signInLookups = 0; },
        url: () => url,
        on: () => {},
        setUserAgent: async () => {},
        setExtraHTTPHeaders: async value => calls.headers.push(value),
        $: async selector => {
            // A rejected sign-in shows the sign-in form again.
            if (selector === 'form#sign_in_form' && signInLookups++ > 0 && !options.loginFails) return null;
            if (selector !== 'form#appointment-form') return {$: async () => field};
            if (formMissing === 'always') return null;
            if (formMissing && !url.includes('confirmed_limit_message=1')) return null;
            return form;
        },
        $eval: async () => 'value',
        waitForNavigation: async () => {},
        evaluate: async (fn, ...args) => {
            calls.evaluations.push(fn.toString());
            if (fn.toString().includes('remaining attempt')) return remainingSeq.length > 1 ? remainingSeq.shift() : remainingSeq[0];
            if (url === 'login') return options.loginFails ? 'Invalid email or password.' : (options.bookedText === undefined ? '1 January, 2032, 10:00' : options.bookedText);
            if (url === 'days') return JSON.stringify(dates);
            if (url.startsWith('times?')) return JSON.stringify({available_times: times});
            if (url.startsWith('appointment')) { calls.posts.push(args); return {status: 200, ok: true, redirected: true, url: 'done'}; }
            if (url === 'base') return options.bookedDate || '1 April, 2030, 10:00';
            throw new Error('Unexpected page evaluation: ' + url);
        },
        close: async () => {},
    };
    const browser = {newPage: async () => page, close: async () => {}};
    const replacements = {
        'puppeteer-extra': {use: () => {}, launch: async () => browser},
        'puppeteer-extra-plugin-stealth': () => () => {},
        'fs': {appendFile: (path, row, cb) => { calls.appendedTo.push(path); calls.rows.push(row); cb(null); }, mkdirSync: () => {}},
        './attempt-state': {
            checkGuard: ({path}) => { assert.equal(path, 'acct/attempt-log.jsonl'); return options.guard || {blocked: false}; },
            // The log keeps what this Check appends, so later Checks see it.
            readRecords: () => [...calls.log],
            appendAttempt: (status, {path, ...options} = {}) => { assert.equal(path, 'acct/attempt-log.jsonl'); calls.entries.push({status, ...options});
                const {availability, now, ...fields} = options;
                calls.log.push({timestamp: new Date().toISOString(), status, ...(availability || {}), ...fields}); if (['manual-reschedule', 'released'].includes(status)) return; calls.statuses.push(status); calls.attempts.push({status, ...options.availability}); },
        },
        './utils': {delay: async () => {}, logStep: msg => calls.logs.push(msg)},
        './notifier': {
            configureNotifier: value => (calls.notifierConfig || []).push(value),
            sendTelegramNotification: async msg => calls.messages.push(msg),
            sendTelegramMessage: async (chatId, msg) => calls.replies.push({chatId, text: msg}),
            createUpdatesClient: () => options.getUpdates || null,
            sendTelegramScreenshot: async (p, name) => calls.screenshots.push(name),
            sendTelegramScreenshotSecure: async () => {
                if (options.failScreenshot) throw new Error('Screenshot failed');
            },
        },
        './trace': {
            noopTrace: {event() {}, async snapshot() {}},
            createTrace: options => (calls.trace.options = options, {
                keep() { calls.trace.keeps++; },
                get important() { return calls.trace.keeps > 0; },
                event(step, data) { calls.trace.events.push({step, ...data}); },
                error(err) { calls.trace.events.push({step: 'error', message: err.message}); },
                attachPage() {},
                async snapshot(p, label) { calls.trace.snapshots.push(label); },
                save(outcome) { calls.trace.saves.push(outcome); return 'trace.json'; },
            }),
        },
        './config': {
            ConfigError: require('../config').ConfigError,
            loadSettings: () => ({TRACE_KEEP: 200, STATE_DIR: 'state', DATA_DIR: 'data', OPERATING_HOURS: {start: 16, end: 2},
                NEXT_SCHEDULE_POLL_MIN: 5, TELEGRAM_COMMANDS: true, ...(options.settings || {})}),
            findAccount: () => ({id: 'test', dir: 'acct'}),
            loadAccount: () => {
                calls.loads++;
                if (options.accountError) { const error = options.accountError(); if (error) throw error; }
                return {
                    id: 'test',
                    configHash: options.configHash || 'hash-1',
                    paths: {config: 'acct/config.env', attemptLog: 'acct/attempt-log.jsonl', datesCsv: 'acct/dates.csv', traces: 'acct/traces', screenshots: 'acct/screenshots',
                        // A real file (pause.js uses the real fs): a fresh temp folder per setup unless given.
                        paused: pausedFile, dateRules: dateRulesFile},
                    siteInfo: {LOGIN_URL: 'login', APPOINTMENTS_JSON_URL: 'days', AVAILABLE_TIMES_URL: 'times', APPOINTMENTS_URL: 'appointment', BASE_DATA_URL: 'base'},
                    loginCred: {EMAIL: 'test', PASSWORD: 'test'},
                    legacyDateRules: options.legacyDateRules || {},
                    NOTIFY_TG_CHAT_ID: '1',
                };
            },
        },
        './data-folder': {permissionWarnings: () => [], migrateLegacyState: () => ({}), describeMigration: () => null},
    };
    const originalLoad = Module._load;
    const indexPath = require.resolve('../index');
    delete require.cache[indexPath];
    Module._load = function(request, parent, isMain) {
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
    return {app, calls, page};
}

module.exports = {setup};
