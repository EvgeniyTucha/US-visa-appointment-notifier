const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dataFolder = require('../data-folder');
const {accountPaths} = require('../config');
const attemptState = require('../attempt-state');
const rescheduleCap = require('../reschedule-cap');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-folder-test-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    return dir;
}

function setupDirs(t) {
    const root = tempDir(t);
    const appDir = path.join(root, 'app');
    const accountDir = path.join(root, 'data', 'accounts', 'alex');
    fs.mkdirSync(appDir, {recursive: true});
    fs.mkdirSync(accountDir, {recursive: true});
    return {appDir, paths: accountPaths(accountDir)};
}

test('the old attempt log moves into the Account folder and keeps the cap count', t => {
    const {appDir, paths} = setupDirs(t);
    const legacy = path.join(appDir, 'attempt-log.jsonl');
    const now = new Date('2026-12-05T12:00:00.000Z');
    attemptState.appendAttempt('no-slots', {path: legacy, now: new Date('2026-12-01T00:00:00.000Z'), remaining: 3, bookedDate: '2032-01-01'});
    attemptState.appendAttempt('rescheduled', {path: legacy, now: new Date('2026-12-02T00:00:00.000Z'), remaining: 3, bookedDate: '2031-06-01'});
    fs.writeFileSync(path.join(appDir, 'dates.csv'), '2026-12-02T00:00:00.000Z,2031-06-01,09:00\n');
    const before = rescheduleCap.assess(attemptState.readRecords({path: legacy}), {remaining: 2, bookedDate: '2031-06-01'}, {now, reserve: 1, cooldownHours: 12});

    const result = dataFolder.migrateLegacyState({appDir, paths});

    assert.deepEqual(result, {moved: ['attempt-log.jsonl', 'dates.csv'], conflicts: [], failed: []});
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(fs.existsSync(path.join(appDir, 'dates.csv')), false);
    assert.match(fs.readFileSync(paths.datesCsv, 'utf8'), /2031-06-01,09:00/);
    const after = rescheduleCap.assess(attemptState.readRecords({path: paths.attemptLog}), {remaining: 2, bookedDate: '2031-06-01'}, {now, reserve: 1, cooldownHours: 12});
    assert.deepEqual(after, before);
    assert.equal(after.logSpent, 1);
});

test('the move happens once: nothing to do on the next start', t => {
    const {appDir, paths} = setupDirs(t);
    fs.writeFileSync(path.join(appDir, 'dates.csv'), 'row\n');
    dataFolder.migrateLegacyState({appDir, paths});
    assert.deepEqual(dataFolder.migrateLegacyState({appDir, paths}), {moved: [], conflicts: [], failed: []});
    assert.equal(dataFolder.describeMigration({moved: [], conflicts: [], failed: []}, 'alex'), null);
});

test('an existing file in the Account folder is never overwritten', t => {
    const {appDir, paths} = setupDirs(t);
    fs.writeFileSync(path.join(appDir, 'attempt-log.jsonl'), 'old\n');
    fs.writeFileSync(paths.attemptLog, 'new\n');
    const result = dataFolder.migrateLegacyState({appDir, paths});
    assert.deepEqual(result, {moved: [], conflicts: ['attempt-log.jsonl'], failed: []});
    assert.equal(fs.readFileSync(paths.attemptLog, 'utf8'), 'new\n');
    assert.equal(fs.readFileSync(path.join(appDir, 'attempt-log.jsonl'), 'utf8'), 'old\n');
});

test('a move across devices falls back to copy and delete', t => {
    const {appDir, paths} = setupDirs(t);
    fs.writeFileSync(path.join(appDir, 'dates.csv'), 'row\n');
    const fsImpl = {...fs, renameSync() { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; }};
    assert.deepEqual(dataFolder.migrateLegacyState({appDir, paths, fs: fsImpl}).moved, ['dates.csv']);
    assert.equal(fs.readFileSync(paths.datesCsv, 'utf8'), 'row\n');
    assert.equal(fs.existsSync(path.join(appDir, 'dates.csv')), false);
});

test('a failed move is reported, not thrown', t => {
    const {appDir, paths} = setupDirs(t);
    fs.writeFileSync(path.join(appDir, 'dates.csv'), 'row\n');
    const fsImpl = {...fs, renameSync() { const e = new Error('permission denied'); e.code = 'EACCES'; throw e; }};
    const result = dataFolder.migrateLegacyState({appDir, paths, fs: fsImpl});
    assert.deepEqual(result.moved, []);
    assert.equal(result.failed[0].file, 'dates.csv');
    assert.match(result.failed[0].error, /permission denied/);
});

test('describeMigration produces one message naming the Account', () => {
    const msg = dataFolder.describeMigration({moved: ['attempt-log.jsonl', 'dates.csv'], conflicts: ['x'], failed: [{file: 'y', error: 'boom'}]}, 'alex');
    assert.match(msg, /Account alex/);
    assert.match(msg, /attempt-log\.jsonl, dates\.csv/);
    assert.match(msg, /x/);
    assert.match(msg, /y: boom/);
});

test('permission warnings for /data and config.env readable by group or others, never on Windows', () => {
    const modes = {'/data': 0o40755, '/data/accounts/a/config.env': 0o100640};
    const stat = file => ({mode: modes[file]});
    const warnings = dataFolder.permissionWarnings(['/data', '/data/accounts/a/config.env'], {stat, platform: 'linux'});
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /\/data is readable by group or others/);
    assert.match(warnings[1], /config\.env is readable by group or others.*chmod/);
    const private_ = dataFolder.permissionWarnings(['/data'], {stat: () => ({mode: 0o40700}), platform: 'linux'});
    assert.deepEqual(private_, []);
    assert.deepEqual(dataFolder.permissionWarnings(['/data'], {stat, platform: 'win32'}), []);
    const missing = dataFolder.permissionWarnings(['/nope'], {stat: () => { throw new Error('ENOENT'); }, platform: 'linux'});
    assert.deepEqual(missing, []);
});

test('pruneFiles keeps the newest files by modification time', t => {
    const dir = tempDir(t);
    for (let i = 0; i < 5; i++) {
        const file = path.join(dir, `shot_${String.fromCharCode(101 - i)}.png`);
        fs.writeFileSync(file, 'x');
        const time = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
        fs.utimesSync(file, time, time);
    }
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
    dataFolder.pruneFiles(dir, 2, '.png');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['notes.txt', 'shot_a.png', 'shot_b.png']);
});
