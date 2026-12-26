const puppeteer = require('puppeteer-extra');
const {parseISO, format, subDays} = require('date-fns')
require('dotenv').config();
const dateFormat = 'yyyy-MM-dd';
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const {delay, logStep, debug} = require('./utils');
const {configureNotifier, sendTelegramNotification, sendTelegramMessage, createUpdatesClient, sendTelegramScreenshot, sendTelegramScreenshotSecure} = require('./notifier');
const {isWithinOperatingHours, lastWindow, parseBookedDate} = require('./time');
const attemptState = require('./attempt-state');
const rescheduleCap = require('./reschedule-cap');
const config = require('./config');
const dataFolder = require('./data-folder');
const failures = require('./failures');
const stats = require('./stats');
const limitCapture = require('./limit-capture');
const {createTrace, noopTrace} = require('./trace');
const {heartbeatFile, createHeartbeat} = require('./heartbeat');
const {selectCandidateDate, describeSelection, describeSkipped} = require('./date-selection');
const dateRulesFile = require('./date-rules');
const pauseState = require('./pause');
const commands = require('./commands');
const {createPoller} = require('./telegram-poller');

// Set by start(): global settings, and the Account whose config.env is re-read every check.
let settings;
let accountRef;
let account;
// The Account's Date rules (date-rules.json, docs/adr/0005), re-read every check with config.env.
let dateRules = dateRulesFile.defaultRules();
let siteInfo;
let loginCred;
let reserve;
let cooldownHours;
// The config error last alerted about, so an invalid config.env alerts once, not every check.
let configErrorAlerted = null;

function applyAccount(next) {
    account = next;
    siteInfo = next.siteInfo;
    loginCred = next.loginCred;
    configureNotifier({chatId: next.NOTIFY_TG_CHAT_ID, screenshotsDir: next.paths.screenshots});
}

// Startup: any ConfigError here stops the bot (docs/adr/0003).
async function start({env = global.process.env, appDir = __dirname} = {}) {
    settings = config.loadSettings(env);
    configureNotifier({token: settings.NOTIFY_TG_TOKEN});
    // Refuse to start with a Reserve below 1: the bot must never spend the last reschedule.
    reserve = rescheduleCap.parseReserve(settings.RESERVE);
    cooldownHours = rescheduleCap.parseCooldownHours(settings.RESCHEDULE_COOLDOWN_HOURS);
    accountRef = config.findAccount(settings.DATA_DIR, env);
    applyAccount(config.loadAccount(accountRef));
    fs.mkdirSync(settings.STATE_DIR, {recursive: true});
    for (const warning of dataFolder.permissionWarnings([settings.DATA_DIR, account.paths.config])) logStep(`Warning: ${warning}`);
    const moved = dataFolder.describeMigration(dataFolder.migrateLegacyState({appDir, paths: account.paths}), account.id);
    if (moved) {
        logStep(moved);
        await sendTelegramNotification(moved);
    }
    await migrateDateRules();
    logStep(`Account ${account.id} loaded from ${account.paths.config}`);
    return {settings, account};
}

function isoDay(date) {
    return format(date, dateFormat);
}

// "config.env still has EXCLUDED_DATES: ignored …", or null when the old lines are gone.
function legacyDateRulesWarning(target = account) {
    const keys = Object.keys(target.legacyDateRules || {});
    if (!keys.length) return null;
    return `config.env still has ${keys.join(', ')}: ignored, the Date rules are in date-rules.json ` +
        '(see /rules). Delete these lines from config.env.';
}

// Upgrade (docs/adr/0005): with no date-rules.json, copy the old config.env
// values into it once, with one message. Old lines left after that only warn.
async function migrateDateRules(now = new Date()) {
    const file = account.paths.dateRules;
    let exists;
    try {
        exists = dateRulesFile.readDateRules(file).exists;
    } catch (err) {
        // An invalid file is reported at every check (fail closed), never overwritten.
        exists = true;
    }
    const legacyKeys = Object.keys(account.legacyDateRules || {});
    if (!exists && legacyKeys.length) {
        let rules;
        try {
            rules = dateRulesFile.rulesFromLegacy(account.legacyDateRules, isoDay(now));
        } catch (err) {
            throw new config.ConfigError(`Account ${account.id}: cannot copy the Date rules from config.env into date-rules.json: ${err.message}`);
        }
        rules = {...rules, updatedAt: now.toISOString(), updatedBy: 'config.env'};
        dateRulesFile.writeDateRules(file, rules);
        const msg = `Account ${account.id}: the Date rules (${legacyKeys.join(', ')}) were copied from config.env into ` +
            `date-rules.json. Change them from Telegram from now on (/rules, /exclude, /include, /before, /mindays) ` +
            `or by editing the file. The lines in config.env are now ignored and can be deleted.\n\n${dateRulesFile.describeRules(rules)}`;
        logStep(msg.replace(/\n+/g, ' | '));
        await sendTelegramNotification(msg);
    }
    const warning = legacyDateRulesWarning();
    if (warning) logStep(`Warning: Account ${account.id}: ${warning}`);
}

// Re-reads config.env and date-rules.json at the start of a check. An invalid
// file skips the Check; one alert per distinct error, with the last valid chat.
async function reloadAccount() {
    let msg = null;
    let key = null;
    try {
        applyAccount(config.loadAccount(accountRef));
    } catch (err) {
        key = err.message;
        msg = `${err.message}. Skipping checks until config.env is fixed.`;
    }
    if (!msg) {
        try {
            dateRules = dateRulesFile.readDateRules(account.paths.dateRules).rules;
        } catch (err) {
            if (!(err instanceof dateRulesFile.DateRulesError)) throw err;
            key = `Account ${account.id}: ${err.message}`;
            msg = `${key}. Skipping checks until date-rules.json is fixed, or deleted to use the default Date rules. ` +
                'Date rule commands are refused meanwhile.';
        }
    }
    if (!msg) {
        if (configErrorAlerted) logStep(`Account ${account.id}: config.env and date-rules.json are valid again`);
        configErrorAlerted = null;
        return true;
    }
    logStep(msg);
    if (configErrorAlerted !== key) {
        configErrorAlerted = key;
        await sendTelegramNotification(msg);
    }
    return false;
}


