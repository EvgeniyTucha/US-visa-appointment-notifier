// Housekeeping for the data folder (docs/adr/0003): permission warnings, the
// one-time move of old state out of the app directory, and pruning.
const nodeFs = require('fs');
const path = require('path');

const LEGACY_FILES = [['attempt-log.jsonl', 'attemptLog'], ['dates.csv', 'datesCsv']];

// Warns (never refuses) when a path is readable by group or others.
// Windows has no such mode bits, so nothing is reported there.
function permissionWarnings(files, {stat = nodeFs.statSync, platform = process.platform} = {}) {
    if (platform === 'win32') return [];
    const warnings = [];
    for (const file of files) {
        let mode;
        try {
            mode = stat(file).mode;
        } catch (err) {
            continue;
        }
        if (mode & 0o044) {
            warnings.push(`${file} is readable by group or others; it holds the portal password. ` +
                `Consider chmod ${(mode & 0o40000) ? '700' : '600'} ${file}`);
        }
    }
    return warnings;
}

function moveFile(fs, from, to) {
    try {
        fs.renameSync(from, to);
    } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        // The data folder may be on a different mount than the app directory.
        fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(from);
    }
}

// Moves attempt-log.jsonl and dates.csv from the old app directory into the
// Account folder. A file already in the Account folder is never overwritten.
function migrateLegacyState({appDir, paths, fs = nodeFs}) {
    const result = {moved: [], conflicts: [], failed: []};
    for (const [name, key] of LEGACY_FILES) {
        const from = path.join(appDir, name);
        const to = paths[key];
        if (path.resolve(from) === path.resolve(to) || !fs.existsSync(from)) continue;
        if (fs.existsSync(to)) {
            result.conflicts.push(name);
            continue;
        }
        try {
            moveFile(fs, from, to);
            result.moved.push(name);
        } catch (err) {
            result.failed.push({file: name, error: err.message});
        }
    }
    return result;
}

// One alert text for the whole move, or null when there was nothing to move.
function describeMigration({moved, conflicts, failed}, accountId) {
    const parts = [];
    if (moved.length) parts.push(`moved ${moved.join(', ')} from the app directory into its Account folder`);
    if (conflicts.length) parts.push(`left ${conflicts.join(', ')} in the app directory because the Account folder already has one; merge by hand`);
    if (failed.length) parts.push(`could not move ${failed.map(f => `${f.file}: ${f.error}`).join('; ')}`);
    return parts.length ? `Account ${accountId}: ${parts.join('. ')}.` : null;
}

// Keeps the newest `keep` files ending in `ext` (by modification time).
function pruneFiles(dir, keep, ext, fs = nodeFs) {
    const files = fs.readdirSync(dir)
        .filter(name => name.endsWith(ext))
        .map(name => ({name, time: fs.statSync(path.join(dir, name)).mtimeMs}))
        .sort((a, b) => b.time - a.time);
    for (const {name} of files.slice(keep)) fs.unlinkSync(path.join(dir, name));
}

module.exports = {permissionWarnings, migrateLegacyState, describeMigration, pruneFiles};
