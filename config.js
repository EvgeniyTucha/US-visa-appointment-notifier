// Configuration: global settings from the env, and the Account config from
// <DATA_DIR>/accounts/<account-id>/config.env (docs/adr/0003).
//
//   const settings = loadSettings();            // global env, validated
//   const ref = findAccount(settings.DATA_DIR); // {id, dir}: the only Account folder
//   const account = loadAccount(ref);           // re-read at the start of every Check
//
// Every function throws ConfigError with a message fit to show the human.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const {parseOperatingHours} = require('./time');

class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
    }
}

// Keys that belong in config.env and nowhere else. The Date rules live in
// date-rules.json (docs/adr/0005); their old keys here are ignored with a warning.
const ACCOUNT_KEYS = ['EMAIL', 'PASSWORD', 'COUNTRY_CODE', 'SCHEDULE_ID', 'FACILITY_ID', 'NOTIFY_TG_CHAT_ID'];
const LEGACY_KEYS = ['EXCLUDED_DATES', 'NOTIFY_ON_DATE_BEFORE', 'EARLIEST_DATE_SHIFT'];
// The keys whose change ends a Login stop.
const LOGIN_KEYS = ['EMAIL', 'PASSWORD', 'COUNTRY_CODE', 'SCHEDULE_ID'];

function number(env, key, fallback) {
    if (env[key] === undefined || env[key] === '') return fallback;
    const value = Number(env[key]);
    if (!Number.isFinite(value) || value <= 0) throw new ConfigError(`${key} must be a positive number, got "${env[key]}"`);
    return value;
}

// Telegram commands are on unless TELEGRAM_COMMANDS=off.
function telegramCommands(value) {
    const text = String(value === undefined ? '' : value).trim().toLowerCase();
    if (text === '' || text === 'on') return true;
    if (text === 'off') return false;
    throw new ConfigError(`TELEGRAM_COMMANDS must be on or off, got "${value}"`);
}

function dataPaths(dataDir) {
    return {dataDir, accounts: path.join(dataDir, 'accounts'), state: path.join(dataDir, 'state')};
}

// Settings shared by all Accounts. RESERVE and RESCHEDULE_COOLDOWN_HOURS stay raw
// strings: reschedule-cap.js parses and validates them. Account keys in the env
// are ignored, never read: generic names like PASSWORD can be unrelated machine-wide variables.
function loadSettings(env = process.env) {
    let operatingHours;
    try {
        operatingHours = parseOperatingHours(env.OPERATING_HOURS || '00-24');
    } catch (err) {
        throw new ConfigError(err.message);
    }
    const dataDir = path.resolve(env.DATA_DIR || './data');
    return {
        IS_PROD: env.NODE_ENV === 'prod',
        DATA_DIR: dataDir,
        STATE_DIR: dataPaths(dataDir).state,
        OPERATING_HOURS: operatingHours,
        NEXT_SCHEDULE_POLL_MIN: number(env, 'NEXT_SCHEDULE_POLL_MIN', 15),
        TRACE_KEEP: number(env, 'TRACE_KEEP', 200),
        TELEGRAM_COMMANDS: telegramCommands(env.TELEGRAM_COMMANDS),
        NOTIFY_TG_TOKEN: env.NOTIFY_TG_TOKEN,
        RESERVE: env.RESERVE,
        RESCHEDULE_COOLDOWN_HOURS: env.RESCHEDULE_COOLDOWN_HOURS,
    };
}

// The only Account folder in <dataDir>/accounts. Hidden entries and files are ignored.
// With none, and Account keys still in the env (the old .env layout), the error says how to move them.
function findAccount(dataDir, env = {}) {
    const accountsDir = dataPaths(dataDir).accounts;
    let ids = [];
    try {
        ids = fs.readdirSync(accountsDir, {withFileTypes: true})
            .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
            .map(entry => entry.name)
            .sort();
    } catch (err) {
        if (err.code !== 'ENOENT') throw new ConfigError(`Cannot read ${accountsDir}: ${err.message}`);
    }
    if (ids.length === 0) {
        const inEnv = ACCOUNT_KEYS.filter(key => env[key] !== undefined);
        throw new ConfigError(`No Account folder in ${accountsDir}. Create ${path.join(accountsDir, '<account-id>', 'config.env')}` +
            (inEnv.length ? ` and move ${inEnv.join(', ')} from .env into it` : '') +
            ' (see accounts/example/config.env.example).');
    }
    if (ids.length > 1) {
        throw new ConfigError(`Only one Account is supported, but ${accountsDir} has several folders: ${ids.join(', ')}.`);
    }
    return {id: ids[0], dir: path.join(accountsDir, ids[0])};
}

