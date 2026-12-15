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
assert.match(scrollToBottom, /renderTimelineWindow\(activeChannel, latestStart\)/);

const finishReplay = source.match(/function finishHistoryReplay\(\) \{[\s\S]*?\n\}/)[0];
for (const atBottom of [true, false]) {
    const steps = [];
    const replay = vm.createContext({
        historyReplayComplete: false, lastReceivedMessageId: atBottom ? null : 80,
        replayMessages: [], replayDeletedIds: new Set(), replayEdits: new Map(),
        activeChannel: 'general', autoScroll: atBottom, reconnectWasAtBottom: atBottom,
        document: { querySelector: () => !atBottom, getElementById: () => null },
        timelineDomLimit: 32, timelineMessageIds: () => [80, 81],
        isChannelTimelineVisible: () => true,
        renderTimelineWindow: () => steps.push('render'),
        scrollToBottom: instant => steps.push(instant ? 'instant' : 'smooth'),
        updateScrollAnchor() {}, updateDocumentTitle() {},
    });
    vm.runInContext(finishReplay, replay);
    replay.finishHistoryReplay();
    assert.deepEqual(steps, atBottom ? ['render', 'instant'] : [],
        'history opens at the tail synchronously and reconnect preserves a reader’s position');
}

const wheel = source.slice(source.indexOf('let timelineWheelFrame'), source.indexOf('function hasNestedTimelineScrollArea'));
let frame;
const scroll = vm.createContext({
    requestAnimationFrame(step) { frame = step; return 1; },
    cancelAnimationFrame() { frame = null; },
});
vm.runInContext(wheel, scroll);
const pane = {
    scrollTop: 500, scrollHeight: 800, clientHeight: 300,
    scrollTo({top}) { this.scrollTop = Math.round(top); },
};
assert.equal(scroll.animateTimelineWheel(pane, 120), false, 'no animation beyond the bottom');
scroll.animateTimelineWheel(pane, -120);
frame(16);
assert.ok(pane.scrollTop < 500 && pane.scrollTop > 380, 'wheel movement is eased');
scroll.animateTimelineWheel(pane, -120);
for (let now = 32; frame && now < 1000; now += 16) frame(now);
assert.equal(pane.scrollTop, 260, 'rapid wheel steps accumulate');
assert.equal(frame, null);
scroll.animateTimelineWheel(pane, 100);
scroll.stopTimelineWheelScroll();
assert.equal(frame, null, 'manual interruption cancels momentum');
