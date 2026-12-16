const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('static/index.html', 'utf8');
const chat = fs.readFileSync('static/chat.js', 'utf8');
const css = fs.readFileSync('static/style.css', 'utf8');
const desktopCss = fs.readFileSync('static/desktop.css', 'utf8');

assert.match(html, /id="composer-box"/);
assert.match(html, /class="composer-recipient-label">To:/);
assert.match(html, /id="mention-input-hint">Click recipients or type @/);
assert.doesNotMatch(html, /id="sender-label"|class="input-hint"/);
assert.match(html, /id="composer-attachment-input"[^>]*type="file"[^>]*accept="image\/\*"[^>]*multiple/);
assert.match(html, /id="attachment-button"[^>]*>[\s\S]*?Attach/);
assert.match(html, /id="session-launch-btn"[^>]*>[\s\S]*?Session/);
assert.match(html, /id="mic"[^>]*>[\s\S]*?Voice/);
assert.match(html, /id="schedule-btn"[^>]*>[\s\S]*?Schedule/);
assert.match(css, /#composer-box\s*\{[^}]*border:\s*1px solid var\(--border\)/s);
assert.match(css, /#input-row\s*\{[^}]*flex-direction:\s*column/s);
assert.match(css, /\.mention-toggle\s*\{[^}]*border:\s*1px dashed/s);
assert.match(css, /\.mention-toggle\.active\s*\{[^}]*border:\s*1px solid/s);
assert.match(css, /#composer-toolbar\s*\{[^}]*flex-wrap:\s*wrap/s);
assert.doesNotMatch(desktopCss, /#input:placeholder-shown\s*\{[^}]*white-space:\s*nowrap/s);
assert.match(desktopCss, /#input::placeholder\s*\{[^}]*white-space:\s*nowrap/s);

const getPlaceholder = chat.match(/function getChannelComposerPlaceholder\(\) \{[\s\S]*?\n\}/)?.[0];
const updatePlaceholder = chat.match(/function updateChannelComposerPlaceholder\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(getPlaceholder && updatePlaceholder);
const input = {
    placeholder: '',
    classList: { contains() { return false; } },
    focus() {},
};
const context = vm.createContext({
    activeChannel: 'general',
    quotedSelections: [],
    window: { innerWidth: 1440 },
    document: { getElementById(id) { return id === 'input' ? input : null; } },
});
vm.runInContext(getPlaceholder, context);
vm.runInContext(updatePlaceholder, context);
assert.equal(context.getChannelComposerPlaceholder(), 'Message #general · @ mention, / command, Shift+Enter new line');
context.activeChannel = 'research';
context.updateChannelComposerPlaceholder();
assert.equal(input.placeholder, 'Message #research · @ mention, / command, Shift+Enter new line');
context.window.innerWidth = 420;
context.updateChannelComposerPlaceholder();
assert.equal(input.placeholder, 'Message #research · @ / · Shift+Enter');
context.quotedSelections.push({ id: 4 });
context.updateChannelComposerPlaceholder();
assert.equal(input.placeholder, 'Add a prompt (optional)');
context.quotedSelections.pop();
context.updateChannelComposerPlaceholder();
assert.equal(input.placeholder, 'Message #research · @ / · Shift+Enter');

const showHint = chat.match(/function showSlashHint\(text\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(showHint && /updateChannelComposerPlaceholder\(\)/.test(showHint), 'temporary slash hints return to the current channel placeholder');
input.classList.add = () => {};
input.classList.remove = () => {};
const hintContext = vm.createContext({
    document: { getElementById: () => input },
    setTimeout(callback) { callback(); },
    updateChannelComposerPlaceholder: context.updateChannelComposerPlaceholder,
});
vm.runInContext(showHint, hintContext);
hintContext.showSlashHint('Temporary hint');
assert.equal(input.placeholder, 'Message #research · @ / · Shift+Enter');

const handleFiles = chat.match(/function handleComposerFiles\(input\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(handleFiles, 'file picker forwards selected images through the existing image uploader');
(async () => {
    const uploaded = [];
    let sendStateUpdates = 0;
    const fileContext = vm.createContext({
        uploadImage(file) { uploaded.push(file); return Promise.resolve(); },
        updateSendButton() { sendStateUpdates++; },
    });
    vm.runInContext(handleFiles, fileContext);
    const selectedFiles = {
        value: 'selected',
        files: [{ type: 'image/png' }, { type: 'text/plain' }, { type: 'image/jpeg' }],
    };
    await fileContext.handleComposerFiles(selectedFiles);
    assert.deepEqual(uploaded, [selectedFiles.files[0], selectedFiles.files[2]]);
    assert.equal(selectedFiles.value, '');
    assert.equal(sendStateUpdates, 1);
})().catch(error => { console.error(error); process.exitCode = 1; });
