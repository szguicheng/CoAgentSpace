const assert = require('node:assert/strict');
const fs = require('node:fs');

const html = fs.readFileSync('static/index.html', 'utf8');
for (const id of ['channel-sidebar', 'workspace-heading', 'channel-view', 'jobs-conversation-view',
    'jobs-status-select', 'settings-dialog', 'channel-heading-actions', 'terminal-column']) {
    assert.match(html, new RegExp('id="' + id + '"'), id + ' is reachable in the workspace');
}
assert.doesNotMatch(html, /id="(?:channel-bar|channel-tabs|jobs-panel|rules-panel|setting-channel-sidebar)"/);
assert.match(html, /<dialog id="settings-dialog"/);
assert.match(html, /id="channel-actions"/);
