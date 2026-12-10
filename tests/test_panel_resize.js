const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const documentListeners = {};
const gripListeners = {};
const attributes = {};
const classNames = new Set();
const document = {
    body: { style: {} },
    addEventListener(type, listener) { documentListeners[type] = listener; },
};
const window = { innerWidth: 1200 };
const context = vm.createContext({
    document,
    window,
    performance: { now: () => 100 },
});

vm.runInContext(fs.readFileSync('static/core.js', 'utf8'), context);

const panel = {
    id: 'jobs-panel',
    offsetWidth: 360,
    style: {
        transition: '',
        setProperty(name, value) {
            this[name] = value;
            panel.offsetWidth = Number.parseFloat(value);
        },
    },
};
const grip = {
    style: {},
    classList: {
        add(name) { classNames.add(name); },
        remove(name) { classNames.delete(name); },
    },
    addEventListener(type, listener) { gripListeners[type] = listener; },
    setAttribute(name, value) { attributes[name] = value; },
    removeAttribute(name) { delete attributes[name]; },
};
panel.classList = { contains: () => false };

context.setupPanelResize(panel, grip, 260, 0.5);
assert.equal(attributes.role, 'separator');
assert.equal(attributes.tabindex, '0');
assert.equal(attributes['aria-controls'], 'jobs-panel');
assert.equal(attributes['aria-valuenow'], '360');

gripListeners.pointerdown({ button: 0, clientX: 500, preventDefault() {} });
documentListeners.pointermove({ clientX: 450 });
assert.equal(panel.style['--panel-w'], '410px');
assert.equal(attributes['aria-valuenow'], '410');
assert.equal(document.body.style.cursor, 'col-resize');
assert.ok(classNames.has('dragging'));
documentListeners.pointerup();
assert.equal(document.body.style.cursor, '');
assert.ok(!classNames.has('dragging'));

gripListeners.keydown({ key: 'ArrowRight', preventDefault() {} });
assert.equal(panel.style['--panel-w'], '394px');
assert.equal(attributes['aria-valuenow'], '394');
