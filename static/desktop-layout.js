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
    }

    function observeTerminalState() {
        const panel = document.getElementById('terminal-panel');
        if (!panel) return;
        const sync = () => {
            const isOpen = !panel.classList.contains('hidden') && !panel.hidden;
            document.body.classList.toggle('desktop-terminal-open', isOpen);
        };
        sync();
        const observer = new MutationObserver(sync);
        observer.observe(panel, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }

    function bindDesktopShortcuts() {
        document.addEventListener('keydown', (event) => {
            if (!event.metaKey || event.altKey || event.ctrlKey) return;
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
        });
    }

    function boot() {
        mountUnifiedHeader();
        observeTerminalState();
        bindDesktopShortcuts();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