const loginAndFetchActiveBookingDate = async (page) => {
    logStep('logging in');

    await page.goto(siteInfo.LOGIN_URL);

    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36');

    const form = await page.$("form#sign_in_form");
    if (!form) {
        throw new ApplicationError("Login form not found on the page");
    }

    const email = await form.$('input[name="user[email]"]');
    const password = await form.$('input[name="user[password]"]');
    const privacyTerms = await form.$('input[name="policy_confirmed"]');
    const signInButton = await form.$('input[name="commit"]');

    if (!email || !password || !privacyTerms || !signInButton) {
        throw new ApplicationError("One or more form fields not found");
    }

    await email.type(loginCred.EMAIL);
    await password.type(loginCred.PASSWORD);
    await privacyTerms.click();
    await signInButton.click();

    await page.waitForNavigation();
    // The portal answers a rejected sign-in with the sign-in form again.
    if (await page.$("form#sign_in_form")) {
        const reason = await page.evaluate(() => {
            const flash = document.querySelector('#flash_messages, .flash-messages, .alert, .error');
            return flash ? flash.innerText.trim() : '';
        });
        throw new ApplicationError(`Sign-in rejected${reason ? `: ${reason}` : ''}`, 'login');
    }
    const countryCode = siteInfo.COUNTRY_CODE;
    const scheduleId = siteInfo.SCHEDULE_ID;
    const bodyText = await page.evaluate((countryCode, scheduleId) => {
        const appointmentElements = document.querySelectorAll('.consular-appt'); // Select all elements with class "consular-appt"

        for (const element of appointmentElements) {
            const linkElement = element.querySelector(`a[href*="/${countryCode}/niv/schedule/${scheduleId}"]`);
            if (linkElement) {
                // Match the date within the current `.consular-appt` element
                const dateText = element.innerText.match(/\d{1,2} \w+, \d{4}, \d{2}:\d{2}/);
                return dateText ? dateText[0].trim() : null; // Return the date if found
            }
        }
        return null;
    }, countryCode, scheduleId);
    const parsedDate = parseBookedDate(bodyText);
    if (!parsedDate) {
        throw new ApplicationError("No date found in the body text");
    }
    logStep(`Parsed booked date: ${format(parsedDate, dateFormat)} from profile`);
    return parsedDate;
}

// The comparison threshold: booked date minus 2 days.
function comparisonThreshold(bookedDate) {
    const newDate = subDays(bookedDate, 2);
    logStep(`Booked date -2 days to compare: ${format(newDate, dateFormat)}`);
    return newDate;
}

const getMainPageDetails = async (page) => {
    logStep('checking main page details for current booking date');
    await page.setExtraHTTPHeaders({
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest'
    });

    await page.goto(siteInfo.BASE_DATA_URL);

    const bodyText = await page.evaluate(() => {
        const element = document.querySelector('.consular-appt');
        return element ? element.innerText : '';
    });

    const match = bodyText.match(/(\d{1,2} \w+, \d{4}, \d{2}:\d{2})/);
    const parsedDate = match && parseBookedDate(match[1]);
    if (!parsedDate) {
        throw new ApplicationError('No booked date found on the account page');
    }
    logStep(`Parsed booked date: ${format(parsedDate, dateFormat)} from profile`);

    return parsedDate;
}

async function postRequestForReschedule(page, action, formData) {
    return page.evaluate(async (action, formData) => {
        const body = new FormData();
        for (const key in formData) body.append(key, formData[key]);
        // Plain object: a fetch Response does not survive page.evaluate.
        const response = await fetch(action, {method: 'POST', body});
        return {status: response.status, ok: response.ok, redirected: response.redirected, url: response.url};
    }, action, formData);
}

function portalHost() {
    try { return new URL(siteInfo.LOGIN_URL).hostname; } catch (e) { return null; }
}

// The portal puts a "Scheduling Limit Warning" page in front of the reschedule
// form; its Continue button is a GET with confirmed_limit_message=1.
const CONFIRMED_APPOINTMENTS_URL = () => `${siteInfo.APPOINTMENTS_URL}?confirmed_limit_message=1&commit=Continue`;

// Opens /appointment, which shows the Scheduling Limit Warning with the portal's
// remaining-count. Reading it spends nothing. remaining is null when the warning
// or its count is missing (the cap policy then fails closed).
async function readLimitWarning(page, trace, label = 'appointment') {
    // Drop the JSON/XHR headers left by the date lookups: these are HTML pages.
    await page.setExtraHTTPHeaders({});
    await page.goto(siteInfo.APPOINTMENTS_URL);
    await trace.snapshot(page, label);
    const form = await page.$('form#appointment-form');
    if (form) {
        logStep('Scheduling Limit Warning not shown, remaining attempts unknown');
        trace.event('limit-warning', {remaining: null, shown: false});
        return {form, remaining: null};
    }
    const remaining = await page.evaluate(() => {
        const match = document.body.innerText.match(/You have (\d+) remaining attempt/);
        return match ? Number(match[1]) : null;
    });
    logStep(`Scheduling Limit Warning shown, remaining attempts: ${remaining}`);
    trace.event('limit-warning', {remaining});
    return {form: null, remaining};
}

async function openRescheduleForm(page, trace) {
    let {form, remaining} = await readLimitWarning(page, trace);
    if (!form) {
        await page.goto(CONFIRMED_APPOINTMENTS_URL());
        await trace.snapshot(page, 'appointment_confirmed');
        form = await page.$('form#appointment-form');
    }
    if (!form) throw new ApplicationError('Reschedule form not found after the Scheduling Limit Warning');
    return {form, remaining};
}

