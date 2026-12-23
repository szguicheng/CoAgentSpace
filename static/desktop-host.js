// Room-side bridge. This origin can request UI changes, never native process operations.
(() => {
    const send = data => window.parent.postMessage(data, '*');
    function parseExternalUrl(rawHref, resolvedHref) {
        if (!rawHref || rawHref.startsWith('#')) return null;
        try {
            const parsed = new URL(resolvedHref);
            return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? parsed.href : null;
        } catch {
            return null;
        }
    }
    window.openDesktopExternalUrl = url => {
        const parsed = parseExternalUrl(url, url);
        if (parsed) send({type: 'open-url', url: parsed});
    };
    // The native monitor also sees messages for unopened tabs. Use its counts
    // for the sidebar and acknowledge only a visible timeline at its latest row.
    let lastRead = null;
    let pendingRead = false;
    function reportRead(force = false) {
        if (force) lastRead = null;
        if (pendingRead) return;
        pendingRead = true;
        requestAnimationFrame(() => {
            pendingRead = false;
            const channel = window.activeChannel;
            if (!channel || !historyReplayComplete || !window.autoScroll ||
                !isChannelTimelineVisible(channel)) return;
            const through = timelineMessageIds(channel).at(-1);
            if (through == null || (lastRead?.channel === channel && lastRead.through === through)) return;
            const pane = document.getElementById('timeline');
            if (!pane.clientHeight || pane.scrollHeight - pane.scrollTop - pane.clientHeight > 2 ||
                !timelineWindowAtLatest(channel, through)) return;
            lastRead = {channel, through};
            send({type:'read-channel', channel, through});
        });
    }
    window.reportDesktopRead = reportRead;
    function setTheme(value) {
        if (!['system', 'light', 'dark'].includes(value)) return;
        const field = document.getElementById('setting-theme');
        if (field && field.value !== value) {
            field.value = value;
            field.dispatchEvent(new Event('change'));
        }
    }
    function mountChatWidth() {
        const field = document.createElement('div');
        field.className = 'settings-field chat-width-field';
        field.innerHTML = `
            <label for="setting-chat-width">Chat width</label>
            <div class="chat-width-controls">
                <input id="setting-chat-width" type="range" min="640" max="1940" step="20" value="1440" aria-describedby="chat-width-hint">
                <output for="setting-chat-width"></output>
                <button type="button" class="settings-btn">Reset</button>
            </div>
            <small id="chat-width-hint">Maximum width for all workspaces. Slide all the way right for full width.</small>`;
        document.getElementById('setting-contrast').closest('.settings-field').after(field);
        const slider = field.querySelector('input');
        const output = field.querySelector('output');
        const reset = field.querySelector('button');
        const timeline = document.getElementById('timeline');
        const composer = document.getElementById('channel-composer');
        // A non-overlay scrollbar takes space only from the message column.
        new ResizeObserver(() => {
            composer.style.marginInlineEnd = (timeline.offsetWidth - timeline.clientWidth) + 'px';
        }).observe(timeline);

        function apply(value) {
            // Reserve the last stop after 1920px for an uncapped column.
            slider.value = value === 'full' ? slider.max : value;
            const full = slider.value === slider.max;
            const label = full ? 'Full width' : slider.value + ' px';
            const fraction = (slider.valueAsNumber - Number(slider.min)) / (Number(slider.max) - Number(slider.min));
            slider.style.setProperty('--progress', (fraction * 100) + '%');
            slider.setAttribute('aria-valuetext', label);
            output.value = label;
            reset.disabled = slider.value === slider.defaultValue;
            document.documentElement.style.setProperty('--reading-max', full ? '100%' : slider.value + 'px');
            return full ? 'full' : slider.value;
        }

        slider.oninput = () => send({ type: 'chat-width', value: apply(slider.value) });
        reset.onclick = () => send({ type: 'chat-width', value: apply(slider.defaultValue) });
        apply(new URLSearchParams(location.search).get('chatWidth') || slider.defaultValue);
        return apply;
    }

    function init() {
        const setChatWidth = mountChatWidth();
        setTheme(new URLSearchParams(location.search).get('appearance'));
        document.getElementById('setting-theme').addEventListener('change', e => {
            if (e.isTrusted) send({type: 'appearance', value: e.target.value});
        });
        document.addEventListener('pointerdown', () => send({type: 'dismiss'}), true);
        document.addEventListener('click', e => {
            if (e.defaultPrevented) return;
            const link = e.target.closest('a[href]');
            if (!link || link.dataset.filePath) return;
            const url = parseExternalUrl(link.getAttribute('href'), link.href);
            if (!url) return;
            e.preventDefault();
            send({type: 'open-url', url});
        });
        document.addEventListener('keydown', e => {
            if (e.isComposing || document.querySelector('dialog[open]')) return;
            if (e.metaKey && /^[1-9]$/.test(e.key)) {
                e.preventDefault();
                send({type: 'workspace-tab', index: Number(e.key) - 1});
            }
            if (e.metaKey && e.key === 'k') {
                e.preventDefault();
                send({type:'workspaces'});
            }
        });
        let frameId = 0, pendingFrame = null;
        window.addEventListener('message', e => {
            if (e.source !== window.parent || e.origin !== 'tauri://localhost') return;
            if (e.data?.type === 'scroll-clock') {
                window.requestDesktopScrollFrame = step => {
                    pendingFrame = step;
                    send({type:'scroll-frame', id:++frameId});
                    return () => { pendingFrame = null; };
                };
            }
            if (e.data?.type === 'scroll-frame' && e.data.id === frameId && pendingFrame) {
                const step = pendingFrame;
                pendingFrame = null;
                step(e.data.time);
            }
            if (e.data?.type === 'theme') setTheme(e.data.value);
            if (e.data?.type === 'quotas') {
                window.desktopQuotas = e.data.quotas;
                for (const name of Object.keys(window.agentConfig || {})) {
                    const pill = document.getElementById('status-' + name);
                    if (pill) updateAgentPill(name, pill);
                }
            }
            if (e.data?.type === 'unread') {
                window.desktopChannelUnread = e.data.counts;
                window.reportJobSound = sender => send({type:'job-sound', sender,
                    channel:sender ? window.activeChannel : null, time:Date.now()});
                renderChannelSidebar();
                if (e.data.counts[window.activeChannel]) reportRead(true);
            }
            if (e.data?.type === 'sound' && Date.now() - e.data.time < 3000) {
                if (e.data.channel === window.activeChannel && e.data.sender) playNotificationSound(e.data.sender);
                else playCrossChannelSound();
            }
            if (e.data?.type === 'chat-width') setChatWidth(e.data.value);
            if (e.data?.type === 'terminal' && window.agentConfig?.[e.data.name]) {
                window.openTerminalPanel(e.data.name, {focus:true});
            }
            if (e.data?.type === 'dismiss-menu' || e.data?.type === 'hidden') window.closeDesktopMenu?.();
            if (e.data?.type === 'hidden') window.setTerminalSuspended?.(true);
            if (e.data?.type === 'visible') {
                reportRead(true);
                window.setTerminalSuspended?.(false);
                if (window.ws?.readyState === WebSocket.CLOSED && reconnectTimer !== null) {
                    clearTimeout(reconnectTimer);
                    reconnectTimer = null;
                    connectWebSocket();
                }
                window.refreshTerminalAgents?.();
            }
        });
        const reportChannel = channel => {
            send({type:'active-channel', channel});
            reportRead(true);
        };
        Store.watch('activeChannel', reportChannel);
        reportChannel(window.activeChannel);
        send({type:'ready'});
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => queueMicrotask(init));
    else init();
})();
