const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const context = vm.createContext({
    window: {},
    document: { addEventListener() {} },
    TextEncoder,
});
vm.runInContext(fs.readFileSync('static/terminal.js', 'utf8'), context);

const cases = [
    [{ key: 'ArrowUp' }, ['Up']],
    [{ key: 'ArrowDown' }, ['Down']],
    [{ key: 'ArrowLeft' }, ['Left']],
    [{ key: 'ArrowRight' }, ['Right']],
    [{ key: 'Enter' }, ['Enter']],
    [{ key: 'Escape' }, ['Escape']],
    [{ key: 'Tab' }, ['Tab']],
    [{ key: 'Tab', shiftKey: true }, ['BTab']],
    [{ key: 'Backspace' }, ['BSpace']],
    [{ key: ' ' }, ['Space']],
    [{ key: 'a' }, null],
    [{ key: 'a', ctrlKey: true }, ['C-a']],
    [{ key: 'z', ctrlKey: true }, null],
    [{ key: 'ArrowLeft', altKey: true }, ['M-Left']],
    [{ key: 'ArrowRight', metaKey: true }, ['C-e']],
    [{ key: 'ArrowUp', ctrlKey: true, shiftKey: true }, ['C-S-Up']],
    [{ key: 'Enter', shiftKey: true }, ['C-j']],
    [{ key: 'PageDown' }, ['NPage']],
    [{ key: 'F12' }, ['F12']],
    [{ key: '/' }, null],
    [{ key: 'λ' }, null],
];

for (const [event, expected] of cases) {
    assert.deepEqual(JSON.parse(JSON.stringify(context.terminalKeysForEvent(event))), expected);
}

assert.equal(context.terminalKeysForEvent({ key: 'c', ctrlKey: true }), null);
assert.equal(context.terminalKeysForEvent({ key: 'c', metaKey: true }), null);
assert.equal(context.terminalKeysForEvent({ key: 'x', altKey: true })[0], 'M-x');
assert.equal(context.terminalKeysForEvent({ key: 'Enter', isComposing: true }), null);
assert.equal(context.terminalPasteWithinLimit('x'.repeat(4096)), true);
assert.equal(context.terminalPasteWithinLimit('x'.repeat(4097)), false);
assert.equal(context.terminalPasteWithinLimit('界'.repeat(1365)), true);
assert.equal(context.terminalPasteWithinLimit('界'.repeat(1366)), false);

const sent = [];
const ime = { value: '', addEventListener() {}, focus() { context.document.activeElement = this; } };
const output = {};
const inputStatus = { textContent: '', classList: { toggle() {}, remove() {} } };
context.document.activeElement = ime;
context.document.getElementById = id => id === 'terminal-ime' ? ime : (id === 'terminal-output' ? output : inputStatus);
context.WebSocket = { OPEN: 1 };
let selectedText = '';
context.window.getSelection = () => ({ toString: () => selectedText });
let nextTimerId = 1;
const timers = new Map();
context.setTimeout = (callback, delay) => {
    const id = nextTimerId++;
    timers.set(id, { callback, delay });
    return id;
};
context.clearTimeout = id => timers.delete(id);
context.testSocket = {
    readyState: 1,
    send: value => sent.push(JSON.parse(value)),
    close() {},
};
vm.runInContext('terminalHasScreen = true; screenSocket = testSocket;', context);

let prevented = false;
let stopped = false;
context.handleTerminalKeydown({
    key: 'ArrowUp',
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
});
assert.deepEqual(sent.at(-1), { type: 'keys', keys: ['Up'] });
assert.equal(prevented, true);
assert.equal(stopped, true);

const countBeforeInterrupt = sent.length;
function pressCtrlC(repeat = false) {
    let didPrevent = false;
    context.handleTerminalKeydown({
        key: 'c',
        ctrlKey: true,
        repeat,
        preventDefault() { didPrevent = true; },
        stopPropagation() {},
    });
    return didPrevent;
}
assert.equal(pressCtrlC(), true);
assert.equal(sent.length, countBeforeInterrupt);
assert.equal(inputStatus.textContent, 'Press Ctrl+C again to interrupt');
assert.equal(pressCtrlC(true), true);
assert.equal(sent.length, countBeforeInterrupt);
assert.equal(pressCtrlC(), true);
assert.deepEqual(sent.at(-1), { type: 'keys', keys: ['C-c'] });

selectedText = 'copied terminal output';
let copyPrevented = false;
context.handleTerminalKeydown({
    key: 'c',
    ctrlKey: true,
    preventDefault() { copyPrevented = true; },
    stopPropagation() {},
});
assert.equal(copyPrevented, false);
selectedText = '';

assert.equal(pressCtrlC(), true);
const beforeSocketReplacement = sent.length;
context.closeScreenSocket();
context.testSocket = {
    readyState: 1,
    send: value => sent.push(JSON.parse(value)),
    close() {},
};
vm.runInContext('terminalHasScreen = true; screenSocket = testSocket;', context);
assert.equal(pressCtrlC(), true);
assert.equal(sent.length, beforeSocketReplacement);
assert.equal(inputStatus.textContent, 'Press Ctrl+C again to interrupt');

let pastePrevented = false;
context.handleTerminalPaste({
    clipboardData: { getData: () => 'pasted input' },
    preventDefault() { pastePrevented = true; },
    stopPropagation() {},
});
assert.equal(pastePrevented, true);
assert.deepEqual(sent.at(-1), { type: 'keys', keys: [{ text: 'pasted input' }] });

const countBeforeLargePaste = sent.length;
context.handleTerminalPaste({
    clipboardData: { getData: () => 'x'.repeat(4097) },
    preventDefault() {},
    stopPropagation() {},
});
assert.equal(sent.length, countBeforeLargePaste);
assert.equal(inputStatus.textContent, 'Paste limited to 4 KB');

const beforeImeText = sent.length;
ime.value = 'x';
context.handleTerminalInput({ data: 'x', isComposing: false });
assert.deepEqual(sent.at(-1), { type: 'keys', keys: [{ text: 'x' }] });
assert.equal(sent.length, beforeImeText + 1);
assert.equal(ime.value, '');

context.handleTerminalCompositionStart();
ime.value = 'n';
context.handleTerminalInput({ data: 'n', isComposing: true });
ime.value = 'ni';
context.handleTerminalInput({ data: 'i', isComposing: true });
assert.equal(sent.length, beforeImeText + 1);
ime.value = '你好';
context.handleTerminalCompositionEnd({ data: '你好' });
assert.deepEqual(sent.at(-1), { type: 'keys', keys: [{ text: '你好' }] });
const afterCompositionEnd = sent.length;
ime.value = '你好';
context.handleTerminalInput({ data: '你好', isComposing: false });
assert.equal(sent.length, afterCompositionEnd, 'the final non-composing input does not duplicate compositionend');
assert.equal(ime.value, '');

context.handleTerminalCompositionStart();
context.handleTerminalInput({ data: 'ni', isComposing: true });
context.closeScreenSocket();
vm.runInContext('terminalHasScreen = true; screenSocket = testSocket;', context);
const beforeStaleComposition = sent.length;
context.handleTerminalCompositionEnd({ data: '你好' });
context.handleTerminalInput({ data: '你好', isComposing: false });
assert.equal(sent.length, beforeStaleComposition, 'composition from the previous socket never reaches the new pane');

assert.equal(context.terminalWidthForColumns(80, 8, 32, 9), 681);
assert.equal(context.terminalWidthForColumns(1, 8, 32, 9), 49);