// guard.expectedRemaining: the count this check's cap decision was based on; the
// POST is only sent if the portal still shows exactly that. guard.onPosted runs
// right before the POST, so a later failure is recorded as unconfirmed.
async function reschedule(page, earliestDateAvailable, appointment_time, facility_id, onConfirmed = () => {}, guard = {}, trace = noopTrace) {
    const now = new Date();
    const formattedNowDate = format(now, dateFormat);
    const dateAsStr = format(earliestDateAvailable, dateFormat);
    logStep(`Starting Reschedule for the (${dateAsStr} ${appointment_time})`);
    trace.event('reschedule-start', {date: dateAsStr, time: appointment_time});
    try {
        const {form, remaining} = await openRescheduleForm(page, trace);
        if (guard.expectedRemaining !== undefined && remaining !== guard.expectedRemaining) {
            throw new ApplicationError(`Remaining attempts changed from ${guard.expectedRemaining} to ${remaining} before the reschedule; not submitting`, 'unexpected');
        }
        const read = name => form.$eval(`input[name="${name}"]`, el => el.value);
        const action = await form.evaluate(el => el.action);

        const formData = {
            "authenticity_token": await read('authenticity_token'),
            "confirmed_limit_message": await read('confirmed_limit_message'),
            "use_consulate_appointment_capacity": await read('use_consulate_appointment_capacity'),
            "appointments[consulate_appointment][facility_id]": facility_id,
            "appointments[consulate_appointment][date]": dateAsStr,
            "appointments[consulate_appointment][time]": appointment_time,
            "commit": "Reschedule",
        };
        trace.event('reschedule-post', {
            action,
            confirmed_limit_message: formData.confirmed_limit_message,
            use_consulate_appointment_capacity: formData.use_consulate_appointment_capacity,
            date: dateAsStr,
            time: appointment_time,
        });

        if (guard.onPosted) guard.onPosted();
        const response = await postRequestForReschedule(page, action, formData);
        trace.event('reschedule-response', response || {});

        const bookedDate = await getMainPageDetails(page);
        const bookedDateStr = format(bookedDate, dateFormat)
        logStep(`Booked date: ${bookedDateStr} vs earliest date: ${dateAsStr}`)
        trace.event('reschedule-verify', {bookedDate: bookedDateStr, requestedDate: dateAsStr});
        if (bookedDateStr === dateAsStr) {
            onConfirmed(bookedDateStr);
            const msg = `Rescheduled Successfully! ${dateAsStr} ${appointment_time}`;
            await sendTelegramNotification(msg);
            await sendTelegramScreenshotSecure(page, `reschedule_successful_${formattedNowDate}`);
        } else {
            const msg = `Reschedule Failed. ${dateAsStr} ${appointment_time}. Status: ${response && response.status}`;
            await sendTelegramNotification(msg);
            await sendTelegramScreenshotSecure(page, `reschedule_failed_${formattedNowDate}`);
            logStep(`Response for reschedule failed ${JSON.stringify(response)}`)
            throw new ApplicationError('Reschedule was not confirmed', 'unexpected');
        }
    } catch (error) {
        console.error('Error during reschedule:', error);
        await sendTelegramNotification(`Huston we have a problem during ALT rescheduling: ${error}`);
        await sendTelegramScreenshot(page, `error_alt_reschedule_on_date_${formattedNowDate}`);
        // Already alerted: the check's failure handling must not alert again.
        if (error && typeof error === 'object') error.alerted = true;
        throw error;
    }
}


const checkForSchedules = async (page) => {
    logStep('checking for schedules');
    await page.setExtraHTTPHeaders({
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest'
    });
    await page.goto(siteInfo.APPOINTMENTS_JSON_URL);

    const bodyText = await page.evaluate(() => {
        return document.querySelector('body').innerText
    });

    const parsedBody = safeJsonParse(bodyText);

    if (!Array.isArray(parsedBody)) {
        throw new ApplicationError("Failed to parse dates from response");
    }

    // ISO dates (YYYY-MM-DD), earliest first. The log line below reports the raw earliest.
    const dates = parsedBody.map(item => format(parseISO(item.date), dateFormat)).sort();
    const earliest = dates.length ? parseISO(dates[0]) : undefined;
    logStep(`earliest available date found: ${earliest}`);
    return dates;
}

const checkForAvailableTimes = async (page, earliestDateStr) => {
    logStep(`checking for available times on the ${earliestDateStr}`);

    await page.setExtraHTTPHeaders({
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest'
    });

    const url = getAvailableTimesUrl(earliestDateStr);
    await page.goto(url);

    const bodyText = await page.evaluate(() => {
        return document.querySelector('body').innerText
    });

    const parsedBody = safeJsonParse(bodyText);
    const availableTimes = parsedBody.available_times;
    if (!Array.isArray(availableTimes) || availableTimes.length === 0 || availableTimes[0] == null) {
        logStep(`NO available times for the date : ${earliestDateStr} response : ${JSON.stringify(parsedBody)}`);
        return;
    }
    logStep(`available time for the date : ${earliestDateStr} is : ${availableTimes} :: response : ${JSON.stringify(parsedBody)}`);
    return availableTimes;
}

// One check. With dryRun it reports what it found and what the cap would allow,
// walks the reschedule path up to (not including) the POST, and changes nothing.
// Returns {status}, or {stop: true, reason} when checks must stop.
// Browsers still open, so a SIGTERM can close them before the process exits.
const openBrowsers = new Set();

// Puppeteer's own signal handlers are off: shutdown() below handles them.
const launchBrowser = async () => {
    const browser = await puppeteer.launch({
        headless: settings.IS_PROD,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
    });
    openBrowsers.add(browser);
    if (typeof browser.once === 'function') browser.once('disconnected', () => openBrowsers.delete(browser));
    return browser;
};

