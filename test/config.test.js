const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../config');

const VALID = {
    EMAIL: 'someone@example.com',
    PASSWORD: 'secret with spaces',
    COUNTRY_CODE: 'en-ca',
    SCHEDULE_ID: '51234567',
    FACILITY_ID: '95',
    NOTIFY_TG_CHAT_ID: '-100123',
};
// The Date rule keys of a config.env from before docs/adr/0005.
const LEGACY = {
    NOTIFY_ON_DATE_BEFORE: '2031-01-01',
    EARLIEST_DATE_SHIFT: '2',
    EXCLUDED_DATES: '2030-03-10,2030-04-01..2030-04-07',
};

function tempDataDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-test-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return dir;
}

function writeAccount(dataDir, id, values = VALID) {
    const dir = path.join(dataDir, 'accounts', id);
    fs.mkdirSync(dir, {recursive: true});
    const body = '# Account config\n' + Object.entries(values).map(([k, v]) => `${k}='${v}'`).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'config.env'), body);
    return dir;
}

test('loads a valid Account config with its folder paths and portal URLs', t => {
    const dataDir = tempDataDir(t);
    const dir = writeAccount(dataDir, 'alex');
    const ref = config.findAccount(dataDir);
    assert.deepEqual(ref, {id: 'alex', dir});
    const account = config.loadAccount(ref);
    assert.equal(account.id, 'alex');
    assert.equal(account.EMAIL, VALID.EMAIL);
    assert.equal(account.PASSWORD, VALID.PASSWORD);
    assert.equal(account.NOTIFY_TG_CHAT_ID, '-100123');
    assert.deepEqual(account.legacyDateRules, {});
    assert.deepEqual(account.loginCred, {EMAIL: VALID.EMAIL, PASSWORD: VALID.PASSWORD});
    assert.equal(account.siteInfo.APPOINTMENTS_URL, 'https://ais.usvisa-info.com/en-ca/niv/schedule/51234567/appointment');
    assert.equal(account.siteInfo.AVAILABLE_TIMES_URL, account.siteInfo.APPOINTMENTS_URL + '/times/95.json');
    assert.deepEqual(account.paths, {
        dir,
        config: path.join(dir, 'config.env'),
        attemptLog: path.join(dir, 'attempt-log.jsonl'),
        datesCsv: path.join(dir, 'dates.csv'),
        traces: path.join(dir, 'traces'),
        screenshots: path.join(dir, 'screenshots'),
        paused: path.join(dir, 'paused'),
        dateRules: path.join(dir, 'date-rules.json'),
    });
});

test('loading does not touch process.env', t => {
    const dataDir = tempDataDir(t);
    writeAccount(dataDir, 'alex', {...VALID, EMAIL: 'only-in-file@example.com'});
    const before = process.env.EMAIL;
    config.loadAccount(config.findAccount(dataDir));
    assert.equal(process.env.EMAIL, before);
});

test('the old Date rule keys are not required, and when present they are passed on raw, never validated', t => {
    const dataDir = tempDataDir(t);
    writeAccount(dataDir, 'alex', {...VALID, ...LEGACY, NOTIFY_ON_DATE_BEFORE: 'soon'});
    const account = config.loadAccount(config.findAccount(dataDir));
    assert.deepEqual(account.legacyDateRules, {...LEGACY, NOTIFY_ON_DATE_BEFORE: 'soon'});
    assert.equal(account.excludedDates, undefined, 'the Date rules come from date-rules.json only');
    assert.equal(account.NOTIFY_ON_DATE_BEFORE, undefined);
    assert.deepEqual(config.ACCOUNT_KEYS.filter(key => config.LEGACY_KEYS.includes(key)), []);
});

