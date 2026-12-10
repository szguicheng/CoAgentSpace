const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
const escapeJsArg = source.match(/function escapeJsArg\(value\) \{[\s\S]*?\n\}/)?.[0];
const rememberMessageId = source.match(/function rememberMessageId\(msg\) \{[\s\S]*?\n\}/)?.[0];
const reconnectCursorQuery = source.match(/function reconnectCursorQuery\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(escapeJsArg, 'inline handler arguments have a safe encoder');
assert.ok(rememberMessageId, 'the reconnect cursor tracks received message IDs');
assert.ok(reconnectCursorQuery, 'the reconnect cursor is omitted until a message arrives');

const context = vm.createContext({
    lastReceivedMessageId: null,
    escapeHtml(value) {
        return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
});
vm.runInContext(escapeJsArg, context);
vm.runInContext(rememberMessageId, context);
vm.runInContext(reconnectCursorQuery, context);

const argument = `A 'quoted' name & <tag>\nnext`;
const encoded = context.escapeJsArg(argument);
assert.doesNotMatch(encoded, /"/);
const decoded = encoded
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
assert.equal(vm.runInNewContext(`(${decoded})`), argument);
assert.equal(context.reconnectCursorQuery(), '');
context.rememberMessageId({ id: 9 });
context.rememberMessageId({ id: 27 });
context.rememberMessageId({ id: 'not-an-id' });
context.rememberMessageId({ id: 12 });
assert.equal(context.lastReceivedMessageId, 27);
assert.equal(context.reconnectCursorQuery(), '&since_id=27');
context.lastReceivedMessageId = null;
context.rememberMessageId({ id: 0 });
assert.equal(context.reconnectCursorQuery(), '&since_id=0');

assert.match(source, /const since = reconnectCursorQuery\(\)/);
assert.match(source, /fetch\('\/api\/roles',\s*\{\s*headers:\s*\{\s*'X-Session-Token':\s*SESSION_TOKEN\s*\}\s*\}\)/);

// markdown.js colours @mentions only through this hook; without it nothing is highlighted.
assert.match(source, /window\.markdownMentionColor = /, 'chat.js supplies mention colours to markdown.js');

// Background tab: auto-scroll clears unreadCount, so the title must use the focus-based counter.
assert.match(source, /Math\.max\(unreadCount, awayUnread\)/);
assert.match(source, /addEventListener\('focus', \(\) => \{ awayUnread = 0;/);