const process = async (dryRun = false) => {
    if (!await reloadAccount()) return {status: 'config-invalid'};
    const logOptions = {path: account.paths.attemptLog};
    const guard = attemptState.checkGuard(logOptions);
    if (guard.blocked) {
        logStep(`Attempt blocked: ${guard.reason}`);
        if (guard.reason === 'errors') return guard;
        // An unreadable log fails closed (docs/adr/0001): checks stop until a restart.
        const msg = failures.formatAlert({kind: 'unexpected',
            message: `the attempt log ${logOptions.path} is invalid. Checks stopped: fix or move the file, then restart the bot.`});
        logStep(msg);
        await sendTelegramNotification(msg);
        return {...guard, stop: true};
    }
    if (!await loginStopAllows(logOptions)) return {status: 'login-stop'};
    // Diagnostic trace (trace.js): saved only for errors, reschedules and dry runs.
    const trace = createTrace({dir: account.paths.traces, keep: settings.TRACE_KEEP});
    trace.event('check-start', {dryRun});

    let browser;
    let page;
    let status = dryRun ? 'dry-run' : 'no-slots';
    let recorded = false;
    let posted = false;
    const availability = {closestDate: null, closestTime: null};
    // Cap fields for this check's log entry (dry runs record none: they never count).
    const entry = {};
    // The log as it was before this check, for the Failure streak and the Login stop.
    let prior = [];
    const now = new Date();
    try {
        const StealthPlugin = require('puppeteer-extra-plugin-stealth');
        puppeteer.use(StealthPlugin());
        browser = await launchBrowser();
        for (let i = 0; i < 3; i++) {
            try {
                page = await browser.newPage();
                break;
            } catch (err) {
                console.error(`newPage() failed [attempt ${i + 1}]:`, err);
                await delay(0.5);
            }
        }
        if (!page) {
            throw new Error("Failed to open new page after 3 attempts");
        }
        trace.attachPage(page, portalHost());

        const bookedDate = await loginAndFetchActiveBookingDate(page);
        const bookedDateStr = format(bookedDate, dateFormat);
        const activeAppointmentDate = comparisonThreshold(bookedDate);
        trace.event('logged-in', {bookedDateMinus2Days: activeAppointmentDate});

        // Reschedule cap (docs/adr/0001): read the portal count every check.
        const {remaining} = await readLimitWarning(page, trace, 'limit-check');
        const cap = rescheduleCap.assess(attemptState.readRecords(logOptions),
            {remaining, bookedDate: bookedDateStr}, {now, reserve, cooldownHours});
        trace.event('cap', {remaining, effectiveRemaining: cap.effectiveRemaining, logSpent: cap.logSpent,
            canReschedule: cap.canReschedule, reason: cap.reason, reconcile: cap.reconcile});
        const capSummary = `Remaining attempts: ${remaining === null ? 'unknown' : remaining}` +
            (cap.effectiveRemaining !== null && cap.effectiveRemaining !== remaining ? ` (${cap.effectiveRemaining} by the log)` : '') +
            `, Reserve: ${reserve}`;
        const capDecision = cap.canReschedule ? 'would reschedule'
            : `would not reschedule (${rescheduleCap.describeReason(cap.reason)})`;
        logStep(`${capSummary}; ${capDecision}`);
        if (!dryRun) {
            entry.remaining = remaining;
            entry.bookedDate = bookedDateStr;
            for (const reconcileStatus of cap.reconcile) attemptState.appendAttempt(reconcileStatus, {...logOptions, now});
            for (const alert of cap.alerts) {
                logStep(alert);
                await sendTelegramNotification(alert);
            }
        }

        // Candidate date (docs/adr/0002): filter the whole list, then one times lookup at most.
        const dates = await checkForSchedules(page);
        const selection = selectCandidateDate(dates, {
            today: format(now, dateFormat),
            earliestDateShift: dateRules.earliestDateShift,
            bookedThreshold: format(activeAppointmentDate, dateFormat),
            notifyBefore: dateRules.notifyBefore,
            excludedDates: dateRules.excludedDates,
        });
        const candidate = selection.date;
        logStep(describeSelection(selection));
        trace.event('selection', {earliest: selection.earliest, candidate, skipped: selection.skipped});
        if (!dryRun) {
            entry.earliestDate = selection.earliest;
            entry.candidateDate = candidate;
        }
        let availableTimes;
        if (candidate) {
            availability.closestDate = candidate;
            availableTimes = await checkForAvailableTimes(page, candidate);
            if (availableTimes && availableTimes.length) {
                availability.closestTime = [...availableTimes].sort()[0];
            }
        }
        trace.event('availability', {...availability, times: availableTimes || []});
        if (dryRun) {
            trace.keep();
            // Walk the same path a real reschedule takes, up to (not including) the POST,
            // whether or not dates are available.
            await openRescheduleForm(page, trace);
            const capLine = `${capSummary}; the bot ${capDecision}.`;
            const skippedText = describeSkipped(selection.skipped);
            if (!selection.earliest) {
                const msg = `Dry run: no available appointment dates found. No appointment was changed. ${capLine}`;
                logStep(msg);
                await sendTelegramNotification(msg);
                return {status};
            }
            if (!candidate) {
                const msg = `Dry run: no Candidate date among ${selection.total} available date(s) (earliest ${selection.earliest}; ` +
                    `skipped ${skippedText}). No appointment was changed. ${capLine}`;
                logStep(msg);
                await sendTelegramNotification(msg);
                return {status};
            }
            const times = availableTimes && availableTimes.length ? availableTimes.join(', ') : 'none';
            const msg = `Dry run successful: Candidate date ${candidate}; available times: ${times}` +
                (skippedText ? ` (earliest available ${selection.earliest}; skipped ${skippedText})` : '') +
                `. No appointment was changed. ${capLine}`;
            logStep(msg);
            await sendTelegramNotification(msg);
            await sendTelegramScreenshot(page, `dry_run_${format(now, dateFormat)}`);
            return {status};
        }
        if (candidate && availableTimes && availableTimes.length) {
            logStep(`Candidate date is ${candidate}, available times are ${availableTimes}`);
            writeDateToFile(now, candidate, availableTimes).catch(console.error);

            if (cap.canReschedule) {
                trace.keep();
                await reschedule(page, parseISO(candidate), availableTimes[0], siteInfo.FACILITY_ID, newBookedDate => {
                    status = 'rescheduled';
                    attemptState.appendAttempt(status, {...logOptions, availability, ...entry, bookedDate: newBookedDate});
                    recorded = true;
                }, {expectedRemaining: remaining, onPosted: () => { posted = true; }}, trace);
            } else if (!cap.alertedDate || candidate < cap.alertedDate) {
                // Notify-only mode: tell the human, once per new earlier Candidate date.
                const msg = `Earlier date available: ${candidate} (times: ${availableTimes.join(', ')}). ` +
                    `The bot will not reschedule because ${rescheduleCap.describeReason(cap.reason)}. ${capSummary}. ` +
                    `Reschedule by hand if you want it.`;
                logStep(msg);
                await sendTelegramNotification(msg);
                entry.alertedDate = candidate;
            }
        }
    } catch (err) {
        // A POST that was sent but not confirmed counts as spent (unconfirmed) until the portal says otherwise.
        if (status !== 'rescheduled') status = posted ? 'unconfirmed' : 'error';
        console.error(err);
        trace.keep();
        trace.error(err);
        if (page) await trace.snapshot(page, 'on-error');
        if (status === 'error') {
            // Error kinds and live alerts: once per Failure streak.
            const failure = failures.classify(err);
            entry.kind = failure.kind;
            entry.message = failure.message;
            try { prior = attemptState.readRecords(logOptions); } catch (e) { prior = []; }
            if (err && err.alerted) {
                entry.alerted = true;
            } else if (failures.shouldAlert(prior, failure.kind)) {
                entry.alerted = true;
                await sendTelegramNotification(failures.formatAlert(failure));
            }
            logStep(`Check failed (${failure.kind}): ${failure.message}`);
        }
    } finally {
        try {
            if (!recorded) {
                attemptState.appendAttempt(status, {
                    ...logOptions,
                    ...(status === 'no-slots' || status === 'unconfirmed' ? {availability} : {}),
                    ...entry,
                });
            }
            if (status === 'error' && entry.kind === 'login' && failures.shouldStopLogin([...prior, {status, ...entry}])) {
                await startLoginStop(logOptions, entry.message);
            }
        } finally {
            if (trace.important) {
                const file = trace.save(status);
                if (file) logStep(`Trace saved to ${file}`);
            }
            if (page) await page.close().catch(console.error);
            if (browser) await browser.close().catch(console.error);
        }
    }
    return {status};
}

