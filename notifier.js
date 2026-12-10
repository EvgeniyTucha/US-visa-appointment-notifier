const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');

const {logStep} = require("./utils");
const {pruneFiles} = require('./data-folder');

const SCREENSHOT_KEEP = 50;

// Set by index.js: the token from the global env, the chat and screenshots/
// folder from the Account config (re-applied after every reload).
const target = {token: undefined, chatId: undefined, screenshotsDir: undefined};

function configureNotifier(options) {
    Object.assign(target, options);
}

function bot() {
    if (!target.token || !target.chatId) return null;
    return new TelegramBot(target.token, {polling: false});
}

function screenshotPath(fileName) {
    const dir = target.screenshotsDir || '.';
    fs.mkdirSync(dir, {recursive: true});
    return path.join(dir, `${fileName}.png`);
}

function pruneScreenshots() {
    try {
        if (target.screenshotsDir) pruneFiles(target.screenshotsDir, SCREENSHOT_KEEP, '.png');
    } catch (err) {
        console.error('Failed to prune screenshots:', err);
    }
}

const sendTelegramNotification = async (message) => sendTelegramMessage(target.chatId, message);

// A reply to a command, to the chat it came from (an Account's chat, see commands.js).
const sendTelegramMessage = async (chatId, message) => {
    const client = target.token && chatId ? new TelegramBot(target.token, {polling: false}) : null;
    if (!client) {
        logStep(`Telegram not configured, not sent: ${message}`);
        return;
    }
    await client.sendMessage(chatId, message)
        .then(() => console.log('Notification sent!'))
        .catch((err) => console.error('Error sending notification:', err));
};

// Long polling for commands (telegram-poller.js); null without a token.
function createUpdatesClient() {
    if (!target.token) return null;
    const client = new TelegramBot(target.token, {polling: false});
    return form => client.getUpdates(form);
}

const sendTelegramScreenshot = async (page, fileName) => {
    try {
        const logName = screenshotPath(fileName);

        const dimensions = await page.evaluate(() => {
            return {
                width: document.documentElement.offsetWidth,
                height: document.documentElement.offsetHeight,
            };
        });

        if (dimensions.width > 0 && dimensions.height > 0) {
            await page.screenshot({path: logName, fullPage: true});
            pruneScreenshots();
            const client = bot();
            if (client) await client.sendPhoto(target.chatId, logName)
                .then(() => console.log('Screenshot sent!'))
                .catch((err) => console.error('Error sending screenshot:', err));
        } else {
            logStep('The page has zero width or height.');
        }
    } catch (err) {
        const msg = `Error during taking screenshot: ${err}`;
        logStep(msg)
        await sendTelegramNotification(msg)
    }
};


const sendTelegramScreenshotSecure = async (page, fileName) => {
    try {
        const logName = screenshotPath(fileName);

        const element = await page.$('.application.attend_appointment.card.success');

        if (element) {
            await page.evaluate(el => {
                const classesToHide = ['residence', 'delivery', 'medium-12.columns.text-right'];
                classesToHide.forEach(className => {
                    el.querySelectorAll(`.${className}`).forEach(child => {
                        child.style.display = 'none';
                    });
                });
                const rows = el.querySelectorAll('table.medium-12.columns tbody tr');
                rows.forEach(row => {
                    const cells = row.querySelectorAll('td');
                    // hide the #passport and # ds-160
                    for (let i = 1; i < 3; i++) {
                        if (cells[i]) {
                            cells[i].style.display = 'none';
                        }
                    }
                });
            }, element);

            await element.screenshot({path: logName});
            pruneScreenshots();
            const client = bot();
            if (client) client.sendPhoto(target.chatId, logName)
                .then(() => console.log('Screenshot sent!'))
                .catch((err) => console.error('Error sending screenshot:', err));
        }
    } catch (err) {
        const msg = `Error during taking secure screenshot: ${err}`;
        logStep(msg)
        await sendTelegramNotification(msg)
    }
};

module.exports = {
    configureNotifier,
    sendTelegramNotification,
    sendTelegramMessage,
    createUpdatesClient,
    sendTelegramScreenshot,
    sendTelegramScreenshotSecure
}
