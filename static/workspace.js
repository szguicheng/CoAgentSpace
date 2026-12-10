(() => {
    const app = document.getElementById('app');
    const workspace = document.getElementById('workspace');
    const sidebar = document.getElementById('channel-sidebar');
    const backdrop = document.getElementById('navigation-backdrop');
    const terminal = document.getElementById('terminal-panel');
    const expandButton = document.getElementById('sidebar-open');
    const collapseButton = document.getElementById('sidebar-close');
    const channelMenu = document.getElementById('channel-actions');
    const channelHeading = document.getElementById('channel-heading');
    const jobHeading = document.getElementById('jobs-conv-header');
    const channelView = document.getElementById('channel-view');
    const jobView = document.getElementById('jobs-conversation-view');
    const timeline = document.getElementById('timeline');
    const renameButton = document.getElementById('channel-rename-action');
    const deleteButton = document.getElementById('channel-delete-action');
    const compact = matchMedia('(max-width: 899px)');
    const navigationKey = 'coagentspace-navigation-open';
    let channelScroll = null;

    function syncWorkspaceOverlay() {
        const navigationOpen = !app.classList.contains('navigation-closed');
        const terminalOpen = compact.matches && !terminal.classList.contains('hidden');
        sidebar.inert = !navigationOpen || terminalOpen;
        workspace.inert = compact.matches && (navigationOpen || terminalOpen);
        backdrop.hidden = !compact.matches || !navigationOpen || terminalOpen;
    }

    function setNavigationOpen(open, persist = true) {
        app.classList.toggle('navigation-closed', !open);
        expandButton.hidden = open;
        expandButton.setAttribute('aria-expanded', String(open));
        if (persist && !compact.matches) localStorage.setItem(navigationKey, String(open));
        syncWorkspaceOverlay();
    }

    function closeCompactNavigation() {
        if (compact.matches && !app.classList.contains('navigation-closed')) {
            setNavigationOpen(false);
            expandButton.focus();
        }
    }

    function restoreNavigation() {
        setNavigationOpen(!compact.matches && window.readCoAgentPreference(navigationKey) !== 'false', false);
    }

    window.setNavigationOpen = setNavigationOpen;
    window.closeCompactNavigation = closeCompactNavigation;
    window.syncWorkspaceOverlay = syncWorkspaceOverlay;
    window.showWorkspaceView = (view, restoreChannelScroll = true) => {
        const isJob = view === 'job';
        if (isJob && !channelView.hidden) {
            channelScroll = {
                channel: window.activeChannel,
                top: timeline.scrollTop,
                atBottom: timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 60,
            };
        }
        channelHeading.hidden = isJob;
        channelView.hidden = isJob;
        jobHeading.hidden = !isJob;
        jobView.classList.toggle('hidden', !isJob);
        channelMenu.open = false;
        if (isJob) closeCompactNavigation();
        else {
            if (restoreChannelScroll && channelScroll?.channel === window.activeChannel) {
                window.restoreChannelTimeline?.(channelScroll);
            }
            channelScroll = null;
            requestAnimationFrame(() => window.repositionScrollAnchor?.());
        }
    };

    window.updateChannelHeading = () => {
        const name = window.activeChannel || 'general';
        document.getElementById('active-channel-name').textContent = '# ' + name;
        renameButton.hidden = name === 'general';
        deleteButton.hidden = name === 'general';
        window.updateChannelComposerPlaceholder?.();
    };

    expandButton.addEventListener('click', () => {
        setNavigationOpen(true);
        collapseButton.focus();
    });
    collapseButton.addEventListener('click', () => {
        setNavigationOpen(false);
        expandButton.focus();
    });
    backdrop.addEventListener('click', closeCompactNavigation);
    compact.addEventListener('change', restoreNavigation);
    restoreNavigation();

    renameButton.addEventListener('click', () => {
        channelMenu.open = false;
        setNavigationOpen(true);
        window.showChannelRenameDialog(window.activeChannel, 'sidebar');
    });
    deleteButton.addEventListener('click', () => {
        channelMenu.open = false;
        setNavigationOpen(true);
        window.deleteChannel(window.activeChannel, 'sidebar');
    });
    document.addEventListener('pointerdown', event => {
        if (channelMenu.open && !channelMenu.contains(event.target)) channelMenu.open = false;
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !backdrop.hidden && !document.getElementById('settings-dialog').open &&
            !document.getElementById('help-guide')) {
            closeCompactNavigation();
        }
    });
    channelMenu.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            channelMenu.open = false;
            channelMenu.querySelector('summary').focus();
        }
    });
    document.addEventListener('DOMContentLoaded', window.updateChannelHeading);
})();
