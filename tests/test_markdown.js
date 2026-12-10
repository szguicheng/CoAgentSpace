const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.existsSync('static/markdown.js')
    ? fs.readFileSync('static/markdown.js', 'utf8')
    : '';
assert.match(source, /window\.renderMarkdown\s*=/, 'Markdown renderer is exported');

const options = [];
const sanitized = [];
const context = vm.createContext({
    window: {
        marked: {
            Renderer: class {},
            setOptions(value) { options.push(value); },
            parse(value) {
                assert.equal(value, '**Useful update**');
                return '<p><strong>Useful update</strong></p>';
            },
        },
        DOMPurify: {
            sanitize(value) {
                sanitized.push(value);
                return value;
            },
        },
    },
});
vm.runInContext(source, context);

assert.equal(context.window.renderMarkdown('**Useful update**'), '<p><strong>Useful update</strong></p>');
assert.equal(options[0].breaks, true);
assert.equal(options[0].gfm, true);
assert.equal(options[0].renderer.html({ text: '<status>' }), '&lt;status&gt;');
assert.deepEqual(sanitized, ['<p><strong>Useful update</strong></p>']);

const fallbackContext = vm.createContext({ window: {} });
vm.runInContext(source, fallbackContext);
assert.equal(
    fallbackContext.window.renderMarkdown('Line one & notes\nC:/Users/me/plan.md\nLine <two>'),
    'Line one &amp; notes<br>C:/Users/me/plan.md<br>Line &lt;two&gt;',
);
assert.equal(
    fallbackContext.window.styleMarkdownHashtags('<span>already safe</span>'),
    '<span>already safe</span>',
);

for (const window of [
    { marked: { setOptions() {}, parse() { return '<p>unused</p>'; } } },
    { DOMPurify: { sanitize(value) { return value; } } },
]) {
    const missingLibraryContext = vm.createContext({ window });
    vm.runInContext(source, missingLibraryContext);
    assert.equal(missingLibraryContext.window.renderMarkdown('Plain & simple'), 'Plain &amp; simple');
}
