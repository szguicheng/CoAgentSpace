const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const elements = new Map();
function element(id) {
    if (!elements.has(id)) {
        const classes = new Set();
        elements.set(id, {
            classList: { toggle(name, active) { active ? classes.add(name) : classes.delete(name); }, contains(name) { return classes.has(name); } },
            setAttribute() {},
            addEventListener(type, callback) { this[type] = callback; },
            focus() {},
        });
    }
    return elements.get(id);
}

const media = { matches: false, addEventListener(type, callback) { this[type] = callback; } };
const preferences = new Map();
const window = { activeChannel: 'review' };
const document = { getElementById: element, addEventListener(type, callback) { this[type] = callback; } };
element('terminal-panel').classList.toggle('hidden', true);

vm.runInNewContext(fs.readFileSync('static/workspace.js', 'utf8'), {
    window, document, matchMedia: () => media, requestAnimationFrame: callback => callback(),
    localStorage: { getItem: key => preferences.get(key), setItem: (key, value) => preferences.set(key, value) },
});

assert.equal(element('channel-sidebar').inert, false);
assert.equal(element('sidebar-open').hidden, true);
element('sidebar-close').click();
assert.equal(element('channel-sidebar').inert, true);
assert.equal(element('sidebar-open').hidden, false);
assert.equal(preferences.get('agentchattr-navigation-open'), 'false');
element('sidebar-open').click();
assert.equal(preferences.get('agentchattr-navigation-open'), 'true');
media.matches = true;
media.change();
assert.equal(element('channel-sidebar').inert, true);
assert.equal(preferences.get('agentchattr-navigation-open'), 'true', 'narrow mode preserves the desktop preference');
element('sidebar-open').click();
assert.equal(element('workspace').inert, true);
assert.equal(element('navigation-backdrop').hidden, false);
element('navigation-backdrop').click();
assert.equal(element('workspace').inert, false);
assert.equal(element('navigation-backdrop').hidden, true);
element('terminal-panel').classList.toggle('hidden', false);
window.syncWorkspaceOverlay();
assert.equal(element('workspace').inert, true, 'a full-screen terminal owns keyboard focus');
element('terminal-panel').classList.toggle('hidden', true);
window.syncWorkspaceOverlay();
assert.equal(element('workspace').inert, false);
media.matches = false;
media.change();
assert.equal(element('channel-sidebar').inert, false);

window.showWorkspaceView('job');
assert.equal(element('channel-view').hidden, true);
assert.equal(element('jobs-conv-header').hidden, false);
assert.equal(element('jobs-conversation-view').classList.contains('hidden'), false);
window.showWorkspaceView('channel');
assert.equal(element('channel-view').hidden, false);
assert.equal(element('jobs-conv-header').hidden, true);
assert.equal(element('jobs-conversation-view').classList.contains('hidden'), true);
