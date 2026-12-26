// Long polling for Telegram commands. One poller per bot token, in
// the main loop only. A 409 Conflict means another instance polls the same
// token (or a webhook is set): polling stops with one alert, Checks go on.
// Any other error is logged and retried with backoff.

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000];

// node-telegram-bot-api throws TelegramError (code ETELEGRAM) with the HTTP response.
function isConflict(err) {
    if (!err) return false;
    const response = err.response || {};
    if (response.statusCode === 409) return true;
    if (response.body && response.body.error_code === 409) return true;
    return err.code === 'ETELEGRAM' && /^ETELEGRAM: 409\b/.test(String(err.message));
}

function wait(ms) {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        if (timer.unref) timer.unref();
    });
}

/**
 * getUpdates({offset, timeout, allowed_updates}) -> Promise<update[]>
 * onMessage(message): awaited per message; its errors are logged, never stop polling.
 * onConflict(err): called once, after polling has stopped.
 */
function createPoller({getUpdates, onMessage, onConflict = () => {}, log = () => {}, sleep = wait, timeoutSec = 30, backoffMs = BACKOFF_MS}) {
    let offset;
    let stopped = false;
    let running = null;
    let failuresInRow = 0;

    async function loop() {
        while (!stopped) {
            let updates;
            try {
                updates = await getUpdates({offset, timeout: timeoutSec, allowed_updates: ['message']});
                failuresInRow = 0;
            } catch (err) {
                if (stopped) return;
                if (isConflict(err)) {
                    stopped = true;
                    log(`Telegram polling stopped: 409 Conflict (${err.message})`);
                    await onConflict(err);
                    return;
                }
                const backoff = backoffMs[Math.min(failuresInRow, backoffMs.length - 1)];
                failuresInRow++;
                log(`Telegram polling error (${err && err.message}); retrying in ${Math.round(backoff / 1000)} s`);
                await sleep(backoff);
                continue;
            }
            for (const update of updates || []) {
                offset = update.update_id + 1;
                if (stopped || !update.message) continue;
                try {
                    await onMessage(update.message);
                } catch (err) {
                    log(`Telegram command failed: ${err && err.message}`);
                }
            }
        }
    }

    return {
        start() {
            if (!running) running = loop().catch(err => log(`Telegram polling crashed: ${err && err.message}`));
            return running;
        },
        stop() {
            stopped = true;
        },
        get stopped() {
            return stopped;
        },
    };
}

module.exports = {createPoller, isConflict, BACKOFF_MS};
