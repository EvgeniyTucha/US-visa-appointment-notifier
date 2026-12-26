// Read-only capture of how the portal exposes the Reschedule limit.
// Everything written to disk passes through the redaction helpers below.
const fs = require('fs');
const path = require('path');

const DEFAULT_DIR = path.join(__dirname, 'captures');

// Field values that describe the reschedule flow and carry no personal data.
const KEEP_VALUES = new Set([
    'utf8',
    '_method',
    'commit',
    'confirmed_limit_message',
    'use_consulate_appointment_capacity',
]);

function redactText(text) {
    return String(text ?? '')
        .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '<email>')
        .replace(/\b[A-Z]{1,3}\d[A-Z\d]{4,}\b/g, '<id>')
        .replace(/\d{5,}/g, '<id>');
}

function summarizeField(field) {
    const summary = {name: field.name, type: field.type};
    if (field.type === 'checkbox' || field.type === 'radio') {
        summary.checked = Boolean(field.checked);
    }
    if (KEEP_VALUES.has(field.name)) {
        summary.value = redactText(field.value);
    } else {
        summary.value = field.value ? '<redacted>' : '';
    }
    return summary;
}

function sanitizeStep(label, url, raw) {
    return {
        label,
        url: redactText(url),
        title: redactText(raw.title),
        headings: (raw.headings || []).map(redactText),
        limitText: (raw.snippets || []).map(s => ({
            tag: s.tag,
            className: redactText(s.className),
            text: redactText(s.text),
            html: redactText(s.html),
        })),
        forms: (raw.forms || []).map(form => ({
            id: redactText(form.id),
            method: form.method,
            action: redactText(form.action),
            fields: form.fields.map(summarizeField),
        })),
    };
}

// Runs inside the page: must stay self-contained (no closures over Node scope).
function readPage() {
    const KEYWORDS = /remaining|attempt|limit|reschedul/i;
    const clean = text => (text || '').trim().replace(/\s+/g, ' ');
    const matches = el => KEYWORDS.test(el.textContent || '');
    const snippets = [...document.querySelectorAll('body *')]
        .filter(el => !['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName))
        .filter(el => matches(el) && ![...el.children].some(matches))
        .map(el => ({
            tag: el.tagName.toLowerCase(),
            className: typeof el.className === 'string' ? el.className : '',
            text: clean(el.textContent).slice(0, 300),
            html: el.outerHTML.slice(0, 600),
        }));
    const headings = [...document.querySelectorAll('h1, h2, h3, legend')]
        .map(el => clean(el.textContent).slice(0, 200))
        .filter(Boolean);
    const forms = [...document.forms].map(form => ({
        id: form.id || '',
        method: (form.getAttribute('method') || 'get').toLowerCase(),
        action: form.getAttribute('action') || '',
        fields: [...form.elements].filter(el => el.name).map(el => ({
            name: el.name,
            type: el.type,
            value: el.value,
            checked: el.checked,
        })),
    }));
    return {title: document.title, headings, snippets, forms};
}

function writeCapture(capture, dir = DEFAULT_DIR) {
    fs.mkdirSync(dir, {recursive: true});
    const stamp = capture.capturedAt.replace(/[:.]/g, '-');
    const file = path.join(dir, `limit-${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify(capture, null, 2) + '\n');
    return file;
}

module.exports = {redactText, summarizeField, sanitizeStep, readPage, writeCapture};
