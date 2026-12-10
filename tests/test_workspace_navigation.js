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
const window = {
    activeChannel: 'review',
    readCoAgentPreference(key) { return preferences.get(key) ?? null; },
};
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
assert.equal(preferences.get('coagentspace-navigation-open'), 'false');
element('sidebar-open').click();
assert.equal(preferences.get('coagentspace-navigation-open'), 'true');
media.matches = true;
media.change();
assert.equal(element('channel-sidebar').inert, true);
assert.equal(preferences.get('coagentspace-navigation-open'), 'true', 'narrow mode preserves the desktop preference');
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

const timeline = element('timeline');
timeline.scrollHeight = 1200;
timeline.clientHeight = 300;
const restored = [];
window.restoreChannelTimeline = position => {
    restored.push([position.top, position.atBottom]);
    timeline.scrollTop = position.atBottom ? timeline.scrollHeight - timeline.clientHeight : position.top;
};

timeline.scrollTop = 215;
window.showWorkspaceView('job');
timeline.scrollTop = 0; // Chromium resets scrollTop when the timeline is hidden.
window.showWorkspaceView('job'); // Selecting another job must preserve the original position.
window.showWorkspaceView('channel');
assert.equal(timeline.scrollTop, 215, 'returning to the same channel restores the scrolled-up position');
assert.deepEqual(restored, [[215, false]]);

timeline.scrollTop = 900;
window.showWorkspaceView('job');
timeline.scrollTop = 0;
timeline.scrollHeight = 1500;
window.showWorkspaceView('channel');
assert.equal(timeline.scrollTop, 1200, 'a channel pinned to the bottom follows newly arrived content');
assert.deepEqual(restored.at(-1), [900, true]);

window.showWorkspaceView('job');
window.showWorkspaceView('channel', false);
assert.equal(restored.length, 2, 'switching to a different channel skips the previous channel snapshot');
