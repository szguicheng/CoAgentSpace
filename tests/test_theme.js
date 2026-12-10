const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('static/index.html', 'utf8');
const script = html.match(/<script src="\/(static\/theme\.js)\?v=\d+"><\/script>/);
assert.ok(script && script.index < html.indexOf('rel="stylesheet"'), 'theme loads before CSS');
assert.match(html, /<label for="setting-theme">Theme<\/label>/);

function loadTheme(saved, matches, extraValues = {}) {
    const dataset = {};
    const values = new Map(Object.entries(extraValues));
    if (saved != null) values.set('coagentspace-theme', saved);
    const media = { matches, addEventListener(_, callback) { this.change = callback; } };
    const control = { addEventListener(_, callback) { this.change = callback; } };
    const document = {
        documentElement: { dataset },
        getElementById: () => control,
        addEventListener(_, callback) { this.ready = callback; },
    };
    const window = {};
    vm.runInNewContext(fs.readFileSync(script[1], 'utf8'), {
        window,
        matchMedia: () => media,
        localStorage: {
            getItem(key) { return values.get(key) ?? null; },
            setItem(key, value) { values.set(key, value); },
            removeItem(key) { values.delete(key); },
        },
        document,
    });
    document.ready();
    return { dataset, media, control, values, readPreference: window.readCoAgentPreference,
        get saved() { return values.get('coagentspace-theme'); } };
}

const firstVisit = loadTheme(null, false);
assert.equal(firstVisit.dataset.theme, 'light');
firstVisit.media.matches = true;
firstVisit.media.change();
assert.equal(firstVisit.dataset.theme, 'dark');

const returning = loadTheme('light', true);
assert.equal(returning.dataset.theme, 'light');

const migrated = loadTheme(null, false, {
    'agentchattr-theme': 'dark',
    'agentchattr-channel': 'review',
});
assert.equal(migrated.dataset.theme, 'dark');
assert.equal(migrated.values.get('coagentspace-theme'), 'dark');
assert.equal(migrated.values.get('agentchattr-theme'), 'dark', 'the legacy value remains available for rollback');
assert.equal(migrated.readPreference('coagentspace-channel'), 'review');
assert.equal(migrated.values.get('coagentspace-channel'), 'review');
assert.equal(migrated.values.get('agentchattr-channel'), 'review');

const canonicalWins = loadTheme('light', false, { 'agentchattr-theme': 'dark' });
assert.equal(canonicalWins.dataset.theme, 'light');
assert.equal(canonicalWins.values.get('agentchattr-theme'), 'dark');
returning.media.change();
assert.equal(returning.dataset.theme, 'light');
assert.equal(returning.control.value, 'light');
returning.control.value = 'dark';
returning.control.change();
assert.equal(returning.saved, 'dark');
assert.equal(returning.dataset.theme, 'dark');
returning.control.value = 'system';
returning.control.change();
returning.media.matches = false;
returning.media.change();
assert.equal(returning.saved, 'system');
assert.equal(returning.dataset.theme, 'light');
