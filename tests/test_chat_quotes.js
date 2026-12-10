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

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const mentions = execFileSync(python, ['-c', [
    'import json, sys',
    'from router import Router',
    'print(json.dumps(Router(["codex", "claude"]).parse_mentions(sys.stdin.read())))',
].join('\n')], { input: actual, encoding: 'utf8' });
assert.deepEqual(JSON.parse(mentions), ['claude']);
