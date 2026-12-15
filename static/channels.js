// channels.js -- Channel navigation, switching, filtering, CRUD
// Extracted from chat.js PR 4.  Reads shared state via window.* bridges.

'use strict';

// ---------------------------------------------------------------------------
// State (local to channels)
// ---------------------------------------------------------------------------

const _channelScrollMsg = {};  // channel name -> message ID at top of viewport

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _getTopVisibleMsgId() {
    const scroll = document.getElementById('timeline');
    const container = document.getElementById('messages');
    if (!scroll || !container) return null;
    const rect = scroll.getBoundingClientRect();
    for (const el of container.children) {
        if (el.style.display === 'none' || !el.dataset.id) continue;
        const elRect = el.getBoundingClientRect();
        if (elRect.bottom > rect.top) return el.dataset.id;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function _channelActions(name) {
    if (name === 'general') return null;
    const actions = document.createElement('span');
    actions.className = 'channel-sidebar-row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'ch-edit-btn';
    editBtn.title = 'Rename';
    editBtn.setAttribute('aria-label', `Rename channel ${name}`);
    editBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M11.5 2.5l2 2L5 13H3v-2L11.5 2.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    editBtn.onclick = (e) => { e.stopPropagation(); showChannelRenameDialog(name, 'sidebar'); };
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ch-delete-btn';
    delBtn.title = 'Delete';
    delBtn.setAttribute('aria-label', `Delete channel ${name}`);
    delBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M6 4V3h4v1M5 4v8.5h6V4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    delBtn.onclick = (e) => { e.stopPropagation(); deleteChannel(name, 'sidebar'); };
    actions.appendChild(delBtn);
    return actions;
}

// ---------------------------------------------------------------------------
// Persistent channel navigation
// ---------------------------------------------------------------------------

function renderChannelSidebar() {
    const list = document.getElementById('channel-sidebar-list');
    if (!list) return;

    // Preserve inline create/rename if present
    const existingCreate = list.querySelector('.channel-inline-create');
    list.innerHTML = '';

    for (const name of window.channelList) {
        const row = document.createElement('div');
        row.className = 'channel-sidebar-row' + (name === window.activeChannel ? ' active' : '');
        row.dataset.channel = name;
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', `Channel #${name}`);

        const select = document.createElement('button');
        select.type = 'button';
        select.className = 'channel-sidebar-row-select';
        select.setAttribute('aria-current', name === window.activeChannel ? 'page' : 'false');

        const label = document.createElement('span');
        label.className = 'channel-sidebar-row-label';
        label.textContent = '# ' + name;
        select.appendChild(label);

        const unread = (window.desktopChannelUnread || window.channelUnread)[name] || 0;
        if (unread > 0) {
            const dot = document.createElement('span');
            dot.className = 'channel-sidebar-row-unread';
            dot.textContent = unread > 99 ? '99+' : unread;
            select.appendChild(dot);
        }
        row.appendChild(select);

        const actions = _channelActions(name);
        if (actions) row.appendChild(actions);

        select.onclick = () => { void switchChannel(name); };

        list.appendChild(row);
    }

    if (existingCreate) list.appendChild(existingCreate);

    const addBtn = document.getElementById('channel-sidebar-add');
    if (addBtn) addBtn.classList.toggle('disabled', window.channelList.length >= 8);
    window.updateChannelHeading?.();
    window.updateDocumentTitle?.();
}

// ---------------------------------------------------------------------------
// Switch / filter
// ---------------------------------------------------------------------------

async function switchChannel(name) {
    window.closeCompactNavigation?.();
    const leavingJob = window.leaveJobConversation?.(name === window.activeChannel) === true;
    if (name === window.activeChannel) {
        window.updateChannelHeading?.();
        return;
    }
    const prevChannel = window.activeChannel;
    // Save top-visible message ID for current channel
    const topId = leavingJob ? null : _getTopVisibleMsgId();
    if (topId) _channelScrollMsg[window.activeChannel] = topId;
    window._setActiveChannel(name);
    // Swap the sticky @-mention toggles to this channel's remembered set
    if (window._onChannelSwitchMentions) window._onChannelSwitchMentions(prevChannel, name);
    window.channelUnread[name] = 0;
    localStorage.setItem('coagentspace-channel', name);
    window.onMessageSearchChannelChanged?.();
    window.updateDocumentTitle?.();
    filterMessagesByChannel();
    renderChannelSidebar();
    Store.set('activeChannel', name);
    // Restore: scroll to saved message, or bottom if none saved
    const savedId = _channelScrollMsg[name] || null;
    await window.timelineChannelChanged?.(name, savedId);
    if (savedId) {
        const el = document.querySelector(`.message[data-id="${savedId}"]`);
        if (el) {
            el.scrollIntoView({ block: 'start' });
            if (typeof dayFloatRefresh === 'function') dayFloatRefresh();
            return;
        }
    }
    window.scrollToBottom(true);
    if (typeof dayFloatRefresh === 'function') dayFloatRefresh();
}

function filterMessagesByChannel() {
    const container = document.getElementById('messages');
    if (!container) return;

    for (const el of container.children) {
        const ch = el.dataset.channel || 'general';
        el.style.display = ch === window.activeChannel ? '' : 'none';
    }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

function showChannelCreateDialog() {
    if (window.channelList.length >= 8) return;
    const list = document.getElementById('channel-sidebar-list');
    // Remove existing inline create if any
    list.querySelector('.channel-inline-create')?.remove();

    // Hide the + button while creating
    const addBtn = document.getElementById('channel-sidebar-add');
    if (addBtn) addBtn.style.display = 'none';

    const wrapper = document.createElement('div');
    wrapper.className = 'channel-inline-create';

    const prefix = document.createElement('span');
    prefix.className = 'channel-input-prefix';
    prefix.textContent = '#';
    wrapper.appendChild(prefix);

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 20;
    input.placeholder = 'channel-name';
    wrapper.appendChild(input);

    const cleanup = () => { wrapper.remove(); if (addBtn) addBtn.style.display = ''; };

    const confirm = document.createElement('button');
    confirm.className = 'confirm-btn';
    confirm.innerHTML = '&#10003;';
    confirm.title = 'Create';
    confirm.onclick = () => { _submitInlineCreate(input, wrapper); if (addBtn) addBtn.style.display = ''; };
    wrapper.appendChild(confirm);

    const cancel = document.createElement('button');
    cancel.className = 'cancel-btn';
    cancel.innerHTML = '&#10005;';
    cancel.title = 'Cancel';
    cancel.onclick = cleanup;
    wrapper.appendChild(cancel);

    input.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') { e.preventDefault(); _submitInlineCreate(input, wrapper); if (addBtn) addBtn.style.display = ''; }
        if (e.key === 'Escape') cleanup();
    });
    input.addEventListener('input', () => {
        input.value = input.value.toLowerCase().replace(/[^a-z0-9\-]/g, '');
    });

    list.appendChild(wrapper);
    input.focus();
}

function _submitInlineCreate(input, wrapper) {
    const name = input.value.trim().toLowerCase();
    if (!name || !/^[a-z0-9][a-z0-9\-]{0,19}$/.test(name)) return;
    if (window.channelList.includes(name)) { input.focus(); return; }
    window._setPendingChannelSwitch(name);
    window.ws.send(JSON.stringify({ type: 'channel_create', name }));
    wrapper.remove();
}

// ---------------------------------------------------------------------------
// Rename
// ---------------------------------------------------------------------------

function _findChannelRow(name) {
    const container = document.getElementById('channel-sidebar-list');
    return container && Array.from(container.querySelectorAll('.channel-sidebar-row'))
        .find(row => row.dataset.channel === name);
}

function showChannelRenameDialog(oldName, mode = 'sidebar') {
    window.setNavigationOpen?.(true);
    const container = document.getElementById('channel-sidebar-list');
    if (!container) return;
    container.querySelector('.channel-inline-create')?.remove();

    const targetRow = _findChannelRow(oldName);
    const targetSelect = targetRow?.querySelector('.channel-sidebar-row-select');
    const wrapper = document.createElement('div');
    wrapper.className = 'channel-inline-create';

    const prefix = document.createElement('span');
    prefix.className = 'channel-input-prefix';
    prefix.textContent = '#';
    wrapper.appendChild(prefix);

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 20;
    input.value = oldName;
    wrapper.appendChild(input);

    const cleanup = () => {
        wrapper.remove();
        if (targetRow) targetRow.style.display = '';
        targetSelect?.focus();
    };

    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'confirm-btn';
    confirm.innerHTML = '&#10003;';
    confirm.title = 'Rename';
    confirm.setAttribute('aria-label', 'Confirm rename');
    confirm.onclick = () => {
        const newName = input.value.trim().toLowerCase();
        if (!newName || !/^[a-z0-9][a-z0-9\-]{0,19}$/.test(newName)) return;
        if (newName !== oldName) {
            window.ws.send(JSON.stringify({ type: 'channel_rename', old_name: oldName, new_name: newName }));
            if (window.activeChannel === oldName) {
                window._setActiveChannel(newName);
                localStorage.setItem('coagentspace-channel', newName);
                Store.set('activeChannel', newName);
            }
        }
        cleanup();
        if (newName !== oldName) renderChannelSidebar();
    };
    wrapper.appendChild(confirm);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cancel-btn';
    cancel.innerHTML = '&#10005;';
    cancel.title = 'Cancel';
    cancel.setAttribute('aria-label', 'Cancel rename');
    cancel.onclick = cleanup;
    wrapper.appendChild(cancel);

    input.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') { e.preventDefault(); confirm.click(); }
        if (e.key === 'Escape') cleanup();
    });
    input.addEventListener('input', () => {
        input.value = input.value.toLowerCase().replace(/[^a-z0-9\-]/g, '');
    });

    if (targetRow) {
        targetRow.style.display = 'none';
        targetRow.insertAdjacentElement('afterend', wrapper);
    } else {
        container.appendChild(wrapper);
    }
    input.select();
}