test('a missing key is an error naming the Account and the key, with no env fallback', t => {
    const dataDir = tempDataDir(t);
    const {PASSWORD, FACILITY_ID, ...rest} = VALID;
    writeAccount(dataDir, 'alex', rest);
    const saved = process.env.PASSWORD;
    process.env.PASSWORD = 'from-env';
    t.after(() => { if (saved === undefined) delete process.env.PASSWORD; else process.env.PASSWORD = saved; });
    assert.throws(() => config.loadAccount(config.findAccount(dataDir)),
        err => err instanceof config.ConfigError && /Account alex/.test(err.message) &&
            /PASSWORD/.test(err.message) && /FACILITY_ID/.test(err.message));
});

test('malformed values are errors naming the Account', t => {
    const cases = {
        SCHEDULE_ID: 'abc',
        FACILITY_ID: '',
        COUNTRY_CODE: 'canada',
        EMAIL: '',
        NOTIFY_TG_CHAT_ID: '',
    };
    for (const [key, value] of Object.entries(cases)) {
        const dataDir = tempDataDir(t);
        writeAccount(dataDir, 'alex', {...VALID, [key]: value});
        assert.throws(() => config.loadAccount(config.findAccount(dataDir)),
            err => err instanceof config.ConfigError && /Account alex/.test(err.message) && err.message.includes(key),
            `${key}=${value} should be rejected`);
    }
});

test('an unknown key is an error, so typos do not silently do nothing', t => {
    const dataDir = tempDataDir(t);
    writeAccount(dataDir, 'alex', {...VALID, EXCLUDE_DATES: '2030-01-01'});
    assert.throws(() => config.loadAccount(config.findAccount(dataDir)), /Unknown key.*EXCLUDE_DATES/);
});

test('a missing config.env is an error naming the Account', t => {
    const dataDir = tempDataDir(t);
    fs.mkdirSync(path.join(dataDir, 'accounts', 'alex'), {recursive: true});
    assert.throws(() => config.loadAccount(config.findAccount(dataDir)), /Account alex.*config\.env/);
});

test('edits to config.env are seen on the next load', t => {
    const dataDir = tempDataDir(t);
    writeAccount(dataDir, 'alex');
    const ref = config.findAccount(dataDir);
    assert.equal(config.loadAccount(ref).FACILITY_ID, '95');
    writeAccount(dataDir, 'alex', {...VALID, FACILITY_ID: '94'});
    const reloaded = config.loadAccount(ref);
    assert.equal(reloaded.FACILITY_ID, '94');
    assert.match(reloaded.siteInfo.AVAILABLE_TIMES_URL, /\/times\/94\.json$/);
});

test('exactly one Account folder is required', t => {
    const dataDir = tempDataDir(t);
    assert.throws(() => config.findAccount(dataDir), err => err instanceof config.ConfigError && /No Account folder/.test(err.message));
    assert.throws(() => config.findAccount(dataDir, {EMAIL: 'x', PASSWORD: 'y'}), /move EMAIL, PASSWORD from \.env into it/,
        'the old .env layout gets a hint');
    fs.mkdirSync(path.join(dataDir, 'accounts'));
    fs.writeFileSync(path.join(dataDir, 'accounts', 'README.txt'), 'not a folder');
    fs.mkdirSync(path.join(dataDir, 'accounts', '.hidden'));
    assert.throws(() => config.findAccount(dataDir), /No Account folder/);
    writeAccount(dataDir, 'one');
    writeAccount(dataDir, 'two');
    assert.throws(() => config.findAccount(dataDir), err => /one, two/.test(err.message));
});

