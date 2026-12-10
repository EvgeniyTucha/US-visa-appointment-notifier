const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {heartbeatFile, staleAfterMs, fileAgeMs, createHeartbeat} = require('../heartbeat');
const {check} = require('../healthcheck');

const MIN = 60 * 1000;

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-'));
}

test('the limit is 2 × poll interval + 30 min', () => {
    assert.equal(staleAfterMs(60), 150 * MIN);
    assert.equal(staleAfterMs(5), 40 * MIN);
});

test('a beat writes the heartbeat file with the beat time', () => {
    const dir = tempDir();
    const file = heartbeatFile(dir);
    let clock = Date.parse('2026-12-05T10:00:00Z');
    const heartbeat = createHeartbeat({file, pollMin: 5, now: () => clock});
    assert.equal(fileAgeMs(file, clock), Infinity);
    heartbeat.beat();
    assert.equal(fileAgeMs(file, clock + 7 * MIN), 7 * MIN);
});

test('the watchdog fires once when no beat came within the limit', async () => {
    const dir = tempDir();
    let clock = 0;
    const heartbeat = createHeartbeat({file: heartbeatFile(dir), pollMin: 5, now: () => clock});
    const fired = [];
    const stop = heartbeat.startWatchdog(age => fired.push(age), 5);
    clock = 40 * MIN;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(fired, []);
    heartbeat.beat();
    clock += 40 * MIN + 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    clock += MIN;
    await new Promise(resolve => setTimeout(resolve, 20));
    stop();
    assert.equal(fired.length, 1);
    assert.equal(fired[0] > 40 * MIN, true);
});

test('a heartbeat that cannot be written is logged once, and the watchdog still uses the last beat', () => {
    const logs = [];
    let clock = 0;
    const brokenFs = {writeFileSync: () => { throw new Error('read-only'); }, utimesSync: () => {}};
    const heartbeat = createHeartbeat({file: '/nowhere/heartbeat', pollMin: 5, fs: brokenFs, now: () => clock, log: m => logs.push(m)});
    heartbeat.beat();
    clock = 10 * MIN;
    heartbeat.beat();
    assert.equal(logs.length, 1);
    assert.match(logs[0], /read-only/);
    assert.equal(heartbeat.ageMs(), 0);
});

test('the health check fails when the heartbeat is missing or too old', () => {
    const dir = tempDir();
    const env = {DATA_DIR: dir, NEXT_SCHEDULE_POLL_MIN: '60'};
    const file = heartbeatFile(path.join(dir, 'state'));
    assert.equal(check(env).ok, false);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, '');
    const written = fs.statSync(file).mtimeMs;
    assert.equal(check(env, written + 150 * MIN).ok, true);
    const stale = check(env, written + 151 * MIN);
    assert.equal(stale.ok, false);
    assert.match(stale.message, /limit 150 min/);
});
