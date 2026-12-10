const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/rules-panel.js', 'utf8');
const settingsCss = fs.readFileSync('static/settings.css', 'utf8');
const indexHtml = fs.readFileSync('static/index.html', 'utf8');
const takeRuleEditor = source.match(/function _takeEditingRuleCard\([\s\S]*?^\}/m)?.[0];
const restoreRuleEditor = source.match(/function _restoreEditingRuleFocus\([\s\S]*?^\}/m)?.[0];
assert.ok(takeRuleEditor, 'rule editor capture helper is present');
assert.ok(restoreRuleEditor, 'rule editor focus restore helper is present');

const selectionCalls = [];
const field = {
    selectionStart: 3,
    selectionEnd: 7,
    selectionDirection: 'backward',
    focus() { this.focused = true; },
    setSelectionRange(...selection) { selectionCalls.push(selection); },
};
const card = {
    isConnected: true,
    contains(element) { return element === field; },
    remove() { this.isConnected = false; },
};
const list = { querySelector: () => card };
const context = vm.createContext({ document: { activeElement: field } });
vm.runInContext(takeRuleEditor + '\n' + restoreRuleEditor, context);

const editor = context._takeEditingRuleCard(list);
assert.equal(editor.card, card);
assert.equal(editor.focused, field);
assert.equal(card.isConnected, false);

card.isConnected = true;
context._restoreEditingRuleFocus(editor);
assert.equal(field.focused, true);
assert.deepEqual(selectionCalls, [[3, 7, 'backward']]);

function createPanelContext(card) {
    const toasts = [];
    const sent = [];
    const window = {
        activeChannel: 'general',
        username: 'user',
        rules: [{ id: 1, text: 'Original rule', author: 'reviewer' }],
        showToast: (message, type) => toasts.push([message, type]),
        ws: {
            readyState: 0,
            send: message => sent.push(message),
        },
    };
    const context = vm.createContext({
        window,
        WebSocket: { OPEN: 1 },
        document: {
            activeElement: card?.field || null,
            getElementById() { return { hidden: false }; },
            querySelector: () => card || null,
        },
        console: { error() {} },
    });
    vm.runInContext(source, context);
    return { context, window, toasts, sent };
}

function testDisconnectedCreateKeepsRuleDraft() {
    const field = { value: 'Keep this rule', selectionStart: 5, selectionEnd: 9 };
    let removed = false;
    const form = { querySelector: () => field, remove: () => { removed = true; } };
    const { context, toasts, sent } = createPanelContext();

    context.submitCreateRule({ closest: () => form });

    assert.equal(removed, false);
    assert.deepEqual([field.value, field.selectionStart, field.selectionEnd], ['Keep this rule', 5, 9]);
    assert.equal(sent.length, 0);
    assert.equal(toasts.at(-1)[1], 'error');
}

function testDisconnectedEditAndDeleteKeepEditorState() {
    const field = { value: 'Unsent edit', selectionStart: 2, selectionEnd: 7 };
    const card = {
        querySelector: selector => selector === '.rule-edit-field' ? field : null,
    };
    const { context, toasts, sent } = createPanelContext(card);

    context.saveRuleEdit(1);
    context.deleteRule(1);

    assert.equal(sent.length, 0);
    assert.equal(toasts.length, 2);
    assert.equal(field.value, 'Unsent edit');
    assert.equal(field.selectionStart, 2);
    assert.equal(field.selectionEnd, 7);
}

function testOpenSocketSendsActionAndSendErrorIsReported() {
    const { context, window, toasts, sent } = createPanelContext();
    window.ws.readyState = 1;

    assert.equal(context._sendRuleAction({ type: 'rule_activate', id: 1 }), true);
    assert.deepEqual(JSON.parse(sent[0]), { type: 'rule_activate', id: 1 });

    window.ws.send = () => { throw new Error('closed during send'); };
    assert.equal(context._sendRuleAction({ type: 'rule_edit', id: 1, text: 'Draft' }), false);
    assert.equal(toasts.at(-1)[1], 'error');
}

testDisconnectedCreateKeepsRuleDraft();
testDisconnectedEditAndDeleteKeepEditorState();
testOpenSocketSendsActionAndSendErrorIsReported();

function testRejectingRuleInJobViewDoesNotPrefillHiddenChannelComposer() {
    const input = {
        value: '',
        focus() { this.focused = true; },
        dispatchEvent() { this.changed = true; },
    };
    const channelView = { hidden: true };
    const context = vm.createContext({
        window: {
            username: 'user',
            rules: [{ id: 1, text: 'Original rule', author: 'reviewer' }],
            ws: { readyState: 1, send() {} },
        },
        WebSocket: { OPEN: 1 },
        document: {
            getElementById: id => id === 'channel-view' ? channelView : (id === 'input' ? input : null),
        },
        Event: class {},
        console: { error() {} },
    });
    vm.runInContext(source, context);

    assert.equal(context.deleteRule(1), true);
    assert.equal(input.value, '');
    assert.equal(input.focused, undefined);
    assert.equal(input.changed, undefined);
}

