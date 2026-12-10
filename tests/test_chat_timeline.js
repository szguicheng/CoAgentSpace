const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
const windowAtLatest = source.match(
    /function timelineWindowAtLatest\(channel, latestId\) \{[\s\S]*?\n\}/,
)?.[0];
const scrollToBottom = source.match(
    /function scrollToBottom\(instant = false\) \{[\s\S]*?\n\}/,
)?.[0];
assert.ok(windowAtLatest, 'a timeline window reports whether it reaches the channel tail');
assert.ok(scrollToBottom, 'scroll-to-bottom restores the latest timeline window');

let visibleMessages = [];
const context = vm.createContext({
    Number,
    document: {
        querySelectorAll: () => visibleMessages,
    },
});
vm.runInContext(windowAtLatest, context);

const message = (id, channel = 'general') => ({ dataset: { id: String(id), channel } });
visibleMessages = [];
assert.equal(context.timelineWindowAtLatest('general', null), true);

visibleMessages = [message(80), message(81), message(82)];
assert.equal(context.timelineWindowAtLatest('general', 82), true);
assert.equal(context.timelineWindowAtLatest('general', 120), false);
assert.equal(context.timelineWindowAtLatest('research', 82), true);

assert.match(source, /if \(!appendToCurrentWindow && !detached && !replace\)/);
assert.match(scrollToBottom, /renderTimelineWindow\(activeChannel, latestStart, false\)/);
