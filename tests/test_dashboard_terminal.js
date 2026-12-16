const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/terminal.js', 'utf8');
const timers = new Map();
let nextTimerId = 1;
const context = {
    window: {
        innerWidth: 1440,
        matchMedia: () => ({ matches: false }),
        localStorage: {
            getItem() { return null; },
            setItem() {},
        },
    },
    document: { addEventListener() {}, querySelectorAll() { return []; } },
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
    scrollHeight: 900, clientHeight: 200, scrollTop: 50,
    scrollTo({behavior, top}) { scrollBehaviors.push([behavior, top]); },
};
const scrollToBottom = fs.readFileSync('static/chat.js', 'utf8').match(
    /function scrollToBottom\(instant = false\) \{[\s\S]+?\n\}/,
)[0];
const scrollContext = {
    document: { getElementById: () => timeline, querySelectorAll: () => [] },
    isDesktopRoom: () => true,
    timelineReducedMotion: { matches: false },
    stopTimelineWheelScroll() {},
    animateTimelineWheel(el, delta) { scrollBehaviors.push(['smooth', el.scrollTop + delta]); },
    activeChannel: 'general',
    timelineMessageIds: () => [],
    unreadCount: 2,
    updateDocumentTitle() {},
    updateScrollAnchor() {},
};
vm.runInNewContext(scrollToBottom, scrollContext);
scrollContext.scrollToBottom(true);
scrollContext.scrollToBottom();
assert.deepEqual(scrollBehaviors, [['instant', 700], ['smooth', 700]]);
scrollContext.timelineReducedMotion.matches = true;
scrollContext.scrollToBottom();
assert.deepEqual(scrollBehaviors.at(-1), ['instant', 700], 'reduce motion skips smooth follow');

const sockets = [];
context.location = { protocol: 'http:', host: '127.0.0.1:8300' };
context.window.__SESSION_TOKEN__ = 'session';
context.window.agentConfig = { 'codex-1': {}, 'codex-2': {} };
context.WebSocket = class {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
};
function makeElement(id, initial = []) {
    const classes = new Set(initial);
    const attributes = {};
    return {
        id,
        value: '',
        textContent: '',
        style: {
            values: {},
            setProperty(name, value) { this.values[name] = value; },
            getPropertyValue(name) { return this.values[name] || ''; },
        },
        dataset: {},
        classList: {
            contains(name) { return classes.has(name); },
            add(name) { classes.add(name); },
            remove(name) { classes.delete(name); },
            toggle(name, force) {
                if (force === undefined) force = !classes.has(name);
                if (force) classes.add(name);
                else classes.delete(name);
                return force;
            },
        },
        setAttribute(name, value) { attributes[name] = value; },
        getAttribute(name) { return attributes[name]; },
        replaceChildren() {},
        appendChild() {},
        focus() { context.document.activeElement = this; },
        scrollHeight: 120,
        scrollTop: 0,
        clientHeight: 100,
        clientWidth: 300,
        attributes,
    };
}

const terminalStatus = makeElement('terminal-status');
const terminalPanel = makeElement('terminal-panel', ['hidden']);
const terminalName = makeElement('terminal-agent-name');
const terminalOutput = makeElement('terminal-output');
const terminalIme = makeElement('terminal-ime');
const terminalBottom = makeElement('terminal-bottom', ['hidden']);
const appShell = makeElement('app');
terminalPanel.contains = element => element === terminalOutput || element === terminalIme;
const dot = { dataset: {} };
context.document.getElementById = id => ({
    'terminal-status': terminalStatus,
    'terminal-agent-name': terminalName,
    'terminal-agent-dot': dot,
    'app': appShell,
    'terminal-grip': { getBoundingClientRect: () => ({ width: 8 }), setAttribute() {} },
    'terminal-panel': terminalPanel,
    'terminal-bottom': terminalBottom,
    'terminal-output': terminalOutput,
    'terminal-ime': terminalIme,
}[id] || (id.startsWith('status-') ? makeElement(id) : null));
context.document.createElement = tag => tag === 'canvas'
    ? { getContext: () => ({ font: '', measureText: () => ({ width: 8 }) }) }
    : makeElement(tag);
