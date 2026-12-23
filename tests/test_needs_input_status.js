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
const getPillStatus = extract('getAgentPillStatus', 'pill');
const updateAgentPill = extract('updateAgentPill', 'name, pill');
const openAgentTerminal = extract('openAgentTerminalFromPill', 'name, pill');
const updateTitle = extract('updateDocumentTitle', '');
const requestPermission = extract('requestNeedsInputNotificationPermission', '');
const notify = extract('notifyNeedsInput', 'name');
assert.ok(updateIndicator && updateTitle && requestPermission && notify);
assert.ok(getPillStatus && updateAgentPill && openAgentTerminal);

let notifications = 0;
const pill = {
    classList: { toggle(name, active) { this[name] = active; } },
    setAttribute() {},
};
const context = vm.createContext({
    Object,
    agentConfig: { codex: { label: 'Codex' } },
    needsInputByAgent: Object.create(null),
    updateAgentPill() {},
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

const classes = new Set();
const elements = Object.fromEntries(['status-label', 'status-role', 'status-text'].map(className => [
    className,
    { textContent: '', hidden: false },
]));
const agentPill = {
    classList: {
        contains(name) { return classes.has(name); },
        toggle(name, active) { active ? classes.add(name) : classes.delete(name); },
        add(...names) { names.forEach(name => classes.add(name)); },
        remove(...names) { names.forEach(name => classes.delete(name)); },
    },
    querySelector(selector) { return elements[selector.slice(1)]; },
    setAttribute(name, value) { this[name] = value; },
    dataset: {},
    style: { setProperty() {} },
};
const agentContext = vm.createContext({
    agentConfig: { codex: { label: 'Codex' } },
    _agentRoles: { codex: 'Reviewer' },
});
vm.runInContext(getPillStatus, agentContext);
vm.runInContext(updateAgentPill, agentContext);
vm.runInContext(openAgentTerminal, agentContext);
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-label'].textContent, 'Codex');
assert.equal(elements['status-role'].textContent, 'Reviewer');
assert.equal(elements['status-role'].hidden, false);
assert.equal(elements['status-text'].textContent, 'Offline');
assert.match(agentPill['aria-label'], /Reviewer.*Offline/);
classes.add('available');
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-text'].textContent, 'Ready');
classes.add('background-task');
agentPill.dataset.backgroundTask = 'uv run mh run --all';
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-text'].textContent, 'Background');
assert.match(agentPill.title, /Background.*uv run mh run --all/);
classes.delete('background-task');
agentPill.dataset.backgroundTask = '';
classes.add('working');
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-text'].textContent, 'Working');
classes.delete('working');
classes.add('needs-input');
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-text'].textContent, 'Waiting for you');
agentContext.agentConfig.codex.label = 'Code';
agentContext._agentRoles.codex = '';
classes.delete('needs-input');
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-label'].textContent, 'Code');
assert.equal(elements['status-role'].hidden, true);
assert.equal(elements['status-text'].textContent, 'Ready');

agentContext.agentConfig.codex.models = ['gpt-5.6-terra'];
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-role'].hidden, true);
assert.doesNotMatch(agentPill.title, /Default/);
agentContext.agentConfig.codex.default_model = 'gpt-5.6-terra';
agentContext.agentConfig.codex.default_effort = 'high';
agentContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-role'].textContent, 'gpt-5.6-terra · high');
assert.equal(elements['status-role'].hidden, false);
assert.equal(classes.has('has-model-state'), true);
assert.match(agentPill.title, /gpt-5\.6-terra · high/);

agentContext.agentConfig.antigravity = {
    label: 'Antigravity', base: 'antigravity', current_model: 'gemini-4-carbon-high',
    models: ['gemini-4-carbon-high'], current_effort: 'high',
    model_options: { 'gemini-4-carbon-high': { display_name: 'Gemini 4 Carbon (High)', efforts: [] } },
};
agentContext.updateAgentPill('antigravity', agentPill);
assert.equal(elements['status-role'].textContent, 'Gemini 4 Carbon (High)');
assert.match(agentPill.title, /Model: Gemini 4 Carbon \(High\)/);

const updateStatus = extract('updateStatus', 'data');
const statusContext = vm.createContext({
    setTitleActivity() {},
    needsInputByAgent: {},
    colorOverrides: {},
    _agentRoles: {},
    _syncBubbleRolePills() {},
    document: { getElementById: () => agentPill },
    updateNeedsInputIndicator(name, target, waiting) {
        target.classList.toggle('needs-input', waiting);
    },
    updateAgentPill: agentContext.updateAgentPill,
    window: { refreshTerminalAgents() {} },
});
vm.runInContext(updateStatus, statusContext);
statusContext.updateStatus({
    codex: { available: true, busy: false, needs_input: false, error: true, error_hint: 'connection lost' },
});
assert.equal(classes.has('has-error'), true);
assert.equal(agentPill.dataset.errorHint, 'connection lost');
statusContext.updateAgentPill('codex', agentPill);
assert.equal(elements['status-text'].textContent, 'Error');
assert.match(agentPill.title, /Error.*connection lost/);
statusContext.updateStatus({
    codex: { available: false, busy: false, needs_input: false, error: true, error_hint: 'connection lost' },
});
assert.equal(classes.has('offline'), true);
assert.equal(classes.has('has-error'), false, 'offline pills keep their offline state');
classes.add('pending');
statusContext.updateStatus({
    codex: { available: true, busy: false, needs_input: false, error: true, error_hint: 'connection lost' },
});
assert.equal(classes.has('pending'), true);
assert.equal(classes.has('has-error'), false, 'pending pills keep their pending state');
classes.delete('pending');
classes.add('available');
const styles = fs.readFileSync('static/style.css', 'utf8');
assert.match(styles, /\.status-pill\.working \.status-dot \{ animation: working-dot-blink/);
assert.match(styles, /prefers-reduced-motion: reduce[\s\S]*?\.status-pill\.working \.status-dot \{ animation: none; \}/);
assert.match(styles, /\.status-pill\.has-error \.status-dot \{ background: var\(--warning\); \}/);
classes.delete('has-error');
agentPill.dataset.errorHint = '';

const toggled = [];
let permission = 0;
Object.assign(agentContext, {
    window: { toggleAgentTerminal(name, options) { toggled.push([name, options]); } },
    requestNeedsInputNotificationPermission() { permission++; },
});
classes.add('offline');
agentContext.openAgentTerminalFromPill('codex', agentPill);
assert.deepEqual(toggled, [], 'offline agent pills do not open a terminal');
classes.delete('offline');
agentContext.openAgentTerminalFromPill('codex', agentPill);
assert.deepEqual(toggled, [['codex', undefined]]);
classes.add('needs-input');
agentContext.openAgentTerminalFromPill('codex', agentPill);
assert.equal(toggled.at(-1)[0], 'codex');
assert.equal(toggled.at(-1)[1].focus, true);
assert.equal(permission, 1);
classes.add('pending');
agentContext.openAgentTerminalFromPill('codex', agentPill);
assert.equal(toggled.length, 2, 'pending agent pills do not open a terminal');

let tick = null;
const titleContext = vm.createContext({
    ...statusContext,
    updateAgentPill() {},
    notifyNeedsInput() {},
    titleActivityMark: '',
    titleActivityTimer: null,
    reducedTitleMotion: { matches: false },
    setInterval(callback) {
        assert.equal(tick, null, 'only one animation per room');
        tick = callback;
        return 1;
    },
    clearInterval() { tick = null; },
    unreadCount: 2,
    awayUnread: 0,
    channelUnread: { general: 1 },
    documentTitle: 'CoAgentSpace',
    document: { title: '', getElementById: () => agentPill },
    needsInputByAgent: { codex: true },
    Object,
});
vm.runInContext(updateTitle, titleContext);
vm.runInContext(updateIndicator, titleContext);
vm.runInContext(extract('setTitleActivity', 'active'), titleContext);
vm.runInContext(updateStatus, titleContext);
vm.runInContext('updateDocumentTitle()', titleContext);
assert.equal(titleContext.document.title, '⚠ (3) CoAgentSpace', 'warning prefix keeps unread count');
titleContext.needsInputByAgent.codex = false;
vm.runInContext('updateDocumentTitle()', titleContext);
assert.equal(titleContext.document.title, '(3) CoAgentSpace');

classes.clear();
const working = { available: true, busy: true };
const ready = { available: true, busy: false };
titleContext.updateStatus({ codex: working, claude: ready, paused: false });
assert.equal(titleContext.document.title, '(3) CoAgentSpace ●');
tick();
const waiting = { ...working, needs_input: true };
titleContext.updateStatus({ codex: waiting, claude: { ...ready, background_task: 'tests' } });
assert.equal(titleContext.document.title, '⚠ (3) CoAgentSpace ○');
tick();
assert.equal(titleContext.document.title, '⚠ (3) CoAgentSpace ●');
titleContext.updateStatus({ codex: waiting, claude: ready });
assert.equal(tick, null);
assert.equal(titleContext.document.title, '⚠ (3) CoAgentSpace');
titleContext.reducedTitleMotion.matches = true;
titleContext.updateStatus({ codex: waiting, claude: working });
assert.equal(tick, null);
assert.equal(titleContext.document.title, '⚠ (3) CoAgentSpace ●');
titleContext.updateStatus({});
assert.equal(titleContext.document.title, '(3) CoAgentSpace');

titleContext.desktopChannelUnread = {general: 1, design: 3};
titleContext.updateDocumentTitle();
assert.equal(titleContext.document.title, '(4) CoAgentSpace');
titleContext.desktopChannelUnread = {};
titleContext.updateDocumentTitle();
assert.equal(titleContext.document.title, 'CoAgentSpace');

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
assert.deepEqual(saved, [['coagentspace-needs-input-notification-requested', '1']]);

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

notificationContext.window.desktopChannelUnread = {};
notificationContext.document.hidden = true;
vm.runInContext("notifyNeedsInput('codex')", notificationContext);
assert.equal(soundCalls, 2, 'desktop agent states stay silent');
assert.equal(shown.length, 1, 'desktop agent states never trigger browser banners');

assert.match(source, /window\.toggleAgentTerminal\?\.\(name, needsInput \? \{ focus: true \} : undefined\)/);
assert.match(source, /'<span class="status-role" hidden><\/span><span class="status-text"><\/span>'/);

const pillColors = [];
const colorContext = vm.createContext({
    setTitleActivity() {},
    needsInputByAgent: {},
    colorOverrides: { antigravity: '#c799ff' },
    document: {
        getElementById: () => ({
            classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
            dataset: {},
            style: { setProperty(name, value) { pillColors.push([name, value]); } },
        }),
    },
    window: {},
    updateNeedsInputIndicator() {},
});
vm.runInContext(extract('updateStatus', 'data'), colorContext);
colorContext.updateStatus({ antigravity: { available: true, color: '#6ea8ff' } });
assert.deepEqual(pillColors.at(-1), ['--agent-color', '#c799ff'],
    'agent status broadcasts preserve a locally chosen pill color');
delete colorContext.colorOverrides.antigravity;
colorContext.updateStatus({ antigravity: { available: true, color: '#6ea8ff' } });
assert.deepEqual(pillColors.at(-1), ['--agent-color', '#6ea8ff'],
    'an agent with no local override uses its configured color');

// Sample clockwise along the top, right turn, bottom and seam, including the trailing side.
const trail = vm.runInNewContext('(' + extract('trailPoint', 'distance, straight, radius') + ')');
const half = 150 + Math.PI * 13;
for (let i = 0; i < 200; i++) {
    const d = i * half / 100;
    const [x, y] = trail(d, 150, 13);
    const [tx, ty] = trail(d - 1, 150, 13);
    assert.ok(Math.abs(Math.hypot(x - tx, y - ty) - 1) < .001);
    assert.ok((x - 75) * (y - ty) - y * (x - tx) > 0);
}

// buildStatusPills preserves cached online/working state across registry rebuilds.
{
    const builtPills = [];
    const makeEl = () => {
        const cls = new Set();
        return {
            className: '',
            innerHTML: '',
            dataset: {},
            style: { setProperty() {} },
            classList: {
                add(...names) { names.forEach(n => cls.add(n)); },
                remove(...names) { names.forEach(n => cls.delete(n)); },
                toggle(n, active) { active ? cls.add(n) : cls.delete(n); },
                contains(n) { return cls.has(n); },
            },
            setAttribute() {},
            addEventListener() {},
            appendChild() {},
            querySelector() { return null; },
        };
    };
    const rebuildContext = vm.createContext({
        globalThis: {
            _lastAgentStatus: {
                antigravity: { available: true, busy: true, background_task: 'running build' },
                codex: { available: false },
            },
        },
        agentConfig: {
            antigravity: { label: 'Antigravity', base: 'antigravity', state: 'active' },
            codex: { label: 'Codex', base: 'codex', state: 'active' },
        },
        needsInputByAgent: {},
        colorOverrides: {},
        isDesktopRoom: () => false,
        updateAgentPill() {},
        enableDragScroll() {},
        document: {
            getElementById: () => ({
                innerHTML: '',
                append(el) { builtPills.push(el); },
                appendChild(el) { builtPills.push(el); },
            }),
            createElement: makeEl,
        },
    });
    vm.runInContext(extract('buildStatusPills', ''), rebuildContext);
    rebuildContext.buildStatusPills();
    assert.equal(builtPills[0].classList.contains('working'), true, 'working state survives pill rebuild');
    assert.equal(builtPills[0].classList.contains('offline'), false);
    assert.equal(builtPills[0].dataset.backgroundTask, 'running build');
    assert.equal(builtPills[1].classList.contains('offline'), true);
}

// recolorMessages updates colors in-place without re-running Markdown for standard agents.
{
    let renderCalls = 0;
    const mentionColors = [];
    const mentionEl = {
        textContent: '@codex',
        style: { setProperty(k, v) { mentionColors.push([k, v]); } },
    };
    const msgEl = {
        dataset: { rawText: '@codex please check' },
        querySelector(sel) {
            if (sel === '.msg-sender') return { textContent: 'user', style: { setProperty() {} } };
            if (sel === '.chat-bubble') return { style: { setProperty() {} } };
            if (sel === '.avatar') return { style: {} };
            if (sel === '.msg-text') return {
                innerHTML: '',
                querySelectorAll(s) { return s === '.mention' ? [mentionEl] : []; },
            };
            return null;
        },
    };
    const recolorContext = vm.createContext({
        baseColors: { codex: { color: '#10a37f' } },
        agentConfig: { codex: { label: 'Codex' } },
        getColor: () => '#10a37f',
        addCodeCopyButtons() {},
        window: {
            markdownMentionColor: name => name === 'codex' ? '#00ffaa' : null,
            renderMarkdown() { renderCalls++; return ''; },
            styleMarkdownHashtags: html => html,
        },
        document: {
            querySelectorAll(sel) { return sel === '.message[data-id]' ? [msgEl] : []; },
        },
    });
    vm.runInContext(extract('recolorMessages', ''), recolorContext);
    recolorContext.recolorMessages();
    assert.equal(renderCalls, 0, 'standard agents do not trigger Markdown re-render');
    assert.deepEqual(mentionColors, [['--sender-color', '#00ffaa']]);
}
