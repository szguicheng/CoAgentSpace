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

async function testJobViewsUseTheCentralWorkspace() {
    const classes = new Set(['hidden']);
    const conversation = {
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
        },
        querySelector: () => null,
    };
    const title = { textContent: '', onclick: null };
    const select = { value: '', addEventListener() {} };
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
    const { context, window } = createContext({
        'jobs-conversation-view': conversation,
        'jobs-conv-title': title,
        'jobs-status-select': select,
        'jobs-conv-input-text': input,
    });
    window.agentConfig = {};
    vm.runInContext('jobsData = [{id: 7, title: "Review", status: "done", messages: []}];', context);
    const views = [];
    window.showWorkspaceView = (...args) => {
        views.push(args);
        if (args[0] === 'job') classes.delete('hidden');
        else classes.add('hidden');
    };
    context.markJobRead = () => {};
    context.updateJobReplyTargetUI = () => {};
    context.loadJobMessages = async () => [];

    await context.openJobConversation(7);
    assert.equal(conversation.classList.contains('hidden'), false);
    assert.equal(select.value, 'done');
    assert.deepEqual(views, [['job']]);

    context.leaveJobConversation(false);
    assert.equal(conversation.classList.contains('hidden'), true);
    assert.deepEqual(views, [['job'], ['channel', false]]);

    await context.openJobConversation(7);
    context.leaveJobConversation();
    assert.deepEqual(views, [['job'], ['channel', false], ['job'], ['channel', true]]);
}

function testJobListKeepsClosedJobsBehindAnExpandableCount() {
    const list = { innerHTML: '', querySelector: () => null };
    const { context, window } = createContext({ 'jobs-list': list });
    window.escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    vm.runInContext('jobsData = [\n' +
        '{id: 1, title: "Fix a test", status: "open", messages: []},\n' +
        '{id: 2, title: "Build a panel", status: "done", messages: []},\n' +
        '{id: 3, title: "Old task", status: "archived", messages: []}\n' +
        '];', context);

    context.renderJobsList();
    assert.match(list.innerHTML, /To Do/);
    assert.match(list.innerHTML, /Fix a test/);
    assert.match(list.innerHTML, /Active/);
    assert.match(list.innerHTML, /Build a panel/);
    assert.match(list.innerHTML, /View 1 closed task/);
    assert.doesNotMatch(list.innerHTML, /Old task/);

    context.toggleClosedJobs();
    assert.match(list.innerHTML, /Old task/);

    vm.runInContext('jobsData = [{id: 4, title: "Only task", status: "open", messages: []}];', context);
    context.renderJobsList();
    assert.match(list.innerHTML, /To Do/);
    assert.doesNotMatch(list.innerHTML, /Active|closed task/);

    vm.runInContext('jobsData = [{id: 5, title: "Only archived task", status: "archived", messages: []}];', context);
    context.renderJobsList();
    assert.doesNotMatch(list.innerHTML, /To Do|Active/);
    assert.match(list.innerHTML, /View 1 closed task/);

    vm.runInContext('jobsData = [];', context);
    context.renderJobsList();
    assert.match(list.innerHTML, /^<button class="sb-ghost-card"[^>]*onclick="showCreateJob\(\)">/);
    assert.match(list.innerHTML, />New job<\/span>/);
    assert.doesNotMatch(list.innerHTML, /sb-ghost-meta|Create your first job/);
    assert.doesNotMatch(list.innerHTML, /jobs-section|To Do|Active/);
    const ghostStyle = fs.readFileSync('static/jobs.css', 'utf8').match(/\.sb-ghost-card\s*\{[^}]*\}/)?.[0];
    assert.ok(ghostStyle);
    assert.doesNotMatch(ghostStyle, /opacity:/, 'the empty-state action remains fully visible');
}

