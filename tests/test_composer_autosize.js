const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
const html = fs.readFileSync('static/index.html', 'utf8');
const css = fs.readFileSync('static/style.css', 'utf8');
const maxHeight = source.match(/function _getMaxInputHeight\(\) \{[\s\S]*?\n\}/)?.[0];
const syncHeight = source.match(/function syncInputHeight\(input\) \{[\s\S]*?\n\}/)?.[0];
const setupInput = source.match(/function setupInput\(\) \{[\s\S]*?\n\}/)?.[0];

assert.ok(maxHeight, 'composer max height is calculated from the viewport');
assert.ok(syncHeight, 'composer height can be synchronized after content changes');
assert.ok(setupInput, 'composer listeners are registered during setup');
assert.match(html, /<textarea id="input"[\s\S]*?rows="1"/);
assert.doesNotMatch(html, /input-resize-grip/);
assert.doesNotMatch(css, /input-resize-grip/);
assert.doesNotMatch(source, /setupInputResizeGrip|_manualInputHeight/);
assert.match(css, /#input\s*\{[^}]*min-height:\s*40px;[^}]*max-height:\s*40vh;[^}]*overflow-y:\s*auto;/s);
assert.match(setupInput, /input\.addEventListener\('input', onInputChange\)/);
assert.match(setupInput, /window\.addEventListener\('resize',\s*\(\) => syncInputHeight\(input\)\)/);

const context = vm.createContext({
    window: { innerHeight: 800 },
    document: { getElementById: () => null },
});
vm.runInContext(maxHeight, context);
vm.runInContext(syncHeight, context);

const input = { value: 'long text', scrollHeight: 300, offsetHeight: 302, clientHeight: 300, style: {} };
assert.equal(context._getMaxInputHeight(), 320);
const emptyInput = {
    value: '',
    style: { height: '120px' },
    get scrollHeight() { throw new Error('empty composer should not measure wrapped placeholder'); },
};
context.syncInputHeight(emptyInput);
assert.equal(emptyInput.style.height, '', 'empty composer uses the native one-row height');

input.value = 'short message';
context.syncInputHeight(input);
assert.equal(input.style.height, '302px', 'short content includes the textarea border in its height');

input.scrollHeight = 500;
input.offsetHeight = 502;
input.clientHeight = 500;
context.syncInputHeight(input);
assert.equal(input.style.height, '320px', 'long content stops at 40 percent of the viewport');

context.window.innerHeight = 500;
input.scrollHeight = 500;
context.syncInputHeight(input);
assert.equal(input.style.height, '200px', 'the height limit follows viewport resizing');

context.window.CSS = { supports: (key, value) => key === 'field-sizing' && value === 'content' };
context.syncInputHeight({
    id: 'input', value: '你好',
    get offsetHeight() { throw new Error('native sizing must not force layout while typing'); },
});
assert.match(css, /#input:not\(:placeholder-shown\)\s*\{\s*field-sizing: content;/);
context.syncInputHeight(input);
assert.equal(input.style.height, '200px', 'other editors still use JS sizing');