// Read-only: signs in and opens pages with GET only. Never submits a form,
// never notifies Telegram (screenshots there are not fully redacted).
const captureLimit = async () => {
    const capture = {capturedAt: new Date().toISOString(), navigations: [], steps: []};
    let browser;
    let page;
    try {
        const StealthPlugin = require('puppeteer-extra-plugin-stealth');
        puppeteer.use(StealthPlugin());
        browser = await launchBrowser();
        page = await browser.newPage();
        page.on('response', response => {
            const request = response.request();
            if (request.resourceType() !== 'document') return;
            const entry = {method: request.method(), status: response.status(), url: limitCapture.redactText(response.url())};
            const location = response.headers().location;
            if (location) entry.location = limitCapture.redactText(location);
            capture.navigations.push(entry);
        });
        const step = async label => {
            const raw = await page.evaluate(limitCapture.readPage);
            capture.steps.push(limitCapture.sanitizeStep(label, page.url(), raw));
        };

        await loginAndFetchActiveBookingDate(page);
        await step('account');
        await page.goto(`${siteInfo.BASE_DATA_URL}/schedule/${siteInfo.SCHEDULE_ID}/continue_actions`);
        await step('continue_actions');
        await page.goto(siteInfo.APPOINTMENTS_URL);
        await step('appointment');
        // Same GET the warning page's "Continue" button sends; it only opens the form.
        await page.goto(`${siteInfo.APPOINTMENTS_URL}?confirmed_limit_message=1&commit=Continue`);
        await step('appointment_confirmed');
    } catch (err) {
        capture.error = limitCapture.redactText(err && err.message);
        console.error(err);
    } finally {
        if (page) await page.close().catch(console.error);
        if (browser) await browser.close().catch(console.error);
    }
    const file = limitCapture.writeCapture(capture, path.join(account.paths.dir, 'captures'));
    logStep(`Limit capture written to ${file}. Review it before sharing.`);
    return {file, capture};
}

async function writeDateToFile(now, earliestDateStr, availableTimes) {
    const row = new Date(now.getTime() - (now.getTimezoneOffset() * 60000)).toISOString() + "," + earliestDateStr + "," + availableTimes + "\n"

    fs.appendFile(account.paths.datesCsv, row, err => {
        if (err) {
            console.error(err);
        }
    });
}

function getAvailableTimesUrl(availableDate) {
    return siteInfo.AVAILABLE_TIMES_URL + `?date=${availableDate}&appointments[expedite]=false`
}

const scheduledTasks = [];
const IS_CAPTURE_LIMIT = global.process.argv.includes('--capture-limit');
const IS_DRY_RUN = global.process.argv.includes('--dry-run');


// Login stop: after repeated login failures the bot stops logging in
// for the Account until the contents of config.env change.
async function loginStopAllows(logOptions) {
    const state = failures.loginStopState(attemptState.readRecords(logOptions), account.configHash);
    if (state.stopped) {
        logStep(`Login stop since ${state.since}: not logging in until the login in config.env changes`);
        return false;
    }
    if (state.clear) {
        attemptState.appendAttempt('login-cleared', {...logOptions, configHash: account.configHash});
        const msg = `Account ${account.id}: the login in config.env (EMAIL, PASSWORD, COUNTRY_CODE or SCHEDULE_ID) changed, so the Login stop is cleared. Logging in again.`;
        logStep(msg);
        await sendTelegramNotification(msg);
    }
    return true;
}

async function startLoginStop(logOptions, message) {
    attemptState.appendAttempt('login-stop', {...logOptions, configHash: account.configHash});
    const msg = `Login stop for Account ${account.id}: login failed ${failures.LOGIN_STOP_AFTER} times in a row (${message}). ` +
        `The bot will not log in again until the login in config.env (EMAIL, PASSWORD, COUNTRY_CODE or SCHEDULE_ID) changes, to keep the portal account from being locked.`;
    logStep(msg);
    await sendTelegramNotification(msg);
}

// Hourly stats and the nightly summary, built from the attempt log.
async function sendStats(build, window) {
    let records;
    try {
        records = attemptState.readRecords({path: account.paths.attemptLog});
    } catch (err) {
        logStep(`Stats not sent: cannot read the attempt log: ${err.message}`);
        return null;
    }
    const pause = await currentPause(window.now);
    const text = build(records, {...window, reserve, cooldownHours, configHash: account.configHash, pause});
    logStep(text.replace(/\n/g, ' | '));
    await sendTelegramNotification(text);
    return text;
}

// The hour that just ended, if it was inside Operating hours (sent even with 0 Checks).
async function sendHourlyStats(now = new Date()) {
    const to = new Date(now);
    to.setMinutes(0, 0, 0);
    const from = new Date(to);
    from.setHours(from.getHours() - 1);
    if (!isWithinOperatingHours(settings.OPERATING_HOURS, from)) return null;
    return sendStats(stats.hourlyStats, {from, to, now});
}