function deleteChannel(name, mode = 'sidebar') {
    if (name === 'general') return;
    window.setNavigationOpen?.(true);
    const row = _findChannelRow(name);
    if (!row || row.classList.contains('confirm-delete')) return;

    const label = row.querySelector('.channel-sidebar-row-label');
    const actions = row.querySelector('.channel-sidebar-row-actions');
    const select = row.querySelector('.channel-sidebar-row-select');
    if (!label) return;
    const originalText = label.textContent;

    row.classList.add('confirm-delete');
    row.classList.remove('editing');
    if (select) select.disabled = true;
    label.textContent = `delete #${name}?`;
    if (actions) actions.style.display = 'none';

    const confirmBar = document.createElement('span');
    confirmBar.className = 'channel-sidebar-row-actions';
    confirmBar.style.display = 'flex';

    const tickBtn = document.createElement('button');
    tickBtn.type = 'button';
    tickBtn.className = 'ch-confirm-yes';
    tickBtn.title = 'Confirm delete';
    tickBtn.setAttribute('aria-label', `Confirm delete channel ${name}`);
    tickBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M3 8.5l3.5 3.5 6.5-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const crossBtn = document.createElement('button');
    crossBtn.type = 'button';
    crossBtn.className = 'ch-confirm-no';
    crossBtn.title = 'Cancel';
    crossBtn.setAttribute('aria-label', `Cancel delete channel ${name}`);
    crossBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

    confirmBar.appendChild(tickBtn);
    confirmBar.appendChild(crossBtn);
    row.appendChild(confirmBar);

    const revert = () => {
        row.classList.remove('confirm-delete');
        if (select) select.disabled = false;
        label.textContent = originalText;
        if (actions) actions.style.display = '';
        confirmBar.remove();
        document.removeEventListener('click', outsideClick);
    };

    tickBtn.onclick = (e) => {
        e.stopPropagation();
        revert();
        window.ws.send(JSON.stringify({ type: 'channel_delete', name }));
        if (window.activeChannel === name) void switchChannel('general');
        else renderChannelSidebar();
    };

    crossBtn.onclick = (e) => {
        e.stopPropagation();
        revert();
    };

    const outsideClick = (e) => {
        if (!row.contains(e.target)) revert();
    };
    setTimeout(() => document.addEventListener('click', outsideClick), 0);
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function _channelsInit() {
    renderChannelSidebar();
}

// ---------------------------------------------------------------------------
// Window exports (for inline onclick in index.html and chat.js callers)
// ---------------------------------------------------------------------------

window.showChannelCreateDialog = showChannelCreateDialog;
window.switchChannel = switchChannel;
window.filterMessagesByChannel = filterMessagesByChannel;
window.deleteChannel = deleteChannel;
window.showChannelRenameDialog = showChannelRenameDialog;
window.renderChannelSidebar = renderChannelSidebar;
window.Channels = { init: _channelsInit };
