(() => {
    let panel;
    let input;
    let heading;
    let status;
    let results;
    let anchorButton;
    let searchTimer;
    let requestVersion = 0;
    let selectedIndex = -1;

    function activeChannel() {
        return window.activeChannel || 'general';
    }

    function positionPanel() {
        const button = anchorButton;
        if (!button || !panel || panel.hidden) return;
        const rect = button.getBoundingClientRect();
        const width = Math.min(380, window.innerWidth - 24);
        panel.style.width = width + 'px';
        panel.style.left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)) + 'px';
        panel.style.top = rect.bottom + 6 + 'px';
    }

    function closeSearch({ returnFocus = true } = {}) {
        if (!panel || panel.hidden) return;
        panel.hidden = true;
        selectedIndex = -1;
        requestVersion++;
        clearTimeout(searchTimer);
        document.querySelectorAll('.message-search-toggle').forEach(button => button.setAttribute('aria-expanded', 'false'));
        if (returnFocus) anchorButton?.focus();
    }

    function setStatus(message) {
        status.textContent = message;
    }

    function selectResult(index) {
        const buttons = results.querySelectorAll('button');
        if (!buttons.length) return;
        selectedIndex = (index + buttons.length) % buttons.length;
        buttons[selectedIndex].focus();
    }

    async function openResult(message) {
        setStatus('Opening message…');
        try {
            const element = await window.ensureTimelineMessage?.(Number(message.id), message);
            if (!element) throw new Error('Message could not be opened');
            closeSearch();
            element.scrollIntoView({ block: 'center', behavior: 'smooth' });
            element.classList.add('session-output-flash');
            setTimeout(() => element.classList.remove('session-output-flash'), 1500);
        } catch {
            setStatus('Message could not be opened. Try again.');
        }
    }

    function renderResults(messages) {
        results.replaceChildren();
        selectedIndex = -1;
        if (!messages.length) {
            setStatus('No matching messages');
            return;
        }
        setStatus(messages.length === 50 ? 'Showing the 50 most recent matches' : messages.length + ' matches');
        for (const message of messages) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'message-search-result';
            button.addEventListener('click', () => openResult(message));

            const meta = document.createElement('span');
            meta.className = 'message-search-result-meta';
            meta.textContent = '#' + message.id + ' · ' + (message.sender || 'unknown') + ' · ' + (message.time || '');
            button.appendChild(meta);

            const snippet = document.createElement('span');
            snippet.className = 'message-search-result-text';
            snippet.textContent = message.text || '(attachment)';
            button.appendChild(snippet);
            results.appendChild(button);
        }
    }

    async function search() {
        const query = input.value.trim();
        const channel = activeChannel();
        const version = ++requestVersion;
        heading.textContent = 'Search #' + channel;
        results.replaceChildren();
        selectedIndex = -1;
        if (!query) {
            setStatus('Search messages in this channel');
            return;
        }
        setStatus('Searching…');
        const params = new URLSearchParams({ channel, q: query, limit: '50' });
        try {
            const response = await fetch('/api/messages?' + params, {
                headers: { 'X-Session-Token': window.SESSION_TOKEN },
            });
            if (!response.ok) throw new Error('Search failed');
            const messages = await response.json();
            if (version !== requestVersion || channel !== activeChannel()) return;
            renderResults(messages);
        } catch {
            if (version === requestVersion) setStatus('Search failed. Try again.');
        }
    }

    function scheduleSearch() {
        clearTimeout(searchTimer);
        requestVersion++;
        searchTimer = setTimeout(search, 220);
    }

    function onKeydown(event) {
        if (event.key === 'Escape') {
            event.preventDefault();
            closeSearch();
            return;
        }
        if (event.key === 'ArrowDown' && document.activeElement === input) {
            const first = results.querySelector('button');
            if (first) {
                event.preventDefault();
                selectResult(0);
            }
        } else if (event.key === 'ArrowDown' && document.activeElement.classList.contains('message-search-result')) {
            event.preventDefault();
            selectResult(selectedIndex + 1);
        } else if (event.key === 'ArrowUp' && document.activeElement.classList.contains('message-search-result')) {
            event.preventDefault();
            if (selectedIndex <= 0) input.focus();
            else selectResult(selectedIndex - 1);
        } else if (event.key === 'Enter' && document.activeElement === input) {
            event.preventDefault();
            clearTimeout(searchTimer);
            search();
        }
    }

    function init() {
        const bar = document.getElementById('channel-bar');
        const actions = bar?.querySelector('.channel-bar-right');
        if (!actions) return;

        function makeToggle(id, compact = false) {
            const button = document.createElement('button');
            button.id = id;
            button.type = 'button';
            button.className = 'message-search-toggle' + (compact ? ' compact' : '');
            button.textContent = compact ? '⌕' : 'Search';
            button.title = 'Search channel history';
            button.setAttribute('aria-label', 'Search channel history');
            button.setAttribute('aria-expanded', 'false');
            button.setAttribute('aria-controls', 'message-search-panel');
            button.addEventListener('click', () => {
                if (!panel.hidden) {
                    closeSearch({ returnFocus: false });
                    return;
                }
                anchorButton = button;
                panel.hidden = false;
                button.setAttribute('aria-expanded', 'true');
                heading.textContent = 'Search #' + activeChannel();
                positionPanel();
                input.focus();
            });
            return button;
        }

        actions.prepend(makeToggle('message-search-toggle'));
        const sidebarHeader = document.querySelector('#channel-sidebar .channel-sidebar-header');
        if (sidebarHeader) sidebarHeader.insertBefore(makeToggle('message-search-sidebar-toggle', true), sidebarHeader.querySelector('.channel-sidebar-header-add'));

        panel = document.createElement('section');
        panel.id = 'message-search-panel';
        panel.className = 'message-search-panel';
        panel.hidden = true;
        panel.setAttribute('aria-label', 'Channel history search');
        panel.innerHTML = '<div class="message-search-heading"></div><label class="message-search-label">Search messages<input class="message-search-input" type="search" autocomplete="off"></label><div class="message-search-status" role="status" aria-live="polite"></div><div class="message-search-results"></div>';
        document.body.appendChild(panel);
        input = panel.querySelector('.message-search-input');
        input.setAttribute('aria-label', 'Search messages in this channel');
        heading = panel.querySelector('.message-search-heading');
        status = panel.querySelector('.message-search-status');
        results = panel.querySelector('.message-search-results');

        input.addEventListener('input', scheduleSearch);
        panel.addEventListener('keydown', onKeydown);
        document.addEventListener('pointerdown', event => {
            if (!panel.hidden && !panel.contains(event.target) && event.target !== button) closeSearch({ returnFocus: false });
        });
        window.addEventListener('resize', positionPanel);
        window.onMessageSearchChannelChanged = () => {
            if (!panel.hidden) search();
        };
        setStatus('Search messages in this channel');
    }

    window.openMessageSearch = () => {
        const button = document.querySelector('body.channels-in-sidebar #message-search-sidebar-toggle')
            || document.getElementById('message-search-toggle');
        button?.click();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
})();