async function testBreadcrumbUsesEscapedJobIdAndUnhidesAfterJobsLoad() {
    let markup = '';
    const classes = new Set();
    const breadcrumb = {
        style: { display: '' },
        dataset: {},
        classList: { add(name) { classes.add(name); } },
        set innerHTML(value) { markup = value; },
        querySelector(selector) {
            if (selector !== '.job-breadcrumb-link') return null;
            const onclick = markup.match(/onclick="([^"]+)"/)?.[1]?.replace(/&quot;/g, '"');
            return { getAttribute(name) { return name === 'onclick' ? onclick : null; } };
        },
    };
    const { context, window } = createContext();
    window.escapeHtml = value => String(value).replace(/</g, '&lt;');
    window.escapeJsArg = value => '&quot;' + JSON.stringify(String(value)).slice(1, -1) + '&quot;';
    vm.runInContext('jobsData = [];', context);
    window._messageRenderers.job_created(breadcrumb, {
        text: 'Job created: Check the dashboard',
        metadata: { job_id: 42 },
    });
    assert.equal(breadcrumb.dataset.hiddenReason, 'no-job-data');
    assert.match(markup, /openJobFromBreadcrumb\(&quot;42&quot;\)/);

    let openedJobId = null;
    context.openJobConversation = async id => { openedJobId = id; };
    vm.runInContext('jobsData = [{id: 42}];', context);
    const onclick = markup.match(/onclick="([^"]+)"/)[1].replace(/&quot;/g, '"');
    await vm.runInContext(onclick, context);
    assert.equal(openedJobId, 42, 'the quoted HTML argument resolves to the numeric job ID');

    context.document.querySelectorAll = selector =>
        selector === '.job-breadcrumb[data-hidden-reason="no-job-data"]' ? [breadcrumb] : [];
    context._unhideResolvedBreadcrumbs();
    assert.equal(breadcrumb.style.display, '');
    assert.equal(breadcrumb.dataset.hiddenReason, undefined);
}

function testBreadcrumbUsesEscapedIdForDeleteMatching() {
    const { context } = createContext();
    let removed = false;
    const link = { getAttribute: () => 'openJobFromBreadcrumb("42")' };
    const breadcrumb = {
        querySelector: () => link,
        closest: () => null,
        remove() { removed = true; },
    };
    context.document.querySelectorAll = selector => selector === '.job-breadcrumb' ? [breadcrumb] : [];
    context.updateJobsBadge = () => {};
    context.renderJobsList = () => {};
    vm.runInContext('jobsData = [{id: 42}]; activeJobId = null;', context);
    context.handleJobEvent('delete', { id: 42 });
    assert.equal(removed, true, 'job deletion recognizes the encoded breadcrumb ID');
}

function testJobMessagesAppendWhileTheCentralThreadIsOpen() {
    const classes = new Set();
    const conversation = {
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
        },
    };
    const list = { innerHTML: '', querySelector: () => null };
    const { context, window } = createContext({
        'jobs-conversation-view': conversation,
        'jobs-list': list,
    });
    window.agentConfig = {};
    window.escapeHtml = value => String(value);
    window.username = 'user';
    const appended = [];
    context.appendJobMessage = message => appended.push(message.id);
    context.markJobRead = () => {};
    context.updateJobReplyTargetUI = () => {};
    vm.runInContext('jobsData = [{id: 4, title: "Thread", status: "done", messages: []}]; jobUnread = {4: 0}; activeJobId = 4;', context);

    context.handleJobEvent('message', {
        job_id: 4,
        message: { id: 91, sender: 'claude', type: 'chat', text: 'Hello' },
    });

    assert.deepEqual(appended, [91]);
    assert.equal(vm.runInContext('jobUnread[4]', context), 0);
}

async function testClosingAJobUpdatesItsStatusWithoutLeavingTheThread() {
    const select = { value: 'done' };
    const { context, window } = createContext({ 'jobs-status-select': select });
    vm.runInContext('jobsData = [{id: 5, title: "Thread", status: "done"}]; activeJobId = 5;', context);
    let request = null;
    context.fetch = async (url, options) => {
        request = { url, options };
        return { ok: true };
    };

    await context.toggleJobStatus('archived');

    assert.equal(vm.runInContext('jobsData[0].status', context), 'archived');
    assert.equal(vm.runInContext('activeJobId', context), 5);
    assert.equal(select.value, 'archived');
    assert.match(request.url, /\/api\/jobs\/5$/);
    assert.equal(JSON.parse(request.options.body).status, 'archived');
}

(async () => {
    await testStatusFailureLeavesJobUnchanged();
    await testCreateFailureKeepsForm();
    await testConvertFailureKeepsDialogAndDraft();
    await testLateJobOpenCannotReplaceCurrentConversation();
    await testLateMessageLoadCannotReplaceCurrentMessages();
    await testActiveJobUpdateRefreshesHeaderAndStatus();
    await testJobViewsUseTheCentralWorkspace();
    testJobListKeepsClosedJobsBehindAnExpandableCount();
    await testBreadcrumbUsesEscapedJobIdAndUnhidesAfterJobsLoad();
    testBreadcrumbUsesEscapedIdForDeleteMatching();
    testJobMessagesAppendWhileTheCentralThreadIsOpen();
    await testClosingAJobUpdatesItsStatusWithoutLeavingTheThread();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
