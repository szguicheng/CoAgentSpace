const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
function extract(name, args) {
    return source.match(new RegExp(
        `function ${name}\\(${args}\\) \\{[\\s\\S]*?\\n\\}`,
    ))?.[0];
}

const updateIndicator = extract('updateNeedsInputIndicator', 'name, pill, needsInput');
const updateTitle = extract('updateDocumentTitle', '');
const requestPermission = extract('requestNeedsInputNotificationPermission', '');
const notify = extract('notifyNeedsInput', 'name');
assert.ok(updateIndicator && updateTitle && requestPermission && notify);

let notifications = 0;
const pill = {
    classList: { toggle(name, active) { this[name] = active; } },
    setAttribute() {},
};
const context = vm.createContext({
    Object,
    agentConfig: { codex: { label: 'Codex' } },
    needsInputByAgent: Object.create(null),
    notifyNeedsInput() { notifications++; },
    updateDocumentTitle() {},
});
vm.runInContext(updateIndicator, context);
context.updateNeedsInputIndicator('codex', pill, true);
context.updateNeedsInputIndicator('codex', pill, false);
context.updateNeedsInputIndicator('codex', pill, true);
context.updateNeedsInputIndicator('codex', pill, true);
assert.equal(notifications, 1, 'only a false-to-true transition notifies');
assert.equal(pill.classList['needs-input'], true);

const titleContext = vm.createContext({
    unreadCount: 2,
    awayUnread: 0,
    channelUnread: { general: 1 },
    documentTitle: 'agentchattr',
    document: { title: '' },
    needsInputByAgent: { codex: true },
    Object,
});
vm.runInContext(updateTitle, titleContext);
vm.runInContext('updateDocumentTitle()', titleContext);
assert.equal(titleContext.document.title, '⚠ (3) agentchattr', 'warning prefix keeps unread count');
titleContext.needsInputByAgent.codex = false;
vm.runInContext('updateDocumentTitle()', titleContext);
assert.equal(titleContext.document.title, '(3) agentchattr');

let permissionRequests = 0;
const saved = [];
Object.assign(context, {
    needsInputPermissionRequested: false,
    localStorage: { setItem(key, value) { saved.push([key, value]); } },
    window: { Notification: {
        permission: 'default',
        requestPermission() { permissionRequests++; },
    } },
});
vm.runInContext(requestPermission, context);
vm.runInContext('requestNeedsInputNotificationPermission()', context);
vm.runInContext('requestNeedsInputNotificationPermission()', context);
assert.equal(permissionRequests, 1, 'browser permission is requested at most once');
assert.deepEqual(saved, [['agentchattr-needs-input-notification-requested', '1']]);

let soundCalls = 0;
const shown = [];
class BrowserNotification {
    static permission = 'granted';
    constructor(message, options) { shown.push([message, options]); }
}
const notificationContext = vm.createContext({
    agentConfig: { codex: { label: 'Codex' } },
    document: { hidden: true },
    soundEnabled: true,
    window: { Notification: BrowserNotification },
    playNotificationSound() { soundCalls++; },
});
vm.runInContext(notify, notificationContext);
vm.runInContext("notifyNeedsInput('codex')", notificationContext);
notificationContext.document.hidden = false;
vm.runInContext("notifyNeedsInput('codex')", notificationContext);
assert.equal(soundCalls, 2, 'sound setting is used on each transition');
assert.equal(shown.length, 1, 'browser notifications are sent only while hidden');
assert.equal(shown[0][0], 'Codex is waiting for your input');

assert.match(source, /window\.openTerminalPanel\?\.\(name, needsInput \? \{ focus: true \} : undefined\)/);