test('global settings: defaults, parsing and DATA_DIR', () => {
    const settings = config.loadSettings({});
    assert.equal(settings.DATA_DIR, path.resolve('./data'));
    assert.equal(settings.STATE_DIR, path.join(path.resolve('./data'), 'state'));
    assert.deepEqual(settings.OPERATING_HOURS, {start: 0, end: 24});
    assert.equal(settings.NEXT_SCHEDULE_POLL_MIN, 15);
    assert.equal(settings.IS_PROD, false);
    const custom = config.loadSettings({DATA_DIR: '/srv/visa', OPERATING_HOURS: '16-02', NEXT_SCHEDULE_POLL_MIN: '60', NODE_ENV: 'prod', NOTIFY_TG_TOKEN: 't'});
    assert.equal(custom.DATA_DIR, path.resolve('/srv/visa'));
    assert.deepEqual(custom.OPERATING_HOURS, {start: 16, end: 2});
    assert.equal(custom.NEXT_SCHEDULE_POLL_MIN, 60);
    assert.equal(custom.IS_PROD, true);
    assert.equal(custom.NOTIFY_TG_TOKEN, 't');
});

test('global settings: Account keys in the global env are ignored, not an error', () => {
    const settings = config.loadSettings({EMAIL: 'x', PASSWORD: 'machine-wide', FACILITY_ID: '95', NODE_ENV: 'prod'});
    assert.equal(settings.IS_PROD, true);
    for (const key of config.ACCOUNT_KEYS) assert.equal(Object.hasOwn(settings, key), false, key);
});

test('Account keys in process.env never reach the Account config', t => {
    const dataDir = tempDataDir(t);
    writeAccount(dataDir, 'alex');
    const saved = {};
    for (const key of config.ACCOUNT_KEYS) { saved[key] = process.env[key]; process.env[key] = 'from-env'; }
    t.after(() => {
        for (const key of config.ACCOUNT_KEYS) {
            if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
        }
    });
    config.loadSettings();
    const account = config.loadAccount(config.findAccount(dataDir));
    for (const key of config.ACCOUNT_KEYS) assert.notEqual(account[key], 'from-env', key);
    assert.equal(account.PASSWORD, VALID.PASSWORD);
});

test('global settings: invalid values are rejected', () => {
    assert.throws(() => config.loadSettings({OPERATING_HOURS: '9-5pm'}), /OPERATING_HOURS/);
    assert.throws(() => config.loadSettings({NEXT_SCHEDULE_POLL_MIN: 'soon'}), /NEXT_SCHEDULE_POLL_MIN/);
});

test('configHash covers only EMAIL, PASSWORD, COUNTRY_CODE and SCHEDULE_ID (the Login stop ends when they change)', t => {
    const dataDir = tempDataDir(t);
    writeAccount(dataDir, 'alex', {...VALID, ...LEGACY});
    const ref = config.findAccount(dataDir);
    const first = config.loadAccount(ref).configHash;
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.equal(config.loadAccount(ref).configHash, first, 'the same contents give the same hash');
    // Other keys, the old Date rule lines and comments do not end a Login stop.
    writeAccount(dataDir, 'alex', {...VALID, FACILITY_ID: '94', NOTIFY_TG_CHAT_ID: '-1', EXCLUDED_DATES: '2030-05-05'});
    assert.equal(config.loadAccount(ref).configHash, first);
    for (const key of config.LOGIN_KEYS) {
        writeAccount(dataDir, 'alex', {...VALID, [key]: key === 'COUNTRY_CODE' ? 'en-gb' : key === 'SCHEDULE_ID' ? '1' : 'changed'});
        assert.notEqual(config.loadAccount(ref).configHash, first, key);
    }
});

test('global settings: Telegram commands are on unless TELEGRAM_COMMANDS=off', () => {
    assert.equal(config.loadSettings({}).TELEGRAM_COMMANDS, true);
    assert.equal(config.loadSettings({TELEGRAM_COMMANDS: 'on'}).TELEGRAM_COMMANDS, true);
    assert.equal(config.loadSettings({TELEGRAM_COMMANDS: ' OFF '}).TELEGRAM_COMMANDS, false);
    assert.throws(() => config.loadSettings({TELEGRAM_COMMANDS: 'maybe'}), /TELEGRAM_COMMANDS must be on or off/);
});