// The Operating-hours window that just ended.
async function sendNightlySummary(now = new Date()) {
    return sendStats(stats.nightlySummary, {...lastWindow(settings.OPERATING_HOURS, now), now});
}

function scheduleStats() {
    const run = (name, job) => () => job().catch(err => console.error(`${name} failed:`, err));
    scheduledTasks.push(cron.schedule('0 * * * *', run('Hourly stats', sendHourlyStats)));
    scheduledTasks.push(cron.schedule(`5 ${settings.OPERATING_HOURS.end % 24} * * *`, run('Nightly summary', sendNightlySummary)));
}

// Pause: the Account's `paused` file. A Pause whose end time has
// passed is removed here, once, with a message; null when not paused.
async function currentPause(now = new Date()) {
    const pause = pauseState.readPause(account.paths.paused, {log: logStep});
    if (!pauseState.isExpired(pause, now)) return pause;
    if (pauseState.clearPause(account.paths.paused)) {
        const msg = `Pause for Account ${account.id} ended at ${pauseState.formatTime(pause.until)}. Checks run again.`;
        logStep(msg);
        await sendTelegramNotification(msg);
    }
    return null;
}

// The Check in progress, scheduled or /check, so the two never overlap.
let running = null;

async function runCheck(dryRun = false) {
    while (running) await running.catch(() => {});
    const current = process(dryRun);
    running = current;
    try {
        return await current;
    } finally {
        if (running === current) running = null;
    }
}

// When the main loop will next try a Check (null while paused), for /status.
let nextCheckAt = null;
// Ends a paused sleep early, so /resume takes effect at once.
let wakePausedSleep = null;

async function sleepMinutes(minutes, {paused = false} = {}) {
    nextCheckAt = paused ? null : new Date(Date.now() + minutes * 60 * 1000);
    if (!paused) return delay(minutes);
    await new Promise(resolve => {
        wakePausedSleep = resolve;
        delay(minutes).then(resolve);
    });
    wakePausedSleep = null;
}

// One pass of the main loop: Pause, then Operating hours, then a Check and the sleep after it.
async function loopIteration() {
    if (heartbeat) heartbeat.beat();
    const pause = await currentPause();
    if (pause) {
        logStep(`Account ${account.id} is ${pauseState.describePause(pause)}: no Check`);
        // Wake up for the end of a timed Pause rather than one poll interval later.
        const untilEnd = pause.until ? Math.max(0, (pause.until.getTime() - Date.now()) / 60000) : Infinity;
        await sleepMinutes(Math.min(settings.NEXT_SCHEDULE_POLL_MIN, untilEnd), {paused: true});
        return {paused: true};
    }
    if (!isWithinOperatingHours(settings.OPERATING_HOURS)) {
        const hour = new Date().getHours();
        logStep(`Outside operating hours (current hour: ${hour}). Sleeping for 30 minutes.`);
        await sleepMinutes(30); // Sleep for 30 minutes and check again
        return {outside: true};
    }
    nextCheckAt = null;
    const result = await runCheck();
    if (result && result.stop) return result;
    logStep(`Sleeping for ${settings.NEXT_SCHEDULE_POLL_MIN} minutes`);
    await sleepMinutes(settings.NEXT_SCHEDULE_POLL_MIN);
    return result;
}

function describeNextCheck(pause) {
    if (pause) return 'Next Check: none while paused';
    if (running) return 'A Check is running now';
    if (!nextCheckAt) return 'Next Check: unknown';
    if (!isWithinOperatingHours(settings.OPERATING_HOURS, nextCheckAt)) {
        return `Next Check: when Operating hours start (${String(settings.OPERATING_HOURS.start).padStart(2, '0')}:00)`;
    }
    return `Next Check: about ${format(nextCheckAt, 'HH:mm')}`;
}

function readLog() {
    try {
        return attemptState.readRecords({path: account.paths.attemptLog});
    } catch (err) {
        logStep(`Cannot read the attempt log: ${err.message}`);
        return [];
    }
}

