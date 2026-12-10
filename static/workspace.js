(() => {
    const app = document.getElementById('app');
    const sidebar = document.getElementById('channel-sidebar');
    const expandButton = document.getElementById('sidebar-open');
    const collapseButton = document.getElementById('sidebar-close');
    const channelMenu = document.getElementById('channel-actions');
    const channelHeading = document.getElementById('channel-heading');
    const jobHeading = document.getElementById('jobs-conv-header');
    const channelView = document.getElementById('channel-view');
    const jobView = document.getElementById('jobs-conversation-view');
    const renameButton = document.getElementById('channel-rename-action');
    const deleteButton = document.getElementById('channel-delete-action');
    const compact = matchMedia('(max-width: 899px)');
    const navigationKey = 'agentchattr-navigation-open';

    function setNavigationOpen(open, persist = true) {
        app.classList.toggle('navigation-closed', !open);
        sidebar.inert = !open;
        expandButton.hidden = open;
        expandButton.setAttribute('aria-expanded', String(open));
        if (persist && !compact.matches) localStorage.setItem(navigationKey, String(open));
    }

    function restoreNavigation() {
        setNavigationOpen(!compact.matches && localStorage.getItem(navigationKey) !== 'false', false);
    }

    window.setNavigationOpen = setNavigationOpen;
    window.showWorkspaceView = view => {
        const isJob = view === 'job';
        channelHeading.hidden = isJob;
        channelView.hidden = isJob;
        jobHeading.hidden = !isJob;
        jobView.classList.toggle('hidden', !isJob);
        channelMenu.open = false;
        if (!isJob) requestAnimationFrame(() => window.repositionScrollAnchor?.());
    };

    window.updateChannelHeading = () => {
        const name = window.activeChannel || 'general';
        document.getElementById('active-channel-name').textContent = '# ' + name;
        renameButton.hidden = name === 'general';
        deleteButton.hidden = name === 'general';
    };

    expandButton.addEventListener('click', () => {
        setNavigationOpen(true);
        collapseButton.focus();
    });
    collapseButton.addEventListener('click', () => {
        setNavigationOpen(false);
        expandButton.focus();
    });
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
    channelMenu.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            channelMenu.open = false;
            channelMenu.querySelector('summary').focus();
        }
    });
    document.addEventListener('DOMContentLoaded', window.updateChannelHeading);
})();
