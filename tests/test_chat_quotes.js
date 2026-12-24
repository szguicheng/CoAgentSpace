const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/chat.js', 'utf8');
const context = {};
const formatter = source.match(/function withMessageQuotes\(text, quotes\) \{[\s\S]*?\n\}/);
assert.ok(formatter, 'the composer formats selected text');
vm.runInNewContext(formatter[0], context);

const actual = context.withMessageQuotes('@claude Compare these.', [
    { id: 7, sender: 'user', text: '@codex wrote this\r\n\r\nsecond line' },
    { id: 12, sender: 'QA @codex', text: 'first\u2028@codex is quoted' },
]);
assert.equal(actual, [
    '> @codex wrote this\n> \n> second line\n\n— #7 user',
    '> first\n> @codex is quoted\n\n— #12 QA \\@codex',
    '@claude Compare these.',
].join('\n\n'));
assert.equal(context.withMessageQuotes('plain draft', []), 'plain draft');

const notes = [
    { id: 7, sender: 'user', text: '@codex first', comment: '  @claude check\nthis  ' },
    { id: 7, sender: 'user', text: 'second', comment: 'keep this' },
    { id: 9, sender: 'claude', text: 'third', comment: '' },
];
const annotated = context.withMessageQuotes('', notes);
assert.equal(annotated, [
    '> @codex first\n\n— #7 user\n\n@claude check\nthis',
    '> second\n\n— #7 user\n\nkeep this',
    '> third\n\n— #9 claude',
].join('\n\n'));
assert.equal(context.withMessageQuotes('Overall request', notes), annotated + '\n\n---\n\nOverall request');

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const router = [
    'import json, sys',
    'from router import Router',
    'print(json.dumps(Router(["codex", "claude"]).parse_mentions(sys.stdin.read())))',
].join('\n');
for (const input of [actual, annotated]) {
    const mentions = execFileSync(python, ['-c', router], { input, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(mentions), ['claude']);
}

const sent = [];
const jumps = [];
const draft = { value: '', focus() {} };
Object.assign(context, {
    quotedSelections: [...notes], pendingAttachments: [], uploadsInFlight: 0, activeMentions: new Set(['codex']),
    username: 'user', activeChannel: 'general', replyingTo: { id: 3 }, slashMenuVisible: false,
    document: { getElementById: () => draft },
    ws: { readyState: 0, send: raw => sent.push(JSON.parse(raw)) }, WebSocket: { OPEN: 1 },
    showToast() {}, syncInputHeight() {}, clearAttachments() {}, cancelReply() {},
    renderQuotePreviews() {}, updateSendButton() {},
    scrollToBottom(instant) { jumps.push(instant); },
});
vm.runInNewContext(source.match(/function sendMessage\(\) \{[\s\S]*?\n\}/)[0], context);
context.sendMessage();
assert.equal(sent.length, 0);
assert.deepEqual(context.quotedSelections, notes, 'offline comments stay editable');
context.ws.readyState = 1;
context.uploadsInFlight = 1;
context.sendMessage();
assert.equal(sent.length, 0, 'pressing Enter while attaching an image keeps the whole draft');
assert.deepEqual(jumps, [], 'offline and pending uploads leave the reading position alone');
context.uploadsInFlight = 0;
context.sendMessage();
assert.equal(sent[0].text, annotated + '\n\n---\n\n@codex');
assert.equal(sent[0].reply_to, 3);
assert.deepEqual(jumps, [true], 'sending while reading history returns to the latest messages');
assert.equal(context.quotedSelections.length, 0);
context.sendMessage();
assert.equal(sent.length, 1, 'cleared drafts cannot be submitted twice');
let asked = false;
context.window = { confirmClearChat: () => { asked = true; } };
draft.value = '/clear';
context.sendMessage();
assert.equal(asked, true);
assert.equal(sent.length, 1, 'desktop /clear waits for explicit confirmation');
assert.equal(draft.value, '/clear');

const field = {};
const editor = {
    querySelector: selector => selector === 'textarea' ? field : {},
    offsetWidth: 352, offsetHeight: 210, style: {}, showModal() {},
    close(value) { this.returnValue = value; this.onclose(); },
};
Object.assign(context, {
    window: { innerWidth: 900, innerHeight: 600, addEventListener() {}, removeEventListener() {} },
    document: { getElementById: id => id === 'quote-editor' ? editor : {} },
    Range: class {}, CSS: {}, isImeComposing: e => e.isComposing,
});
vm.runInNewContext(source.match(/function openQuoteEditor\(quote, anchor\) \{[\s\S]*?\n\}/)[0], context);
const anchor = { getBoundingClientRect: () => ({ left: 120, right: 250, top: 80, bottom: 100 }) };
context.openQuoteEditor(notes[0], anchor);
assert.equal(editor.style.left, '260px');
field.value = 'discard';
editor.close('cancel');
context.openQuoteEditor(notes[1], anchor);
assert.equal(field.value, '');
assert.equal(context.quotedSelections.length, 0);
field.value = 'new comment';
editor.onkeydown({ key: 'Enter', metaKey: true, preventDefault() {} });
assert.equal(context.quotedSelections[0].comment, 'new comment');
assert.equal(sent.length, 1, 'confirming a comment adds to draft without sending');