// Telegram commands (commands.js). `target.config` is the Account the
// command was routed to; with one Account it is always `account`.
const commandActions = {
    async pause(target, {args, by, now}) {
        const {until} = pauseState.parsePauseArg(args.join(' '), now);
        const pause = {since: now, until, by};
        pauseState.writePause(target.config.paths.paused, pause);
        logStep(`Account ${target.id} ${pauseState.describePause(pause)} by ${by || 'unknown'}`);
        return `Account ${target.id} ${pauseState.describePause(pause)}. No Checks run ` +
            (until ? 'until then; the Pause ends on its own.' : 'until /resume.') +
            (running ? ' The Check running now will finish first.' : '');
    },

    async resume(target) {
        if (!pauseState.clearPause(target.config.paths.paused)) return `Account ${target.id} is not paused.`;
        logStep(`Account ${target.id} resumed`);
        if (wakePausedSleep) wakePausedSleep();
        return `Account ${target.id} resumed. Checks run again${isWithinOperatingHours(settings.OPERATING_HOURS) ? ' from now' : ' when Operating hours start'}.`;
    },

    async status(target, {now}) {
        const pause = await currentPause(now);
        const records = readLog();
        const loginStop = failures.loginStopState(records, account.configHash);
        const from = new Date(now.getTime() - 60 * 60 * 1000);
        let rulesLine;
        try {
            rulesLine = dateRulesFile.summarizeRules(dateRulesFile.readDateRules(target.config.paths.dateRules).rules);
        } catch (err) {
            if (!(err instanceof dateRulesFile.DateRulesError)) throw err;
            rulesLine = `Date rules: invalid (${err.message}); Checks are skipped`;
        }
        const legacyWarning = legacyDateRulesWarning(target.config);
        return [
            `Account ${target.id}: ${pause ? pauseState.describePause(pause) : 'running'}`,
            describeNextCheck(pause),
            rulesLine,
            ...(legacyWarning ? [`Warning: ${legacyWarning}`] : []),
            ...(loginStop.stopped ? [`Login stop since ${loginStop.since}: not logging in until the login in config.env changes`] : []),
            '',
            stats.hourlyStats(records, {from, to: now, now, reserve, cooldownHours, configHash: account.configHash, pause}),
        ].join('\n');
    },

    // A Dry run now: allowed while paused and outside Operating hours, and it
    // does not move the next scheduled Check. Its report comes from process(true).
    async check(target, {now}) {
        await reloadAccount();
        const records = readLog();
        const refusal = commands.checkRefusal({
            running: Boolean(running),
            loginStop: failures.loginStopState(records, account.configHash),
            lastCheck: commands.lastCheckAt(records),
            now,
        });
        if (refusal) return `/check ${refusal}`;
        runCheck(true).then(result => {
            if (!result || !(result.blocked || result.status === 'config-invalid' || result.status === 'login-stop')) return;
            const why = result.reason === 'errors' ? 'the last 3 Checks failed within 30 min; try again later'
                : result.reason === 'invalid-log' ? 'the attempt log is invalid'
                : result.status === 'config-invalid' ? 'config.env or date-rules.json is invalid'
                : 'Login stop';
            return sendTelegramMessage(target.chatId, `Dry run not run: ${why}.`);
        }).catch(err => logStep(`Dry run from /check failed: ${err.message}`));
        return 'Dry run started. It never reschedules and does not count toward the Reschedule limit; the report follows.';
    },

    // Date rules (docs/adr/0005). Each change is written at once and applies from the next Check.
    async exclude(target, {args, by, now}) {
        const ranges = dateRuleArgs(args, '/exclude');
        return changeDateRules(target, {by, now, command: `/exclude ${args.join(' ')}`}, (rules, today) => {
            const {rules: next, past} = dateRulesFile.addExclusions(rules, ranges, today);
            const current = ranges.filter(range => range.to >= today);
            const warning = dateRulesFile.exclusionWarning(current, lastBookedDate());
            return {rules: next, write: current.length > 0, lines: [
                current.length ? `Excluded ${current.map(dateRulesFile.describeRange).join(', ')}. Applies from the next Check.`
                    : 'Nothing to exclude: these dates have passed.',
                ...(past.length && current.length ? [`Ignored (already passed): ${past.map(dateRulesFile.describeRange).join(', ')}.`] : []),
                ...(warning ? [warning] : []),
            ]};
        });
    },

    async include(target, {args, by, now}) {
        const ranges = dateRuleArgs(args, '/include');
        const list = ranges.map(dateRulesFile.describeRange).join(', ');
        return changeDateRules(target, {by, now, command: `/include ${args.join(' ')}`}, (rules, today) => {
            const {rules: next, removed} = dateRulesFile.removeExclusions(rules, ranges, today);
            if (!removed) return {rules, write: false, lines: [`Nothing to remove: ${list} is not in the Excluded dates.`]};
            return {rules: next, lines: [`Removed ${list} from the Excluded dates. Applies from the next Check.`]};
        });
    },

    async excluded(target) {
        const rules = readRulesForCommand(target);
        if (typeof rules === 'string') return rules;
        return `Excluded dates: ${dateRulesFile.describeExcluded(rules)}`;
    },

    async rules(target) {
        const rules = readRulesForCommand(target);
        if (typeof rules === 'string') return rules;
        return dateRulesFile.describeRules(rules);
    },

    async before(target, {args, by, now}) {
        if (args.length !== 1) throw new dateRulesFile.RuleArgError('Use /before YYYY-MM-DD (only dates before it), or /before none for no limit.');
        const notifyBefore = dateRulesFile.parseBefore(args[0], isoDay(now));
        return changeDateRules(target, {by, now, command: `/before ${args[0]}`}, rules => {
            const note = dateRulesFile.beforeNote(notifyBefore, lastBookedDate());
            return {rules: {...rules, notifyBefore}, lines: [
                notifyBefore ? `Only dates before ${notifyBefore} now qualify. Applies from the next Check.`
                    : 'No latest date now: only the Booked appointment limits. Applies from the next Check.',
                ...(note ? [note] : []),
            ]};
        });
    },

    async mindays(target, {args, by, now}) {
        if (args.length !== 1) throw new dateRulesFile.RuleArgError(`Use /mindays N, a whole number of days from 0 to ${dateRulesFile.MAX_MINDAYS}.`);
        const earliestDateShift = dateRulesFile.parseMinDays(args[0]);
        return changeDateRules(target, {by, now, command: `/mindays ${args[0]}`}, rules => ({
            rules: {...rules, earliestDateShift},
            lines: [`Dates must now be at least ${earliestDateShift} day${earliestDateShift === 1 ? '' : 's'} from today. Applies from the next Check.`],
        }));
    },
};

// The Booked appointment as last recorded in the attempt log (ISO date), or null.
function lastBookedDate() {
    const records = readLog();
    for (let i = records.length - 1; i >= 0; i--) {
        if (records[i].bookedDate) return records[i].bookedDate;
    }
    return null;
}

// "/exclude 2027-01-10, 2027-01-12..2027-01-14" (commas and/or spaces) -> [{from, to}].
function dateRuleArgs(args, command) {
    const text = args.join(',').split(',').map(item => item.trim()).filter(Boolean).join(',');
    if (!text) throw new dateRulesFile.RuleArgError(`Use ${command} YYYY-MM-DD or ${command} YYYY-MM-DD..YYYY-MM-DD; several may be comma-separated.`);
    return dateRulesFile.parseDateList(text);
}

// The current rules, or the reply text when date-rules.json is invalid.
function readRulesForCommand(target) {
    try {
        return dateRulesFile.readDateRules(target.config.paths.dateRules).rules;
    } catch (err) {
        if (!(err instanceof dateRulesFile.DateRulesError)) throw err;
        return `The Date rules cannot be read: ${err.message}. Checks are skipped until the file is fixed or deleted.`;
    }
}

