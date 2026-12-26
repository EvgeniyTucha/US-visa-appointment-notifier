// Liveness for the container (docs/adr/0004): the main loop beats every
// iteration, including sleeps outside Operating hours. The Docker HEALTHCHECK
// (healthcheck.js) reads the file; the in-process watchdog makes the bot exit
// at the same threshold so `restart: unless-stopped` brings it back.
const nodeFs = require('fs');
const path = require('path');

const FILE_NAME = 'heartbeat';

function heartbeatFile(stateDir) {
    return path.join(stateDir, FILE_NAME);
}

// 2 × poll interval + 30 min. The longest healthy gap between beats is one
// sleep (the poll interval, or 30 min outside Operating hours) plus one Check.
function staleAfterMs(pollMin) {
    return (2 * pollMin + 30) * 60 * 1000;
}

// Age of the heartbeat file in ms, or Infinity when it is missing.
function fileAgeMs(file, now = Date.now(), fs = nodeFs) {
    try {
        return now - fs.statSync(file).mtimeMs;
    } catch (err) {
        return Infinity;
    }
}

// The watchdog uses the in-memory time of the last beat, so a /data that
// turned read-only shows up as an unhealthy container, not as a restart loop.
function createHeartbeat({file, pollMin, fs = nodeFs, now = Date.now, log = () => {}}) {
    let last = now();
    let warned = false;
    const limit = staleAfterMs(pollMin);

    function beat() {
        last = now();
        try {
            const stamp = new Date(last);
            fs.writeFileSync(file, stamp.toISOString() + '\n');
            fs.utimesSync(file, stamp, stamp);
            warned = false;
        } catch (err) {
            if (!warned) log(`Warning: cannot write heartbeat ${file}: ${err.message}`);
            warned = true;
        }
    }

    function ageMs() {
        return now() - last;
    }

    // Calls onStale(ageMs) once when no beat came for longer than the limit.
    function startWatchdog(onStale, intervalMs = 60 * 1000) {
        let fired = false;
        const timer = setInterval(() => {
            if (fired || ageMs() <= limit) return;
            fired = true;
            onStale(ageMs());
        }, intervalMs);
        if (timer.unref) timer.unref();
        return () => clearInterval(timer);
    }

    return {beat, ageMs, startWatchdog, limitMs: limit};
}

module.exports = {heartbeatFile, staleAfterMs, fileAgeMs, createHeartbeat};
