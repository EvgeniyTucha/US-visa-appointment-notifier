// Pause: the human's stop for one Account, kept in the
// Account folder (`paused`) so it survives restarts. While the file exists no
// scheduled Check runs; a Pause with an end time ends on its own.
const nodeFs = require('fs');
const {format} = require('date-fns');

const UNITS = {m: 60 * 1000, min: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000};

class PauseArgError extends Error {}

function isIsoDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// '' -> until /resume; '3h', '90m', '2d' -> from now; '2026-12-20' -> until local
// midnight at the start of that day. Returns {until: Date|null}.
function parsePauseArg(arg, now = new Date()) {
    const text = String(arg || '').trim().toLowerCase();
    if (text === '') return {until: null};
    const duration = /^(\d+)\s*(m|min|h|d)$/.exec(text);
    if (duration) {
        const amount = Number(duration[1]);
        if (amount <= 0) throw new PauseArgError('The duration must be greater than 0.');
        return {until: new Date(now.getTime() + amount * UNITS[duration[2]])};
    }
    if (isIsoDate(text)) {
        const [y, m, d] = text.split('-').map(Number);
        const until = new Date(y, m - 1, d);
        if (until <= now) throw new PauseArgError(`${text} is not in the future.`);
        return {until};
    }
    throw new PauseArgError(`Cannot read "${arg}": use a duration like 3h, 90m or 2d, or a date like 2026-12-20.`);
}

function formatTime(date) {
    return format(date, 'yyyy-MM-dd HH:mm');
}

// "paused since 2026-12-05 14:00 (until 2026-12-06 00:00)"
function describePause(pause) {
    const since = pause.since ? formatTime(pause.since) : 'an unknown time';
    return `paused since ${since}` + (pause.until ? ` (until ${formatTime(pause.until)})` : ' (until /resume)');
}

function toDate(value) {
    if (value === null || value === undefined) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : undefined;
}

// {since, until, by} or null when not paused. A file that cannot be read as a
// Pause still pauses (the human asked to stop): since unknown, no end time.
function readPause(file, {fs = nodeFs, log = () => {}} = {}) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        log(`Cannot read the Pause file ${file}: ${err.message}. Treating the Account as paused.`);
        return {since: null, until: null, by: null};
    }
    try {
        const data = JSON.parse(text);
        const since = toDate(data.since);
        const until = toDate(data.until);
        if (since === undefined || until === undefined) throw new Error('invalid time');
        return {since, until, by: typeof data.by === 'string' ? data.by : null};
    } catch (err) {
        log(`The Pause file ${file} is invalid (${err.message}). Treating the Account as paused until /resume.`);
        return {since: null, until: null, by: null};
    }
}

function writePause(file, {since, until = null, by = null}, {fs = nodeFs} = {}) {
    const pause = {since: since.toISOString(), until: until ? until.toISOString() : null, by};
    fs.writeFileSync(file, JSON.stringify(pause) + '\n', 'utf8');
}

// True when a Pause was removed.
function clearPause(file, {fs = nodeFs} = {}) {
    try {
        fs.unlinkSync(file);
        return true;
    } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw err;
    }
}

function isExpired(pause, now = new Date()) {
    return Boolean(pause && pause.until && pause.until <= now);
}

module.exports = {parsePauseArg, PauseArgError, readPause, writePause, clearPause, isExpired, describePause, formatTime};