context.document.createDocumentFragment = () => ({ appendChild() {} });
context.getComputedStyle = () => ({
    font: '12px monospace',
    paddingLeft: '14px',
    paddingRight: '16px',
    paddingTop: '14px',
    paddingBottom: '14px',
    lineHeight: '18px',
    borderLeftWidth: '1px',
});
context.selectTerminalAgent('codex-1');
context.selectTerminalAgent('codex-2');
assert.equal(sockets[0].closed, true);
assert.match(sockets[1].url, /\/ws\/agent\/codex-2\/screen\?token=session$/);
sockets[1].onopen();
assert.deepEqual(sockets[1].sent, [], 'wait for the first frame before resizing tmux');
terminalOutput.clientWidth = 670;
terminalOutput.clientHeight = 928;
sockets[1].onmessage({ data: JSON.stringify({ type: 'screen', data: 'ready', cols: 80, rows: 24 }) });
assert.equal(appShell.style.getPropertyValue('--terminal-pane-width'), '679px',
    'use the initial tmux columns before measuring the settled pane');
assert.deepEqual(sockets[1].sent, []);
terminalPanel.classList.remove('hidden');
function settleLayout() {
    for (const [id, timer] of [...timers]) {
        if (timer.delay !== 220) continue;
        timers.delete(id);
        timer.callback();
    }
}
settleLayout();
assert.deepEqual(sockets[1].sent, [{ type: 'resize', cols: 80, rows: 50 }],
    'opening without a saved width fills the available height');

sockets[0].onmessage({ data: '{"type":"unavailable"}' });
assert.equal(terminalStatus.textContent, 'Live');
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

const agentPills = ['codex-1', 'codex-2', 'offline'].map(name =>
    makeElement('status-' + name, name === 'offline' ? ['offline'] : []));
const elements = {
    'terminal-panel': terminalPanel,
    'terminal-agent-name': terminalName,
    'terminal-output': terminalOutput,
    'terminal-ime': terminalIme,
    app: appShell,
    'terminal-bottom': terminalBottom,
    'terminal-status': terminalStatus,
    'terminal-agent-name': terminalName,
    ...Object.fromEntries(agentPills.map(pill => [pill.id, pill])),
};
context.window.agentConfig = {
    'codex-1': { label: 'Codex 1' },
    'codex-2': { label: 'Codex 2' },
    offline: { label: 'Offline' },
};
context.document.getElementById = id => elements[id] || null;
context.document.querySelectorAll = selector =>
    selector === '#agent-status .status-pill' ? agentPills : [];
context.window.setSidePanelOpen = (id, open) => {
    assert.equal(id, 'terminal-panel');
    terminalPanel.classList.toggle('hidden', !open);
};

const toggleSocketsStart = sockets.length;
context.toggleAgentTerminal('codex-1');
assert.equal(terminalPanel.classList.contains('hidden'), false);
assert.equal(context.document.activeElement, terminalIme);
assert.equal(terminalName.textContent, 'Codex 1');
assert.equal(agentPills[0].classList.contains('terminal-active'), true);
assert.equal(agentPills[0].getAttribute('aria-expanded'), 'true');

context.toggleAgentTerminal('codex-1');
assert.equal(terminalPanel.classList.contains('hidden'), true);
assert.equal(agentPills[0].classList.contains('terminal-active'), false);
assert.equal(agentPills[0].getAttribute('aria-expanded'), 'false');
assert.equal(context.document.activeElement, agentPills[0], 'closing returns focus to the selected agent');
assert.equal(sockets[toggleSocketsStart].closed, true);

context.toggleAgentTerminal('codex-1');
const firstAgentSocket = sockets.at(-1);
context.toggleAgentTerminal('codex-2');
assert.equal(firstAgentSocket.closed, true);
assert.equal(terminalPanel.classList.contains('hidden'), false);
assert.equal(terminalName.textContent, 'Codex 2');
assert.equal(agentPills[0].classList.contains('terminal-active'), false);
assert.equal(agentPills[1].classList.contains('terminal-active'), true);

