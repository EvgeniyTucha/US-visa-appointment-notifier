const puppeteer = require('puppeteer-extra');
const {parseISO, compareAsc, isBefore, format, isEqual, subDays} = require('date-fns')
require('dotenv').config();
const dateFormat = 'yyyy-MM-dd';
const cron = require('node-cron');
const fs = require('fs');
const {execSync} = require('child_process');

const {delay, logStep, debug} = require('./utils');
const {sendTelegramNotification, sendTelegramScreenshot, sendTelegramScreenshotSecure} = require('./notifier');
const {getClosestDates, logAnalyzer} = require('./cronJob');
const {isWithinOperatingHours, parseBookedDate} = require('./time');
const {
    siteInfo,
    loginCred,
    IS_PROD,
    NEXT_SCHEDULE_POLL_MIN,
    MAX_NUMBER_OF_POLL,
    NOTIFY_ON_DATE_BEFORE,
    EARLIEST_DATE_SHIFT,
    OPERATING_HOURS
} = require('./config');

let maxTries = MAX_NUMBER_OF_POLL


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

    const newDate = subDays(parsedDate, 2);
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

// The portal puts a "Scheduling Limit Warning" page in front of the reschedule
// form; its Continue button is a GET with confirmed_limit_message=1.
const CONFIRMED_APPOINTMENTS_URL = () => `${siteInfo.APPOINTMENTS_URL}?confirmed_limit_message=1&commit=Continue`;

async function openRescheduleForm(page) {
    // Drop the JSON/XHR headers left by the date lookups: these are HTML pages.
    await page.setExtraHTTPHeaders({});
    await page.goto(siteInfo.APPOINTMENTS_URL);
    let form = await page.$('form#appointment-form');
    if (!form) {
        const remaining = await page.evaluate(() => {
            const match = document.body.innerText.match(/You have (\d+) remaining attempt/);
            return match ? Number(match[1]) : null;
        });
        logStep(`Scheduling Limit Warning shown, remaining attempts: ${remaining}`);
        await page.goto(CONFIRMED_APPOINTMENTS_URL());
        form = await page.$('form#appointment-form');
    }
    if (!form) throw new ApplicationError('Reschedule form not found after the Scheduling Limit Warning');
    return form;
}

