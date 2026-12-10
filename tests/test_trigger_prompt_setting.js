const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('static/index.html', 'utf8');
const checkboxMarkup = html.match(/<input[^>]*id="setting-prompt-include-trigger-text"[^>]*>/)?.[0];
assert.ok(checkboxMarkup);
assert.match(checkboxMarkup, /\bdisabled\b/);
assert.doesNotMatch(checkboxMarkup, /\bchecked\b/);

const source = fs.readFileSync('static/chat.js', 'utf8');
const settings = source.match(/function setupSettingsKeys\(\) \{[\s\S]*?\n\}/)?.[0];
const elements = new Map();
const socketMessages = [];
const toasts = [];
const socket = { readyState: 1, send: value => socketMessages.push(JSON.parse(value)) };
const document = {
    getElementById(id) {
        if (!elements.has(id)) {
            elements.set(id, {
                checked: false,
                addEventListener(event, handler) { this[event] = handler; },
            });
        }
        return elements.get(id);
    },
};
const context = { document, ws: socket, WebSocket: { OPEN: 1 }, showToast: message => toasts.push(message) };
vm.runInNewContext(settings + '\nsetupSettingsKeys();', context);
assert.deepEqual(socketMessages, [], 'mounting settings cannot enable the opt-in');
const toggle = document.getElementById('setting-prompt-include-trigger-text');
toggle.checked = true;
toggle.change();
assert.deepEqual(socketMessages, [{
    type: 'update_settings',
    data: { prompt_include_trigger_text: true },
}]);
socket.readyState = 3;
toggle.checked = false;
toggle.change();
assert.equal(toggle.checked, true);
assert.equal(socketMessages.length, 1);
assert.equal(toasts.length, 1);