agentPills[1] = makeElement('status-codex-2');
context.refreshTerminalAgents();
assert.equal(agentPills[1].classList.contains('terminal-active'), true,
    'refreshing status pills restores the active terminal indicator');

const socketCount = sockets.length;
context.toggleAgentTerminal('offline');
assert.equal(sockets.length, socketCount, 'offline agents do not open terminals');
assert.equal(terminalName.textContent, 'Codex 2');

// A deliberately saved pane width wins on reopening when tmux has reverted
// to the dimensions of another attached client.
context.closeTerminalPanel();
vm.runInNewContext('terminalWidthPreferenceSaved = true;', context);
appShell.style.setProperty('--terminal-pane-width', '839px');
terminalOutput.clientWidth = 830;
terminalOutput.clientHeight = 650;
context.toggleAgentTerminal('codex-1');
const savedWidthSocket = sockets.at(-1);
const frame = { data: JSON.stringify({ type: 'screen', data: 'fresh screen', cols: 80, rows: 24 }) };
const timersBeforeFrame = new Set(timers.keys());
savedWidthSocket.onmessage(frame);
savedWidthSocket.onmessage(frame);
const initialSync = [...timers.entries()].filter(([id]) => !timersBeforeFrame.has(id));
assert.equal(initialSync.length, 1, 'multiple frames schedule just one saved-width sync');
settleLayout();
assert.deepEqual(savedWidthSocket.sent, [{ type: 'resize', cols: 100, rows: 34 }]);
savedWidthSocket.onmessage({ data: JSON.stringify({ type: 'screen', data: 'resized', cols: 100, rows: 34 }) });
settleLayout();
assert.deepEqual(savedWidthSocket.sent, [{ type: 'resize', cols: 100, rows: 34 }],
    'subsequent frames cannot send another initial resize');

terminalOutput.clientHeight = 928;
context.scheduleTerminalFit();
context.scheduleTerminalFit();
settleLayout();
assert.deepEqual(savedWidthSocket.sent.at(-1), { type: 'resize', cols: 100, rows: 50 });
context.scheduleTerminalFit();
settleLayout();
assert.equal(savedWidthSocket.sent.length, 2, 'unchanged geometry sends no duplicate resize');
terminalOutput.clientHeight = 460;
context.scheduleTerminalFit();
context.toggleAgentTerminal('codex-2');
settleLayout();
assert.equal(savedWidthSocket.sent.length, 2);
assert.deepEqual(sockets.at(-1).sent, [], 'a pending resize cannot leak to the next agent');

const openStreams = sockets.length;
context.window.setTerminalSuspended(true);
assert.equal(sockets.at(-1).closed, true, 'background tabs release their terminal feed');
context.refreshTerminalAgents();
assert.equal(sockets.length, openStreams);
context.window.setTerminalSuspended(false);
context.window.setTerminalSuspended(false);
assert.equal(sockets.length, openStreams + 1, 'returning to a tab reconnects exactly once');
assert.match(sockets.at(-1).url, /\/ws\/agent\/codex-2\/screen/);

const wheelSocket = sockets.at(-1);
terminalIme.focus();
terminalOutput.scrollLeft = 0;
terminalOutput.getBoundingClientRect = () => ({ left: 0, bottom: 460 });
const wheel = {
    currentTarget: terminalOutput, clientX: 30, clientY: 430, deltaX: 0, deltaY: -6,
    preventDefault() {}, timeStamp: 1000,
};
wheelSocket.onmessage(frame);
context.handleTerminalWheel(wheel);
assert.deepEqual(wheelSocket.sent, []);
wheelSocket.onmessage({data: JSON.stringify({type:'screen', data:'', cols:80, rows:24, mouse:true})});
context.handleTerminalWheel({...wheel, shiftKey:true, deltaY:90});
for (let i = 0; i < 3; i++) context.handleTerminalWheel({...wheel, timeStamp:1000 + i * 8});
assert.deepEqual(wheelSocket.sent, [{type:'wheel', x:3, y:24, steps:-1}]);