async function reschedule(page, earliestDateAvailable, appointment_time, facility_id) {
    const now = new Date();
    const formattedNowDate = format(now, dateFormat);
    const dateAsStr = format(earliestDateAvailable, dateFormat);
    logStep(`Starting Reschedule for the (${dateAsStr} ${appointment_time})`);
    try {
        const form = await openRescheduleForm(page);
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

        const response = await postRequestForReschedule(page, action, formData);

        const bookedDate = await getMainPageDetails(page);
        const bookedDateStr = format(bookedDate, dateFormat)
        logStep(`Booked date: ${bookedDateStr} vs earliest date: ${dateAsStr}`)
        if (bookedDateStr === dateAsStr) {
            const msg = `Rescheduled Successfully! ${dateAsStr} ${appointment_time}`;
            await sendTelegramNotification(msg);
            await sendTelegramScreenshotSecure(page, `reschedule_successful_${formattedNowDate}`);
        } else {
            const msg = `Reschedule Failed. ${dateAsStr} ${appointment_time}. Status: ${response && response.status}`;
            await sendTelegramNotification(msg);
            await sendTelegramScreenshotSecure(page, `reschedule_failed_${formattedNowDate}`);
            logStep(`Response for reschedule failed ${JSON.stringify(response)}`)
        }
    } catch (error) {
        console.error('Error during reschedule:', error);
        await sendTelegramNotification(`Huston we have a problem during ALT rescheduling: ${error}`);
        await sendTelegramScreenshot(page, `error_alt_reschedule_on_date_${formattedNowDate}`);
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

    const dates = parsedBody.map(item => parseISO(item.date));
    const [earliest] = dates.sort(compareAsc)
    logStep(`earliest available date found: ${earliest}`);
    return earliest;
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

const process = async () => {
    const StealthPlugin = require('puppeteer-extra-plugin-stealth');
    puppeteer.use(StealthPlugin());
    const browser = await puppeteer.launch(!IS_PROD ? {headless: false} : {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    });

    logStep(`starting process with ${maxTries} tries left`);

    const now = new Date();
    let page;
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
    try {
        if (maxTries-- <= 0) {
            await sendTelegramNotification('Max retries reached. Please restart the process.');
            console.log('Reached Max tries')
            return
        }

        const activeAppointmentDate = await loginAndFetchActiveBookingDate(page);

        const earliestDateAvailable = await checkForSchedules(page);
        if (earliestDateAvailable) {
            let earliestDateStr = format(earliestDateAvailable, dateFormat);

            if (!isBefore(earliestDateAvailable, activeAppointmentDate)) {
                logStep(`Earliest date [${format(earliestDateAvailable, dateFormat)}] available to book is after already scheduled appointment on [${format(activeAppointmentDate, dateFormat)}]`)
            } else {
                let availableTimes = await checkForAvailableTimes(page, earliestDateStr);

                if (availableTimes) {
                    logStep(`Earliest date found is ${earliestDateStr}, available times are ${availableTimes}`);

                    writeDateToFile(now, earliestDateStr, availableTimes).catch(console.error);

                    let shiftDate = addDays(now, EARLIEST_DATE_SHIFT);
                    if (isBefore(earliestDateAvailable, shiftDate)) {
                        const msg = `Earliest date ${earliestDateStr} is before minimum allowed date ${shiftDate}`;
                        logStep(msg);
                        throw new ApplicationError(msg);
                    }

                    if (isBefore(earliestDateAvailable, parseISO(NOTIFY_ON_DATE_BEFORE))) {
                        await reschedule(page, earliestDateAvailable, availableTimes[0], siteInfo.FACILITY_ID);
                    }
                }
            }
        }
    } catch (err) {
        console.error(err);
        if (err.name !== 'TimeoutError' && err.name !== 'ApplicationError') {
            await sendTelegramNotification(`Huston we have a problem: ${err}`);
        }
    } finally {
        await page.close();
        await browser.close();
    }
}

async function writeDateToFile(now, earliestDateStr, availableTimes) {
    const row = new Date(now.getTime() - (now.getTimezoneOffset() * 60000)).toISOString() + "," + earliestDateStr + "," + availableTimes + "\n"

    fs.appendFile('./dates.csv', row, err => {
        if (err) {
            console.error(err);
        }
    });
}

function getAvailableTimesUrl(availableDate) {
    return siteInfo.AVAILABLE_TIMES_URL + `?date=${availableDate}&appointments[expedite]=false`
}

if (require.main === module) (async () => {
    try {
        while (true) {
            try {
                execSync('pkill -f chromium');
            } catch (err) {
                logStep('No stale chromium processes.');
            }
            if (!isWithinOperatingHours(OPERATING_HOURS)) {
                logStep(`Outside operating hours (current hour: ${new Date().getHours()}). Sleeping for 30 minutes.`);
                await delay(30);
                continue;
            }
            await process();
            logStep(`Sleeping for ${NEXT_SCHEDULE_POLL_MIN} minutes`);
            await delay(NEXT_SCHEDULE_POLL_MIN);
        }
    } catch (err) {
        console.error(err);
        await sendTelegramNotification(`Huston we have a problem: ${err}. \n Script stopped`);
    }
})();

function addDays(theDate, days) {
    return new Date(theDate.getTime() + days * 24 * 60 * 60 * 1000);
}

// Schedule the function to run daily at 00:01 (1 minute past midnight)
if (require.main === module) cron.schedule('1 0 * * *', () => {
    logStep('Running scheduled task for daily closest dates');
    getClosestDates().then(result => {
        console.log(result);
    }).catch(error => {
        console.error("Error:", error);
    });
});

// Schedule the function to run daily at 00:02 (2 minutes past midnight)
if (require.main === module) cron.schedule('2 0 * * *', () => {
    logStep('Running scheduled task log analyzer');
    logAnalyzer().then(result => {
        console.log(result);
    }).catch(error => {
        console.error("Error:", error);
    });
});

class ApplicationError extends Error {
    constructor(message) {
        super(message);
        this.name = "ApplicationError";
    }
}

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

module.exports = {reschedule};