// Reads the file, applies change(rules, today) -> {rules, lines, write}, writes
// it (pruning ended ranges) unless write is false, and replies with the rules.
// An invalid file is never overwritten (fail closed, docs/adr/0005).
function changeDateRules(target, {by, now, command}, change) {
    const file = target.config.paths.dateRules;
    let current;
    try {
        current = dateRulesFile.readDateRules(file).rules;
    } catch (err) {
        if (!(err instanceof dateRulesFile.DateRulesError)) throw err;
        return `Not changed: ${err.message}. Fix date-rules.json or delete it (the defaults then apply), then try again.`;
    }
    const today = isoDay(now);
    const result = change(current, today);
    let rules = current;
    if (result.write !== false) {
        rules = {...result.rules, excludedDates: dateRulesFile.normalizeRanges(result.rules.excludedDates, today),
            updatedAt: now.toISOString(), updatedBy: by || null};
        dateRulesFile.writeDateRules(file, rules);
        logStep(`Account ${target.id}: Date rules changed by ${by || 'unknown'} (${command.trim()}): ${dateRulesFile.summarizeRules(rules)}`);
    }
    return [...result.lines, '', dateRulesFile.describeRules(rules)].join('\n');
}

let poller = null;

// Long polling for commands, main loop only (never --dry-run or --capture-limit).
function startCommands() {
    if (!settings.TELEGRAM_COMMANDS) {
        logStep('Telegram commands are off (TELEGRAM_COMMANDS=off)');
        return null;
    }
    const getUpdates = createUpdatesClient();
    if (!getUpdates) {
        logStep('Telegram commands are off: NOTIFY_TG_TOKEN is not set');
        return null;
    }
    const handle = commands.createCommandHandler({
        accounts: () => [{id: account.id, chatId: account.NOTIFY_TG_CHAT_ID, config: account}],
        actions: commandActions,
        reply: sendTelegramMessage,
        log: logStep,
    });
    poller = createPoller({
        getUpdates,
        onMessage: handle,
        log: logStep,
        onConflict: () => sendTelegramNotification('Telegram commands stopped: another instance is polling this bot token ' +
            '(409 Conflict). Checks continue here. Stop the other instance, then restart this bot to get commands back.'),
    });
    poller.start();
    logStep('Telegram commands on: polling for /pause, /resume, /status, /check and the Date rule commands');
    return poller;
}

// After a restart the bot stays paused; the startup message says so.
async function announcePause() {
    const pause = await currentPause();
    if (!pause) return null;
    const msg = `Bot started. Account ${account.id} is ${pauseState.describePause(pause)}: no Checks until ` +
        `${pause.until ? 'then' : '/resume'}. /check still runs a Dry run.`;
    logStep(msg);
    await sendTelegramNotification(msg);
    return msg;
}

let heartbeat = null;
let stopWatchdog = () => {};
let shuttingDown = false;

// SIGTERM (docker stop) and SIGINT: stop the cron jobs, close any open browser
// and exit within Docker's 30 s grace period. A reschedule POST cut short here
// is an unconfirmed reschedule, which the next check reconciles (docs/adr/0001).
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logStep(`Received ${signal}, shutting down`);
    stopWatchdog();
    if (poller) poller.stop();
    for (const task of scheduledTasks) task.stop();
    const closing = Promise.allSettled([...openBrowsers].map(browser => browser.close()));
    await Promise.race([closing, new Promise(resolve => setTimeout(resolve, 10 * 1000))]);
    global.process.exit(0);
}

// The watchdog exits with an error so `restart: unless-stopped` starts a fresh process.
function startHeartbeat() {
    fs.mkdirSync(settings.STATE_DIR, {recursive: true});
    heartbeat = createHeartbeat({file: heartbeatFile(settings.STATE_DIR), pollMin: settings.NEXT_SCHEDULE_POLL_MIN, log: logStep});
    heartbeat.beat();
    stopWatchdog = heartbeat.startWatchdog(async age => {
        const msg = `Watchdog: no heartbeat for ${Math.round(age / 60000)} min (limit ${heartbeat.limitMs / 60000} min). Exiting so the container restarts.`;
        logStep(msg);
        await Promise.race([sendTelegramNotification(msg).catch(() => {}), new Promise(resolve => setTimeout(resolve, 15 * 1000))]);
        global.process.exit(1);
    });
}

async function main() {
    global.process.once('SIGTERM', () => shutdown('SIGTERM'));
    global.process.once('SIGINT', () => shutdown('SIGINT'));
    try {
        await start();
    } catch (err) {
        // An invalid config at startup stops the bot (docs/adr/0003).
        console.error(`Startup failed: ${err.message}`);
        await sendTelegramNotification(`Startup failed: ${err.message}\n Script stopped`);
        global.process.exitCode = 1;
        return;
    }
    try {
        if (IS_CAPTURE_LIMIT) {
            await captureLimit();
            return;
        }
        if (IS_DRY_RUN) {
            await process(true);
            return;
        }
        scheduleStats();
        startHeartbeat();
        await announcePause();
        startCommands();
        while (true) {
            const result = await loopIteration();
            if (result && result.stop) {
                // The invalid-log alert was sent by the check itself.
                for (const task of scheduledTasks) task.stop();
                await idleUntilRestart();
            }
        }
    } catch (err) {
        console.error(err);
        for (const task of scheduledTasks) task.stop();
        await sendTelegramNotification(`Huston we have a problem: ${err}. \n Script stopped`);
        global.process.exitCode = 1;
        stopWatchdog();
    }
}

// A stop (an invalid attempt log) must survive `restart: unless-stopped`: rather
// than exit and be restarted into another check, the process stays up without
// checks, still beating, until the human restarts it. The Login stop does not
// idle here: it ends by itself when the login in config.env changes.
async function idleUntilRestart() {
    logStep('Checks stopped. Restart the bot (docker compose restart) to resume.');
    while (true) {
        heartbeat.beat();
        await delay(30);
    }
}

// Errors whose kind is known where they are thrown; page-changed by default.
const ApplicationError = failures.CheckError;

function safeJsonParse(jsonString) {
    if (!jsonString) {
        logStep("Received empty JSON input");
        throw new ApplicationError("Received empty JSON input");
    }

    try {
        return JSON.parse(jsonString);
    } catch (error) {
        logStep(`JSON Parsing Error: ${error.message}`);
        logStep(`Received Data:" ${jsonString.slice(0, 100)}`);
        throw new ApplicationError("JSON Parsing Error");
    }
}

if (require.main === module) main();

module.exports = {start, process, reschedule, captureLimit, sendHourlyStats, sendNightlySummary,
    loopIteration, commandActions, startCommands, announcePause, currentPause};
