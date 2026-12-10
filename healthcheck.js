// Docker HEALTHCHECK: exits 1 when /data/state/heartbeat is older than
// 2 × NEXT_SCHEDULE_POLL_MIN + 30 min (docs/adr/0004). Reads only the env,
// never config.env, so it stays cheap and cannot fail on an Account error.
const {loadSettings} = require('./config');
const {heartbeatFile, staleAfterMs, fileAgeMs} = require('./heartbeat');

function check(env = process.env, now = Date.now()) {
    const settings = loadSettings(env);
    const file = heartbeatFile(settings.STATE_DIR);
    const age = fileAgeMs(file, now);
    const limit = staleAfterMs(settings.NEXT_SCHEDULE_POLL_MIN);
    if (age > limit) {
        const seen = Number.isFinite(age) ? `${Math.round(age / 60000)} min old` : 'missing';
        return {ok: false, message: `unhealthy: ${file} is ${seen} (limit ${limit / 60000} min)`};
    }
    return {ok: true, message: `healthy: heartbeat ${Math.round(age / 60000)} min old`};
}

if (require.main === module) {
    let result;
    try {
        result = check();
    } catch (err) {
        result = {ok: false, message: `unhealthy: ${err.message}`};
    }
    console.log(result.message);
    process.exit(result.ok ? 0 : 1);
}

module.exports = {check};
