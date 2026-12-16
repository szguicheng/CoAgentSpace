const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('desktop/ui/main.js', 'utf8');
const storage = new Map();
const context = vm.createContext({
    snapshot: { projects: ['a', 'closed', 'b', 'c'].map(id => ({ id, running: true })) },
    current: 'b', closedTabs: new Set(['closed']), tabOrder: [],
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
