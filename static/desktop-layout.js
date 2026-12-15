/**
 * CoAgentSpace Desktop Layout Adapter (static/desktop-layout.js)
 *
 * Reorganizes existing room DOM nodes into a calm, Claude-inspired macOS
 * desktop workspace without breaking any existing event listeners, WebSocket
 * updates, terminal panes, jobs, sessions, search, or quote-comment flows.
 */
(function initCoAgentSpaceDesktopLayout() {
    'use strict';

    const root = document.documentElement;
    root.classList.add('desktop-app');

    // Reuse the room's buttons, including their reply, quote and delete handlers.
    const actions = [
        ['.reply-btn:not(.quote-btn)', 'Reply', 'M10 5 3 12l7 7v-4c6 0 9 1 11 5 0-7-3-11-11-11Z'],
        ['.quote-btn', 'Quote', 'M3 5h7v8c0 3-2 5-6 6v-3q3-1 3-4H3ZM14 5h7v8c0 3-2 5-6 6v-3q3-1 3-4h-4Z'],
        ['.bubble-copy', 'Copy message'],
        ['.convert-job-pill', 'Convert to job', 'M8 5H5v16h14V5h-3M9 3h6v4H9zM9 14l2 2 4-5'],
        ['.delete-btn', 'Delete', 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7'],
    ];
    function arrangeMessageActions(message) {
        const row = message.querySelector(':scope > .msg-actions');
        if (!row || row.hasAttribute('role')) return;
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', 'Message actions');
        for (const [selector, label, path] of actions) {
            const button = row.querySelector(selector) || message.querySelector(':scope > .chat-bubble > ' + selector);
            if (!button) continue;
            button.type = 'button';
            button.title = label;
            button.setAttribute('aria-label', label);
            if (path) {
                button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"/></svg>';
            }
            row.append(button);
        }
    }
    window.arrangeDesktopMessageActions = arrangeMessageActions;

    function mountUnifiedHeader() {
        const heading = document.getElementById('workspace-heading');
        const agentBar = document.getElementById('agent-bar');
        const agentStatus = document.getElementById('agent-status');
        if (!heading || !agentBar || !agentStatus) return;
        if (heading.querySelector('.desktop-header-agents')) return;

        const slot = document.createElement('div');
        slot.className = 'desktop-header-agents';
        slot.setAttribute('role', 'group');
        slot.setAttribute('aria-label', 'Online agents');
        slot.appendChild(agentStatus);

        const jobsHeader = document.getElementById('jobs-conv-header');
        if (jobsHeader && jobsHeader.parentElement === heading) {
            jobsHeader.after(slot);
        } else {
            heading.appendChild(slot);
        }

        agentBar.hidden = true;
        agentBar.setAttribute('aria-hidden', 'true');
        const actions = document.getElementById('channel-heading-actions');
        heading.appendChild(actions);
        const clear = document.getElementById('clear-chat-btn');
        document.getElementById('channel-actions').before(clear);
        clear.onclick = () => confirmClearChat(false);
        clear.setAttribute('aria-haspopup', 'dialog');
        clear.title = 'Clear messages in this channel…';
        clear.setAttribute('aria-label', 'Clear chat');
        document.getElementById('channel-actions').querySelector('summary').title = 'Rename or delete this channel';
    }

    function confirmClearChat(fromInput) {
        const channel = window.activeChannel;
        const dialog = document.createElement('dialog');
        dialog.id = 'clear-channel-dialog';
        dialog.setAttribute('aria-labelledby', 'clear-channel-title');
        dialog.innerHTML = '<h2 id="clear-channel-title"></h2>' +
            '<p>All messages in this channel will be deleted for everyone. This cannot be undone.</p>' +
            '<form method="dialog"><button value="cancel" autofocus>Cancel</button>' +
            '<button value="clear">Clear chat</button></form>';
        dialog.querySelector('h2').textContent = 'Clear chat in #' + channel + '?';
        document.body.append(dialog);
        dialog.addEventListener('keydown', event => event.stopPropagation());
        dialog.onclose = () => {
            dialog.remove();
            if (dialog.returnValue !== 'clear' || channel !== window.activeChannel) return;
            if (window.ws?.readyState !== WebSocket.OPEN) {
                showToast('Chat was not cleared. Wait for the workspace to reconnect, then try again.', 'error');
                return;
            }
            window.ws.send(JSON.stringify({ type: 'message', text: '/clear', sender: window.username, channel }));
            if (fromInput) {
                const input = document.getElementById('input');
                input.value = '';
                input.dispatchEvent(new Event('input'));
            }
        };
        dialog.showModal();
    }

    function bindDesktopShortcuts() {
        document.getElementById('sidebar-close').title = 'Collapse sidebar (⌘\\)';
        document.getElementById('sidebar-open').title = 'Show sidebar (⌘\\)';
        document.getElementById('input').title = 'Focus message (⌘/) · Shift+Enter for a new line';
        document.getElementById('settings-toggle').title = 'Settings (⌘,)';
        document.querySelector('[data-settings-close]').title = 'Close settings (Esc)';
        document.querySelector('.sched-pop-close').setAttribute('aria-label', 'Close schedule');
        document.querySelector('.sched-pop-close').title = 'Close schedule (Esc)';
        function search() {
            if (document.getElementById('channel-heading').hidden || document.querySelector('dialog[open]')) return;
            const panel = document.getElementById('message-search-panel');
            if (panel.hidden) window.openMessageSearch();
            document.querySelector('.message-search-input').select();
        }
        window.addEventListener('message', event => {
            if (event.source === window.parent && event.origin === 'tauri://localhost' && event.data?.type === 'search') search();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !event.isComposing && !document.querySelector('dialog[open]')) {
                const schedule = document.getElementById('schedule-popover');
                if (!schedule.classList.contains('hidden')) {
                    event.stopImmediatePropagation();
                    closeSchedulePopover();
                    document.getElementById('schedule-btn').focus();
                    return;
                }
            }
            if (!event.metaKey || event.altKey || event.ctrlKey || event.isComposing || document.querySelector('dialog[open]')) return;
            if (event.key === 'f' && !event.shiftKey) {
                event.preventDefault();
                search();
            }
            if (event.key === ',') {
                event.preventDefault();
                window.toggleSettings();
            }
            // Cmd+\ toggles left navigation sidebar
            if (event.key === '\\') {
                const sidebar = document.getElementById('channel-sidebar');
                const closeBtn = document.getElementById('sidebar-close');
                const openBtn = document.getElementById('sidebar-open');
                if (!sidebar) return;
                event.preventDefault();
                const collapsed = document.body.classList.contains('sidebar-collapsed')
                    || (openBtn && !openBtn.hidden);
                if (collapsed && openBtn) openBtn.click();
                else if (closeBtn) closeBtn.click();
            }
            // Cmd+/ focuses the message composer
            if (event.key === '/' && !event.shiftKey) {
                const input = document.getElementById('input');
                if (input && document.activeElement !== input) {
                    event.preventDefault();
                    input.focus();
                }
            }
        }, true);
    }

    function boot() {
        document.querySelectorAll('#messages .message').forEach(arrangeMessageActions);
        document.getElementById('help-btn')?.remove();
        window.confirmClearChat = confirmClearChat;
        mountUnifiedHeader();
        bindDesktopShortcuts();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
})();
