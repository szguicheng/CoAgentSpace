const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('static/index.html', 'utf8');
const script = html.match(/<script src="\/(static\/theme\.js)\?v=\d+"><\/script>/);
assert.ok(script && script.index < html.indexOf('rel="stylesheet"'), 'theme loads before CSS');
assert.match(html, /<label for="setting-theme">Theme<\/label>/);

function loadTheme(saved, matches) {
    const dataset = {};
    const media = { matches, addEventListener(_, callback) { this.change = callback; } };
    const control = { addEventListener(_, callback) { this.change = callback; } };
    const document = {
        documentElement: { dataset },
        getElementById: () => control,
        addEventListener(_, callback) { this.ready = callback; },
    };
    vm.runInNewContext(fs.readFileSync(script[1], 'utf8'), {
        matchMedia: () => media,
        localStorage: {
            getItem: () => saved,
            setItem(_, value) { saved = value; },
        },
        document,
    });
    document.ready();
    return { dataset, media, control, get saved() { return saved; } };
}

const firstVisit = loadTheme(null, false);
assert.equal(firstVisit.dataset.theme, 'light');
firstVisit.media.matches = true;
firstVisit.media.change();
assert.equal(firstVisit.dataset.theme, 'dark');

const returning = loadTheme('light', true);
assert.equal(returning.dataset.theme, 'light');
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
