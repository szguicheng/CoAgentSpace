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
    function init() {
        setTheme(new URLSearchParams(location.search).get('appearance'));
        document.getElementById('setting-theme').addEventListener('change', e => {
            if (e.isTrusted) send({type: 'appearance', value: e.target.value});
        });
        document.addEventListener('pointerdown', () => send({type: 'dismiss'}), true);
        document.addEventListener('keydown', e => {
            if (e.metaKey && e.key === 'k') {
                e.preventDefault();
                send({type:'workspaces'});
            }
        });
        window.addEventListener('message', e => {
            if (e.source !== window.parent || e.origin !== 'tauri://localhost') return;
            if (e.data?.type === 'theme') setTheme(e.data.value);
            if (e.data?.type === 'terminal' && window.agentConfig?.[e.data.name]) {
                window.openTerminalPanel(e.data.name, {focus:true});
            }
            if (e.data?.type === 'visible') {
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
