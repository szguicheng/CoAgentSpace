const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

test('only the current recipient can populate a slash draft', async () => {
    const source = fs.readFileSync('static/chat.js', 'utf8');
    const element = () => ({
        classList: { add() {}, remove() {} }, children: [], focus() {},
        append(child) { this.children.push(child); }, replaceChildren() { this.children = []; },
        setAttribute() {}, insertAdjacentHTML() {},
    });
    const menu = element(), input = element(), requests = [];
    const context = vm.createContext({
        document: { createElement: element, getElementById: id => id === 'input' ? input : menu },
        agentConfig: { a: { base: 'codex' }, b: { base: 'antigravity' } },
        activeMentions: new Set(['a']), SESSION_TOKEN: 'test',
        fetch: () => new Promise(resolve => requests.push(items => resolve({ ok: true, json: () => items }))),
        syncInputHeight() {}, updateSendButton() {}, escapeHtml: s => s,
    });
    vm.runInContext(source.slice(source.indexOf('const SLASH_COMMANDS'), source.indexOf('// --- Mention autocomplete')), context);
    const rows = () => vm.runInContext('slashMatches', context);
    input.value = '/test';
    context.refreshSlashMenu();
    context.activeMentions = new Set(['b']);
    context.refreshSlashMenu();
    requests[1]([{ kind: 'MCP', name: 'test-server' }]);
    requests[0]([{ kind: 'Skill', name: 'test-skill' }]);
    await new Promise(setImmediate);
    assert.equal(rows()[0].name, 'test-server');
    menu.children.at(-1).onclick();
    assert.equal(input.value, 'Use MCP server `test-server` — ');

    context.activeMentions.clear();
    input.value = '@a /test';
    context.refreshSlashMenu();
    requests[2]([{ kind: 'Skill', name: 'test-skill' }]);
    await new Promise(setImmediate);
    context.selectSlashCommand(rows()[0]);
    assert.equal(input.value, '@a Use skill `$test-skill` — ');
    context.activeMentions = new Set(['a', 'b']);
    input.value = '/';
    context.refreshSlashMenu();
    assert.ok(rows().some(item => item.cmd === '/clear'));
    assert.ok(rows().every(item => !item.kind));
    assert.equal(requests.length, 3);
});
