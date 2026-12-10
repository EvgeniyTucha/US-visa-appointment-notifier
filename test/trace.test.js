const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createTrace} = require('../trace');

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-'));
}

test('saves a redacted trace with http entries and errors', () => {
    const dir = tempDir();
    let handler;
    const trace = createTrace({dir, now: () => new Date('2026-12-05T10:00:00.000Z')});
    trace.attachPage({on: (name, fn) => { handler = fn; }}, 'x');
    handler({
        request: () => ({resourceType: () => 'document', method: () => 'GET'}),
        status: () => 302,
        url: () => 'https://x/en-ca/niv/schedule/51234567/appointment',
        headers: () => ({location: 'https://x/en-ca/niv/groups/7654321'}),
    });
    handler({request: () => ({resourceType: () => 'image', method: () => 'GET'}), status: () => 200, url: () => 'https://x/img', headers: () => ({})});
    handler({request: () => ({resourceType: () => 'xhr', method: () => 'GET'}), status: () => 204, url: () => 'https://www.google-analytics.com/g/collect', headers: () => ({})});
    trace.event('login', {email: 'jane@example.com', nested: {id: '51234567'}});
    trace.error(new Error('boom for jane@example.com'));
    const file = trace.save('error');
    assert.equal(path.basename(file), '2026-12-05T10-00-00-000Z-error.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.outcome, 'error');
    assert.deepEqual(saved.entries[0], {at: '2026-12-05T10:00:00.000Z', step: 'http', type: 'document', method: 'GET', status: 302,
        url: 'https://x/en-ca/niv/schedule/<id>/appointment', location: 'https://x/en-ca/niv/groups/<id>'});
    assert.equal(saved.entries.length, 3, 'images and other hosts are not traced');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('jane@example.com'));
    assert.ok(!text.includes('51234567'));
});

test('keeps only the newest traces', () => {
    const dir = tempDir();
    for (let i = 0; i < 4; i++) {
        createTrace({dir, keep: 2, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, i))}).save('error');
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-01-01T00-00-02-000Z-error.json', '2026-01-01T00-00-03-000Z-error.json']);
});

test('a failing snapshot is recorded instead of thrown', async () => {
    const dir = tempDir();
    const trace = createTrace({dir});
    await trace.snapshot({evaluate: async () => { throw new Error('detached'); }, url: () => ''}, 'on-error');
    const saved = JSON.parse(fs.readFileSync(trace.save('error'), 'utf8'));
    assert.equal(saved.entries[0].step, 'snapshot-failed');
});