function testSettingsDialogStylesAndGeneralFields() {
    assert.match(settingsCss, /#settings-dialog\s*\{[^}]*margin:\s*auto/s);
    assert.match(settingsCss, /#setting-rules-refresh\s*\{[^}]*width:\s*(?:18|19|20)\dpx/s);
    assert.doesNotMatch(indexHtml, /<div class="settings-divider"><\/div>/);
}

testRejectingRuleInJobViewDoesNotPrefillHiddenChannelComposer();
testSettingsDialogStylesAndGeneralFields();

function testSettingsTabSelectionAndRuleReadState() {
    const sections = ['general', 'rules', 'data'].map(name => ({
        dataset: { settingsSection: name },
        hidden: true,
    }));
    let document;
    const tabs = ['general', 'rules', 'data'].map(name => {
        const handlers = {};
        return {
            dataset: { settingsTab: name },
            attrs: {},
            classList: { toggle() {} },
            setAttribute(name, value) { this.attrs[name] = value; },
            addEventListener(name, handler) { handlers[name] = handler; },
            focus() { this.focusCalls = (this.focusCalls || 0) + 1; this.focused = true; document.activeElement = this; },
            isConnected: true,
        };
    });
    const dialogHandlers = {};
    const tablistHandlers = {};
    const tablist = { addEventListener(name, handler) { tablistHandlers[name] = handler; } };
    const badge = {
        textContent: '',
        hidden: true,
        classList: { toggle(_, hidden) { badge.hidden = hidden; } },
    };
    const dialog = {
        open: false,
        showModal() { this.open = true; },
        close() { this.open = false; dialogHandlers.close?.(); },
        querySelectorAll(selector) {
            return selector === '[data-settings-tab]' ? tabs
                : selector === '[data-settings-section]' ? sections : [];
        },
        addEventListener(name, handler) { dialogHandlers[name] = handler; },
        querySelector(selector) {
            const tab = selector.match(/^\[data-settings-tab="([^"]+)"\]$/);
            if (tab) return tabs.find(item => item.dataset.settingsTab === tab[1]);
            const section = selector.match(/^\[data-settings-section="([^"]+)"\]$/);
            if (section) return sections.find(item => item.dataset.settingsSection === section[1]);
            if (selector === '[role="tablist"]') return tablist;
            return undefined;
        },
    };
    const elements = new Map([['settings-dialog', dialog], ['settings-toggle', tabs[0]], ['rules-badge', badge]]);
    document = {
        activeElement: tabs[0],
        getElementById: id => elements.get(id),
        querySelectorAll: selector => selector === '[data-settings-section]' ? sections : [],
    };
    const window = { rules: [
        { id: 4, status: 'draft' },
        { id: 5, status: 'active' },
    ] };
    const context = vm.createContext({ window, document });
    vm.runInContext(source, context);
    window.RulesPanel.init();
    let renders = 0;
    let badgeUpdates = 0;
    context.renderRulesPanel = () => { renders++; };
    const updateBadge = context.updateRulesBadge;
    context.updateRulesBadge = () => { badgeUpdates++; updateBadge(); };

    context.updateRulesBadge();
    assert.equal(badge.textContent, 1);
    assert.equal(badge.hidden, false);
    assert.deepEqual(Array.from(vm.runInContext('[..._seenRuleIds]', context)), []);
    dialog.open = true;
    context.updateRulesBadge();
    assert.deepEqual(Array.from(vm.runInContext('[..._seenRuleIds]', context)), []);
    dialog.open = false;

    context.openSettings('rules', tabs[2]);
    assert.equal(dialog.open, true);
    assert.equal(tabs[1].attrs['aria-selected'], 'true');
    assert.equal(tabs[1].tabIndex, 0);
    assert.equal(sections[1].hidden, false);
    assert.equal(tabs[1].focused, true);
    assert.deepEqual(Array.from(vm.runInContext('[..._seenRuleIds]', context)), [4]);
    assert.equal(badge.hidden, true);
    assert.equal(renders, 1);
    assert.equal(badgeUpdates, 3);

    context.openSettings('data');
    assert.equal(sections[1].hidden, true);
    assert.equal(sections[2].hidden, false);
    assert.equal(tabs[2].attrs['aria-selected'], 'true');
    assert.equal(renders, 1, 'switching away from Rules does not rerender it');
    const focusBeforeClose = tabs[2].focusCalls;
    context.closeSettings();
    assert.equal(dialog.open, false);
    assert.equal(tabs[2].focusCalls, focusBeforeClose + 1, 'closing returns focus to the original caller');

    context.toggleSettings();
    assert.equal(dialog.open, true);
    let prevented = false;
    tablistHandlers.keydown({ key: 'ArrowRight', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(document.activeElement, tabs[1]);
    assert.equal(sections[1].hidden, false);
    context.toggleSettings();
    assert.equal(dialog.open, false);
    context.openSettings('general', tabs[0]);
    dialogHandlers.click({ target: dialog });
    assert.equal(dialog.open, false, 'clicking the backdrop closes the dialog');
}

testSettingsTabSelectionAndRuleReadState();