// Where one Account's files live (docs/adr/0003).
function accountPaths(dir) {
    return {
        dir,
        config: path.join(dir, 'config.env'),
        attemptLog: path.join(dir, 'attempt-log.jsonl'),
        datesCsv: path.join(dir, 'dates.csv'),
        traces: path.join(dir, 'traces'),
        screenshots: path.join(dir, 'screenshots'),
        paused: path.join(dir, 'paused'),
        dateRules: path.join(dir, 'date-rules.json'),
    };
}

function siteInfoFor(countryCode, scheduleId, facilityId) {
    return {
        COUNTRY_CODE: countryCode,
        SCHEDULE_ID: scheduleId,
        FACILITY_ID: facilityId,
        get APPOINTMENTS_URL() {
            return `https://ais.usvisa-info.com/${this.COUNTRY_CODE}/niv/schedule/${this.SCHEDULE_ID}/appointment`;
        },
        get APPOINTMENTS_JSON_URL() {
            return this.APPOINTMENTS_URL + `/days/${this.FACILITY_ID}.json?appointments%5Bexpedite%5D=false`;
        },
        get AVAILABLE_TIMES_URL() {
            return this.APPOINTMENTS_URL + `/times/${this.FACILITY_ID}.json`;
        },
        get LOGIN_URL() {
            return `https://ais.usvisa-info.com/${this.COUNTRY_CODE}/niv/users/sign_in`;
        },
        get BASE_DATA_URL() {
            return `https://ais.usvisa-info.com/${this.COUNTRY_CODE}/niv`;
        },
    };
}

const VALIDATORS = {
    EMAIL: v => v !== '' || 'must not be empty',
    PASSWORD: v => v !== '' || 'must not be empty',
    COUNTRY_CODE: v => /^[a-z]{2}-[a-z]{2}$/i.test(v) || 'must look like en-ca',
    SCHEDULE_ID: v => /^\d+$/.test(v) || 'must be a number',
    FACILITY_ID: v => /^\d+$/.test(v) || 'must be a number',
    NOTIFY_TG_CHAT_ID: v => v !== '' || 'must not be empty',
};

// Reads and validates config.env. Never reads or writes process.env.
// legacyDateRules holds the raw values of any old Date rule keys still in the
// file: copied once into date-rules.json (docs/adr/0005), otherwise ignored.
function loadAccount({id, dir}) {
    const paths = accountPaths(dir);
    const fail = message => new ConfigError(`Account ${id}: ${message}`);
    let values;
    try {
        values = dotenv.parse(fs.readFileSync(paths.config));
    } catch (err) {
        throw fail(`cannot read ${paths.config}: ${err.message}`);
    }
    const unknown = Object.keys(values).filter(key => !ACCOUNT_KEYS.includes(key) && !LEGACY_KEYS.includes(key));
    if (unknown.length) throw fail(`Unknown key(s) in config.env: ${unknown.join(', ')}`);
    const missing = ACCOUNT_KEYS.filter(key => values[key] === undefined);
    if (missing.length) throw fail(`missing key(s) in config.env: ${missing.join(', ')}`);
    for (const key of ACCOUNT_KEYS) {
        const verdict = VALIDATORS[key](values[key].trim());
        if (verdict !== true) throw fail(`${key} ${verdict}, got "${key === 'PASSWORD' ? '***' : values[key]}"`);
    }
    const v = key => values[key].trim();
    const legacyDateRules = {};
    for (const key of LEGACY_KEYS) if (values[key] !== undefined) legacyDateRules[key] = values[key];
    const loginValues = LOGIN_KEYS.map(key => (key === 'PASSWORD' ? values[key] : v(key)));
    return {
        id,
        paths,
        // Identifies the login keys only: a Login stop ends when they change.
        configHash: crypto.createHash('sha256').update(JSON.stringify(loginValues)).digest('hex').slice(0, 16),
        EMAIL: v('EMAIL'),
        PASSWORD: values.PASSWORD,
        COUNTRY_CODE: v('COUNTRY_CODE'),
        SCHEDULE_ID: v('SCHEDULE_ID'),
        FACILITY_ID: v('FACILITY_ID'),
        NOTIFY_TG_CHAT_ID: v('NOTIFY_TG_CHAT_ID'),
        loginCred: {EMAIL: v('EMAIL'), PASSWORD: values.PASSWORD},
        siteInfo: siteInfoFor(v('COUNTRY_CODE'), v('SCHEDULE_ID'), v('FACILITY_ID')),
        legacyDateRules,
    };
}

module.exports = {
    ConfigError,
    ACCOUNT_KEYS,
    LEGACY_KEYS,
    LOGIN_KEYS,
    loadSettings,
    dataPaths,
    findAccount,
    accountPaths,
    loadAccount,
};
