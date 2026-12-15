// Room-side bridge. This origin can request UI changes, never native process operations.
(() => {
    const send = data => window.parent.postMessage(data, '*');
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
        window.addEventListener('message', e => {
            if (e.source !== window.parent || e.origin !== 'tauri://localhost') return;
            if (e.data?.type === 'theme') setTheme(e.data.value);
            if (e.data?.type === 'chat-width') setChatWidth(e.data.value);
            if (e.data?.type === 'terminal' && window.agentConfig?.[e.data.name]) {
                window.openTerminalPanel(e.data.name, {focus:true});
            }
            if (e.data?.type === 'dismiss-menu' || e.data?.type === 'hidden') window.closeDesktopMenu?.();
            if (e.data?.type === 'hidden') window.setTerminalSuspended?.(true);
            if (e.data?.type === 'visible') {
                window.setTerminalSuspended?.(false);
                if (window.ws?.readyState === WebSocket.CLOSED && reconnectTimer !== null) {
                    clearTimeout(reconnectTimer);
                    reconnectTimer = null;
                    connectWebSocket();
                }
                window.refreshTerminalAgents?.();
            }
        });
        send({type:'ready'});
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => queueMicrotask(init));
    else init();
})();
