// Per-Check diagnostic trace: what the bot requested, what the portal returned,
// and redacted page snapshots at key points. Saved only for Checks worth
// diagnosing (reschedule attempts, errors, dry runs) so the folder stays small.
const fs = require('fs');
const path = require('path');
const {redactText, sanitizeStep, readPage} = require('./limit-capture');

const DEFAULT_DIR = path.join(__dirname, 'traces');
const DEFAULT_KEEP = 200;

function redactValue(value) {
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (value instanceof Date) return value.toISOString();
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]));
    }
    return value;
}

function createTrace(options = {}) {
    // The bot passes the Account's traces/ folder and TRACE_KEEP (docs/adr/0003).
    const dir = options.dir || DEFAULT_DIR;
    const keep = options.keep || DEFAULT_KEEP;
    const clock = options.now || (() => new Date());
    const startedAt = clock().toISOString();
    const entries = [];
    let important = false;

    const push = entry => entries.push({at: clock().toISOString(), ...redactValue(entry)});

    return {
        // Mark this Check as worth saving.
        keep() { important = true; },
        get important() { return important; },

        event(step, data = {}) { push({step, ...data}); },

        error(err) {
            push({step: 'error', name: err && err.name, message: err && err.message, stack: err && err.stack});
        },

        // Only requests to `host` are kept (the portal), not analytics beacons.
        attachPage(page, host = null) {
            page.on('response', response => {
                try {
                    const request = response.request();
                    const type = request.resourceType();
                    if (!['document', 'xhr', 'fetch'].includes(type)) return;
                    if (host && new URL(response.url()).hostname !== host) return;
                    const entry = {step: 'http', type, method: request.method(), status: response.status(), url: response.url()};
                    const location = response.headers().location;
                    if (location) entry.location = location;
                    push(entry);
                } catch (e) { /* tracing must never break a Check */ }
            });
        },

        async snapshot(page, label) {
            try {
                const raw = await page.evaluate(readPage);
                entries.push({at: clock().toISOString(), step: 'snapshot', ...sanitizeStep(label, page.url(), raw)});
            } catch (err) {
                push({step: 'snapshot-failed', label, message: err && err.message});
            }
        },

        save(outcome) {
            try {
                fs.mkdirSync(dir, {recursive: true});
                const file = path.join(dir, `${startedAt.replace(/[:.]/g, '-')}-${outcome}.json`);
                fs.writeFileSync(file, JSON.stringify({startedAt, outcome, entries}, null, 2) + '\n');
                prune(dir, keep);
                return file;
            } catch (err) {
                console.error('Failed to save trace:', err);
                return null;
            }
        },
    };
}

function prune(dir, keep) {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    for (const file of files.slice(0, Math.max(0, files.length - keep))) {
        fs.unlinkSync(path.join(dir, file));
    }
}

// Stand-in when no trace is passed (e.g. calling reschedule() directly).
const noopTrace = {
    keep() {}, important: false, event() {}, error() {}, attachPage() {},
    async snapshot() {}, save() { return null; },
};

module.exports = {createTrace, noopTrace, redactValue, DEFAULT_DIR};
