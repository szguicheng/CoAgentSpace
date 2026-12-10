const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/jobs.js', 'utf8');

function createContext(elements = {}) {
    const toasts = [];
    const window = {
        _messageRenderers: {},
        SESSION_TOKEN: 'session',
        activeChannel: 'general',
        username: 'user',
        showToast: (message, type) => toasts.push([message, type]),
        appendMessage() {},
    };
    const context = vm.createContext({
        window,
        document: {
            getElementById: id => elements[id] || null,
            querySelectorAll: () => [],
            querySelector: () => null,
        },
        Hub: { on() {} },
        Store: {},
        console: { error() {} },
        fetch: async () => ({ ok: false, status: 500 }),
        setTimeout,
        clearTimeout,
        requestAnimationFrame: callback => callback(),
    });
    vm.runInContext(source, context);
    return { context, window, toasts };
}

async function testStatusFailureLeavesJobUnchanged() {
    const { context, toasts } = createContext();
    context.updateJobToggles = () => {};
    context.renderJobsList = () => {};
    vm.runInContext('jobsData = [{id: 1, status: "open"}]; activeJobId = 1;', context);

    await context.toggleJobStatus('done');

    assert.equal(vm.runInContext('jobsData[0].status', context), 'open');
    assert.equal(toasts.at(-1)[1], 'error');
}

async function testCreateFailureKeepsForm() {
    const title = { value: 'New job', focus() {} };
    const body = { value: 'Description' };
    let removed = false;
    const form = {
        querySelector: selector => selector === '.job-create-title' ? title : body,
        remove() { removed = true; },
    };
    const { context, toasts } = createContext();

    await context.submitCreateJob({ closest: () => form });

    assert.equal(removed, false);
    assert.equal(toasts.at(-1)[1], 'error');
}

async function testConvertFailureKeepsDialogAndDraft() {
    const classes = new Set();
    const modal = {
        dataset: { rawText: 'Source message', sourceMsgId: '42' },
        querySelector: () => ({ value: 'codex' }),
        classList: { add: name => classes.add(name) },
    };
    const { context, window, toasts } = createContext({ 'convert-job-modal': modal });
    const messages = [];
    window.appendMessage = message => messages.push(message);

    await context._doConvertToJob();

    assert.equal(classes.has('hidden'), false);
    assert.deepEqual(messages, []);
    assert.equal(toasts.at(-1)[1], 'error');
}

async function testLateJobOpenCannotReplaceCurrentConversation() {
    const classList = () => ({
        add() {},
        remove() {},
        contains() { return false; },
    });
    const listView = { classList: classList() };
    const convView = { classList: classList(), querySelector: () => null };
    const title = { textContent: '', onclick: null };
    const inputClasses = new Set();
    const input = {
        value: '',
        placeholder: '',
        classList: {
            add: name => inputClasses.add(name),
            remove: name => inputClasses.delete(name),
            contains: name => inputClasses.has(name),
        },
        addEventListener() {},
        removeEventListener() {},
        focus() {},
    };
    const { context } = createContext({
        'jobs-list-view': listView,
        'jobs-conversation-view': convView,
        'jobs-conv-title': title,
        'jobs-conv-input-text': input,
    });
    vm.runInContext('jobsData = [{id: 1, title: "A", messages: []}, {id: 2, title: "B", messages: []}];', context);
    context.markJobRead = () => {};
    context.updateJobToggles = () => {};
    context.updateJobReplyTargetUI = () => {};
    context.resolveJobDefaultRecipient = (_job, messages) => messages[0].sender;

    const pending = {};
    context.loadJobMessages = jobId => new Promise(resolve => { pending[jobId] = resolve; });
    const first = context.openJobConversation(1);
    const second = context.openJobConversation(2);
    pending[2]([{ sender: 'gemini' }]);
    await second;
    pending[1]([{ sender: 'codex' }]);
    await first;

    assert.equal(vm.runInContext('activeJobId', context), 2);
    assert.equal(input.value, '@gemini start this job');
}

async function testLateMessageLoadCannotReplaceCurrentMessages() {
    const rendered = [];
    const container = {
        set innerHTML(_value) { rendered.length = 0; },
        scrollHeight: 20,
        scrollTop: 0,
    };
    const convView = { querySelector: () => null };
    const { context, window } = createContext({
        'jobs-conv-messages': container,
        'jobs-conversation-view': convView,
    });
    window.SESSION_TOKEN = 'session';
    context.appendJobMessage = message => rendered.push(message.id);
    vm.runInContext('activeJobId = 1; jobConversationRequest = 1;', context);

    const pending = {};
    context.fetch = url => new Promise(resolve => { pending[Number(url.match(/jobs\/(\d+)/)[1])] = resolve; });
    const first = context.loadJobMessages(1, 1);
    vm.runInContext('activeJobId = 2; jobConversationRequest = 2;', context);
    const second = context.loadJobMessages(2, 2);
    pending[2]({ ok: true, json: async () => [{ id: 2 }] });
    await second;
    pending[1]({ ok: true, json: async () => [{ id: 1 }] });
    await first;

    assert.deepEqual(rendered, [2]);
}

async function testActiveJobUpdateRefreshesHeaderAndStatus() {
    const title = { textContent: '', onclick: null };
    const panel = { classList: { contains: () => false } };
    const { context } = createContext({ 'jobs-conv-title': title, 'jobs-panel': panel });
    vm.runInContext('jobsData = [{id: 1, title: "Old", status: "open"}]; activeJobId = 1;', context);
    context.updateJobsBadge = () => {};
    let toggledStatus = null;
    context.updateJobToggles = status => { toggledStatus = status; };

    context.handleJobEvent('update', { id: 1, title: 'Updated', status: 'done' });

    assert.equal(title.textContent, 'Updated');
    assert.equal(toggledStatus, 'done');
    assert.equal(typeof title.onclick, 'function');
}

(async () => {
    await testStatusFailureLeavesJobUnchanged();
    await testCreateFailureKeepsForm();
    await testConvertFailureKeepsDialogAndDraft();
    await testLateJobOpenCannotReplaceCurrentConversation();
    await testLateMessageLoadCannotReplaceCurrentMessages();
    await testActiveJobUpdateRefreshesHeaderAndStatus();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
