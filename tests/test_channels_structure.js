const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
    constructor(tagName) {
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.dataset = {};
        this.attributes = {};
        this.style = {};
        this.className = '';
        this.parentNode = null;
        this.classList = {
            add: name => this._setClass(name, true),
            remove: name => this._setClass(name, false),
            contains: name => this.className.split(/\s+/).includes(name),
            toggle: (name, force) => {
                const enabled = force === undefined ? !this.classList.contains(name) : force;
                this._setClass(name, enabled);
                return enabled;
            },
        };
    }

    _setClass(name, enabled) {
        const classes = new Set(this.className.split(/\s+/).filter(Boolean));
        if (enabled) classes.add(name);
        else classes.delete(name);
        this.className = [...classes].join(' ');
    }

    set innerHTML(value) {
        this.children = [];
        this._innerHTML = value;
    }

    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }

    getAttribute(name) {
        return this.attributes[name];
    }

    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const selectors = selector.split(',').map(item => {
            item = item.trim();
            return item.startsWith('.') ? ['class', item.slice(1)] : ['tag', item.toUpperCase()];
        });
        const matches = [];
        const visit = element => {
            for (const child of element.children) {
                if (selectors.some(([type, name]) => type === 'class'
                    ? child.classList.contains(name) : child.tagName === name)) matches.push(child);
                visit(child);
            }
        };
        visit(this);
        return matches;
    }
}

const elements = {
    'channel-tabs': new Element('div'),
    'channel-sidebar-list': new Element('div'),
    'channel-add-btn': new Element('button'),
    'channel-sidebar-add': new Element('button'),
};
const context = {
    window: {
        channelList: ['general', 'project'],
        activeChannel: 'project',
        channelUnread: { general: 2 },
    },
    document: {
        getElementById: id => elements[id] || null,
        createElement: tag => new Element(tag),
    },
};

vm.runInNewContext(fs.readFileSync('static/channels.js', 'utf8'), context);
context.renderChannelTabs();

for (const [container, rowClass, selectClass] of [
    [elements['channel-tabs'], 'channel-tab', 'channel-tab-select'],
    [elements['channel-sidebar-list'], 'channel-sidebar-row', 'channel-sidebar-row-select'],
]) {
    for (const row of container.querySelectorAll(`.${rowClass}`)) {
        const select = row.querySelector(`.${selectClass}`);
        assert.equal(row.tagName, 'DIV');
        assert.equal(select.parentNode, row);
        assert.equal(select.getAttribute('aria-current'), row.dataset.channel === 'project' ? 'page' : 'false');

        for (const button of row.querySelectorAll('button')) {
            for (let parent = button.parentNode; parent; parent = parent.parentNode) {
                assert.notEqual(parent.tagName, 'BUTTON', 'interactive controls must not be nested');
            }
        }
    }
}

assert.equal(elements['channel-tabs'].querySelectorAll('.ch-edit-btn').length, 1);
assert.equal(elements['channel-tabs'].querySelectorAll('.ch-delete-btn').length, 1);
assert.equal(elements['channel-sidebar-list'].querySelectorAll('.ch-edit-btn').length, 1);
assert.equal(elements['channel-sidebar-list'].querySelectorAll('.ch-delete-btn').length, 1);
