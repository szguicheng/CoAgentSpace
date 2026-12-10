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
        this.textContent = '';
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
    'channel-sidebar-list': new Element('div'),
    'channel-sidebar-add': new Element('button'),
    'timeline': Object.assign(new Element('main'), { getBoundingClientRect: () => ({ top: 0 }) }),
    'messages': new Element('div'),
};
elements.messages.children.push(Object.assign(new Element('div'), {
    dataset: { id: 'job-message' },
    getBoundingClientRect: () => ({ bottom: 42 }),
}));
let leaveJobCalls = 0;
let jobThreadOpen = true;
let activeChannel = 'project';
const channelRestores = [];

const context = {
    window: {
        channelList: ['general', 'project'],
        channelUnread: { general: 101 },
        leaveJobConversation() {
            leaveJobCalls++;
            const wasOpen = jobThreadOpen;
            jobThreadOpen = false;
            return wasOpen;
        },
        _setActiveChannel(name) { activeChannel = name; context.window.activeChannel = name; },
        updateChannelHeading() {},
        updateDocumentTitle() {},
        _onChannelSwitchMentions() {},
        timelineChannelChanged: async (name, savedId) => channelRestores.push([name, savedId]),
        scrollToBottom() {},
    },
    document: {
        body: new Element('body'),
        getElementById: id => elements[id] || null,
        createElement: tag => new Element(tag),
        querySelectorAll: () => [],
        querySelector: () => null,
    },
    localStorage: { setItem() {} },
    Store: { set() {} },
};
context.window.activeChannel = activeChannel;

vm.runInNewContext(fs.readFileSync('static/channels.js', 'utf8'), context);

// The persistent channel sidebar renders without a tab bar.
context.renderChannelSidebar();
const rows = elements['channel-sidebar-list'].querySelectorAll('.channel-sidebar-row');
assert.equal(rows.length, 2);
assert.equal(rows[1].querySelector('.channel-sidebar-row-select').getAttribute('aria-current'), 'page');
assert.equal(rows[0].querySelector('.channel-sidebar-row-unread').textContent, '99+');

for (const row of rows) {
    const select = row.querySelector('.channel-sidebar-row-select');
    for (const button of row.querySelectorAll('button')) {
        for (let parent = button.parentNode; parent; parent = parent.parentNode) {
            assert.notEqual(parent.tagName, 'BUTTON', 'interactive controls must not be nested');
        }
    }
    if (row.dataset.channel === 'project') select.onclick();
}
assert.equal(leaveJobCalls, 1, 'choosing the active channel leaves its job thread');
assert.equal(jobThreadOpen, false);

(async () => {
    jobThreadOpen = true;
    await context.switchChannel('general');
    assert.equal(context.window.activeChannel, 'general');
    assert.equal(leaveJobCalls, 2, 'switching channels leaves the job thread first');
    assert.equal(elements['channel-sidebar-list'].querySelectorAll('.channel-sidebar-row')[0]
        .querySelector('.channel-sidebar-row-select').getAttribute('aria-current'), 'page');
    await context.switchChannel('project');
    assert.deepEqual(channelRestores.at(-1), ['project', null],
        'job message IDs are not saved as a channel scroll anchor');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
