const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/rules-panel.js', 'utf8');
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
