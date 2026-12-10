const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/terminal.js', 'utf8');
const timers = new Map();
let nextTimerId = 1;
const context = {
    window: {},
    document: { addEventListener() {} },
    setTimeout(callback, delay) {
        const id = nextTimerId++;
        timers.set(id, { callback, delay });
        return id;
    },
    clearTimeout(id) {
        timers.delete(id);
    },
};
vm.runInNewContext(source, context);

const segments = JSON.parse(JSON.stringify(context.terminalSegments(
    'plain \x1b[31;1mred <tag>\x1b[0m reset \x1b[38;2;1;2;3mtruecolor\x1b[0m\x1b]0;ignored title\x07',
)));
assert.deepEqual(segments, [
    { text: 'plain ', color: '', background: '', bold: false, dim: false, underline: false },
    { text: 'red <tag>', color: '#e06c75', background: '', bold: true, dim: false, underline: false },
    { text: ' reset ', color: '', background: '', bold: false, dim: false, underline: false },
    { text: 'truecolor', color: 'rgb(1,2,3)', background: '', bold: false, dim: false, underline: false },
]);

const scrollBehaviors = [];
const timeline = {
    style: { scrollBehavior: '' },
    scrollHeight: 900,
    set scrollTop(value) {
        scrollBehaviors.push([this.style.scrollBehavior, value]);
    },
};
const scrollToBottom = fs.readFileSync('static/chat.js', 'utf8').match(
    /function scrollToBottom\(instant = false\) \{[\s\S]+?\n\}/,
)[0];
const scrollContext = {
    document: { getElementById: () => timeline, querySelectorAll: () => [] },
    activeChannel: 'general',
    timelineMessageIds: () => [],
    unreadCount: 2,
    updateDocumentTitle() {},
    updateScrollAnchor() {},
};
vm.runInNewContext(scrollToBottom, scrollContext);
scrollContext.scrollToBottom(true);
scrollContext.scrollToBottom();
assert.deepEqual(scrollBehaviors, [['auto', 900], ['', 900]]);

const sockets = [];
context.location = { protocol: 'http:', host: '127.0.0.1:8300' };
context.window.__SESSION_TOKEN__ = 'session';
context.window.agentConfig = { 'codex-1': {}, 'codex-2': {} };
context.WebSocket = class {
    constructor(url) { this.url = url; sockets.push(this); }
    close() { this.closed = true; }
};
const status = { textContent: '' };
context.document.getElementById = id => {
    if (id === 'terminal-status') return status;
    if (id === 'terminal-output') return { replaceChildren() {}, scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
    return { classList: { contains: () => false, toggle() {} } };
};
context.selectTerminalAgent('codex-1');
context.selectTerminalAgent('codex-2');
assert.equal(sockets[0].closed, true);
assert.match(sockets[1].url, /\/ws\/agent\/codex-2\/screen\?token=session$/);
sockets[0].onmessage({ data: '{"type":"unavailable"}' });
assert.equal(status.textContent, 'Connecting');
const reconnectCount = sockets.length;
sockets[1].onclose({ code: 1006 });
const reconnect = [...timers.entries()].find(([, timer]) => timer.delay === 2000);
assert.ok(reconnect, 'an interrupted terminal stream retries after two seconds');
timers.delete(reconnect[0]);
reconnect[1].callback();
assert.equal(sockets.length, reconnectCount + 1);
assert.match(sockets.at(-1).url, /\/ws\/agent\/codex-2\/screen\?token=session$/);
sockets.at(-1).onclose({ code: 1006 });
const staleReconnect = [...timers.entries()].find(([, timer]) => timer.delay === 2000);
assert.ok(staleReconnect);
context.closeScreenSocket();
assert.ok(!timers.has(staleReconnect[0]), 'closing the panel cancels pending retries');
