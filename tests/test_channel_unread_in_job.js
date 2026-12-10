const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
const extract = name => source.match(new RegExp('function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}'))?.[0];
const channelView = { hidden: true };
let sidebarRenders = 0;
const context = vm.createContext({
    activeChannel: 'general',
    channelUnread: {},
    unreadCount: 0,
    soundEnabled: true,
    username: 'user',
    document: {
        getElementById: () => channelView,
        querySelector: () => null,
        hasFocus: () => true,
    },
    timelineChannel: message => message.channel,
    timelineMessageIds: () => [800],
    timelineWindowAtLatest: () => false,
    cacheTimelineMessage() {},
    updateScrollAnchor() {},
    updateDocumentTitle() {},
    renderChannelSidebar() { sidebarRenders++; },
    playCrossChannelSound() {},
});
for (const name of ['isChannelTimelineVisible', 'appendMessage']) {
    const implementation = extract(name);
    if (implementation) vm.runInContext(implementation, context);
}

context.appendMessage({ id: 801, channel: 'general', sender: 'claude', type: 'chat' });
assert.equal(context.channelUnread.general, 1, 'the current channel gets a sidebar badge while a job is open');
assert.equal(context.unreadCount, 0, 'the hidden timeline does not also count the same message');
assert.equal(sidebarRenders, 1);

context.appendMessage({ id: 802, channel: 'general', sender: 'claude', type: 'join' });
context.appendMessage({ id: 803, channel: 'general', sender: 'claude', type: 'chat' }, { history: true });
assert.equal(context.channelUnread.general, 1, 'presence and history do not create a sidebar alert');

channelView.hidden = false;
context.appendMessage({ id: 804, channel: 'general', sender: 'claude', type: 'chat' });
assert.equal(context.channelUnread.general, 1);
assert.equal(context.unreadCount, 1, 'a visible, scrolled-up timeline keeps its own unread count');

context.appendMessage({ id: 805, channel: 'review', sender: 'claude', type: 'chat' });
assert.equal(context.channelUnread.review, 1, 'other channels keep their sidebar unread behavior');
