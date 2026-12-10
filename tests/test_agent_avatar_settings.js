const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
const helper = source.match(/function getRegisteredAvatarAgent\(wrap\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(helper, 'registered avatar lookup is present');

const context = vm.createContext({ agentConfig: {
    codex: { state: 'active', label: 'Codex' },
    'codex-1': { state: 'active', label: 'Codex 1' },
    'claude-2': { state: 'pending', label: 'Claude 2' },
} });
vm.runInContext(helper, context);

assert.equal(context.getRegisteredAvatarAgent({ dataset: { sender: 'codex-123' } }), null);
assert.equal(context.getRegisteredAvatarAgent({ dataset: { sender: 'claude-2' } }), null);
assert.equal(context.getRegisteredAvatarAgent({ dataset: { sender: 'codex-1' } }).name, 'codex-1');
