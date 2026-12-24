const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('desktop/ui/main.js', 'utf8');
const storage = new Map();
const context = vm.createContext({
    snapshot: { projects: ['a', 'closed', 'b', 'c'].map(id => ({ id, running: true })) },
    current: 'b', restartingId: '', closedTabs: new Set(['closed']), tabOrder: [],
    localStorage: { setItem: (key, value) => storage.set(key, value) },
    renderTabs() {},
});
for (const name of ['orderedProjects', 'visibleProjects', 'moveTab', 'tabActivity']) {
    vm.runInContext(source.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}'))[0], context);
}
const activity = (...states) => context.tabActivity({running:true, agents:states.map(state => ({state}))});
assert.equal(activity(), '');
assert.equal(activity('ready', 'offline', 'waiting', 'error'), '');
assert.equal(activity('error', 'working'), 'working');
assert.equal(activity('waiting', 'background'), 'background');
assert.equal(activity('background', 'working'), 'working', 'foreground work takes priority');
assert.equal(context.tabActivity({running:false, agents:[{state:'working'}]}), '');

const order = () => Array.from(context.visibleProjects(), p => p.id);
context.moveTab('a', 2);
assert.deepEqual(order(), ['b', 'c', 'a']);
assert.equal(context.current, 'b');
context.moveTab('c', 0);
context.tabOrder = JSON.parse(storage.get('workspace-tab-order'));
context.snapshot.projects.reverse();
assert.deepEqual(order(), ['c', 'b', 'a'], 'the saved order survives inventory refreshes');
context.closedTabs.clear();
context.snapshot.projects.unshift({ id: 'new', running: true });
assert.deepEqual(order(), ['closed', 'c', 'b', 'a', 'new']);

const sounds = [];
let now = 12000;
Object.assign(context, {
    Date: {now: () => now},
    post: (frame, message) => sounds.push([frame, message.sender]),
});
context.snapshot.alerts = true;
vm.runInContext(source.slice(source.indexOf('let lastChime'), source.indexOf("window.addEventListener('message',event")), context);
const chime = (id, time = now) => context.playRoomSound(id, {sender:'codex', channel:'general', time});
chime('a');
chime('b');
now += 10001;
chime('a', 12000);
context.snapshot.alerts = false;
chime('a');
context.snapshot.alerts = true;
chime('b');
assert.deepEqual(sounds, [['a', 'codex'], ['b', 'codex']], 'muted, queued and duplicate alerts stay silent');

const frames = new Map(['a','b'].map(id => [id, {src:'http://localhost/' + id, contentWindow:{}, hidden:id !== 'b'}]));
const changes = [];
let receive;
Object.assign(context, {
    URL, frames,
    window: {addEventListener: (_, fn) => { receive = fn; }},
    invoke: async (command, args) => changes.push([command, args.id, args.channel, args.unread]),
});
context.localStorage.getItem = key => storage.get(key);
vm.runInContext(source.slice(source.indexOf('let heldUnread'), source.indexOf('function sendUnread')), context);
vm.runInContext(source.slice(source.indexOf("window.addEventListener('message',event"), source.indexOf('function resumeRoom')), context);
const report = (id, type, channel, extra) => receive({
    source:frames.get(id).contentWindow, origin:'http://localhost', data:{type, channel, ...extra},
});
report('b', 'active-channel', 'review');
report('b', 'mark-channel', 'review', {unread:true});
report('b', 'read-channel', 'review', {through:9});
report('a', 'active-channel', 'design');
context.markChannel('a', context.workspaceChannel('a'), false);
report('b', 'read-channel', 'review', {through:10});
report('b', 'active-channel', 'general');
report('b', 'active-channel', 'review');
report('b', 'read-channel', 'review', {through:10});
assert.deepEqual(changes, [
    ['mark_channel', 'b', 'review', true],
    ['mark_channel', 'a', 'design', false],
    ['read_channel', 'b', 'review', undefined],
]);

const opened = [];
context.invoke = async (command, args) => {
    opened.push([command, args.url]);
};
report('b', 'open-url', undefined, {url:'https://example.com/path?a=1'});
report('b', 'open-url', undefined, {url:'http://127.0.0.1:8080/'});
report('b', 'open-url', undefined, {url:'mailto:test@example.com'});
report('b', 'open-url', undefined, {url:'javascript:alert(1)'});
report('b', 'open-url', undefined, {url:'file:///etc/passwd'});
report('a', 'open-url', undefined, {url:'https://hidden.example.com/'});
assert.deepEqual(opened, [
    ['open_url', 'https://example.com/path?a=1'],
    ['open_url', 'http://127.0.0.1:8080/'],
    ['open_url', 'mailto:test@example.com'],
], 'only visible frame http/https/mailto links open natively');

require('node:test')('workspace restart targets the clicked tab and reloads it even on the same port', async () => {
    const dialog = { querySelector: () => ({}), showModal() {}, setAttribute() {}, removeAttribute() {} };
    const calls = [];
    const target = context.snapshot.projects.find(p => p.id === 'a');
    Object.assign(target, { title: 'A', port: 18300 });
    const src = 'http://127.0.0.1:18300/?desktop=1&appearance=system&chatWidth=1440';
    let loads = 0;
    frames.set('a', { hidden: true, set src(value) { assert.equal(value, src); loads++; } });
    Object.assign(context, {
        $: id => id === 'confirm-agent' ? dialog : {}, busy: false, preference: 'system', chatWidth: '1440',
        perform: (_, run) => run(),
        invoke: async (command, args) => {
            calls.push([command, args.id, args.restart]);
            target.running = false;
            assert.ok(order().includes('a'));
            return { ...target, running: true };
        },
    });
    for (const name of ['room', 'roomUrl', 'restartWorkspace']) {
        vm.runInContext(source.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}'))[0], context);
    }
    context.restartWorkspace('a');
    dialog.onclose();
    assert.equal(calls.length, 0);
    context.restartWorkspace('a');
    dialog.returnValue = 'confirm';
    await dialog.onclose();
    assert.deepEqual(calls, [['workspace', 'a', true]]);
    assert.equal(loads, 1);
    assert.equal(context.current, 'b');
    assert.equal(frames.get('a').hidden, true);
    assert.equal(frames.get('b').src, 'http://localhost/b');
});
