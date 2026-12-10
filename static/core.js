/**
 * core.js -- EventHub for agentchattr
 *
 * Tiny pub/sub hub. WebSocket events are emitted here so modules can
 * subscribe without touching the legacy switch statement in chat.js.
 *
 * Usage:
 *   Hub.on('session', (data) => { ... });
 *   Hub.emit('session', { action: 'create', data: session });
 *   Hub.off('session', handler);
 */

const Hub = (() => {
    const _listeners = {};

    function on(type, fn) {
        if (!_listeners[type]) _listeners[type] = [];
        _listeners[type].push(fn);
    }

    function off(type, fn) {
        const list = _listeners[type];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
    }

    function emit(type, data) {
        const list = _listeners[type];
        if (!list) return;
        for (const fn of list) {
            try {
                fn(data);
            } catch (e) {
                console.error(`[Hub] Error in listener for "${type}":`, e);
            }
        }
    }

    return { on, off, emit };
})();

// Make Hub available globally during the transition period.
// Once all modules use ES imports, this can be removed.
window.Hub = Hub;

// IME composition guard: returns true when a keydown event is part of an
// active IME composition (e.g. pressing Enter to commit pinyin/English text).
// Also handles Safari/WebKit firing compositionend right before the confirming
// Enter keydown event.
let _lastCompositionEnd = 0;
if (typeof document !== 'undefined') {
    document.addEventListener('compositionend', () => {
        _lastCompositionEnd = performance.now();
    }, true);
}

function isImeComposing(e) {
    if (!e) return false;
    if (e.isComposing || e.keyCode === 229) return true;
    if (e.key === 'Enter' && performance.now() - _lastCompositionEnd < 50) return true;
    return false;
}
window.isImeComposing = isImeComposing;

function setupPanelResize(panel, grip, minWidth, maxWidthRatio) {
    if (!panel || !grip) return;

    let startX = 0;
    let startWidth = 0;
    let dragging = false;

    function widthBounds() {
        const max = Math.max(1, window.innerWidth * maxWidthRatio);
        return { min: Math.min(minWidth, max), max };
    }

    function setWidth(width) {
        const bounds = widthBounds();
        const next = Math.round(Math.max(bounds.min, Math.min(width, bounds.max)));
        panel.style.setProperty('--panel-w', next + 'px');
        grip.setAttribute('aria-valuenow', String(next));
    }

    function updateBounds() {
        const bounds = widthBounds();
        grip.setAttribute('aria-valuemin', String(Math.round(bounds.min)));
        grip.setAttribute('aria-valuemax', String(Math.round(bounds.max)));
        grip.setAttribute('aria-valuenow', String(Math.round(panel.offsetWidth)));
        if (!panel.classList.contains('hidden') && panel.offsetWidth > bounds.max) {
            setWidth(bounds.max);
        }
    }

    function stopResize() {
        if (!dragging) return;
        dragging = false;
        grip.classList.remove('dragging');
        panel.style.transition = '';
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
    }

    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('aria-controls', panel.id);
    grip.setAttribute('tabindex', '0');
    grip.removeAttribute('aria-hidden');
    if (grip.style) grip.style.touchAction = 'none';
    updateBounds();

    grip.addEventListener('pointerdown', event => {
        if (event.button !== undefined && event.button !== 0) return;
        event.preventDefault();
        dragging = true;
        startX = event.clientX;
        startWidth = panel.offsetWidth;
        grip.classList.add('dragging');
        panel.style.transition = 'none';
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('pointermove', event => {
        if (dragging) setWidth(startWidth + startX - event.clientX);
    });
    document.addEventListener('pointerup', stopResize);
    document.addEventListener('pointercancel', stopResize);
    grip.addEventListener('keydown', event => {
        const step = event.shiftKey ? 64 : 16;
        if (event.key === 'ArrowLeft') setWidth(panel.offsetWidth + step);
        else if (event.key === 'ArrowRight') setWidth(panel.offsetWidth - step);
        else return;
        event.preventDefault();
    });
    window.addEventListener?.('resize', updateBounds);
}

function setSidePanelOpen(panelId, open) {
    const panel = document.getElementById(panelId);
    if (!panel) return;
    panel.classList.toggle('hidden', !open);
    panel.inert = !open;

    const toggle = document.getElementById(panelId.replace('-panel', '-toggle'));
    if (toggle) {
        toggle.classList.toggle('active', open);
        toggle.setAttribute('aria-expanded', String(open));
    }
}

function openExclusivePanel(panelId) {
    for (const otherId of ['jobs-panel', 'rules-panel', 'terminal-panel']) {
        if (otherId === panelId) continue;
        const other = document.getElementById(otherId);
        if (!other || other.classList.contains('hidden')) continue;
        if (otherId === 'terminal-panel' && window.closeTerminalPanel) {
            window.closeTerminalPanel();
        } else {
            setSidePanelOpen(otherId, false);
        }
    }
    setSidePanelOpen(panelId, true);
}

window.setupPanelResize = setupPanelResize;
window.setSidePanelOpen = setSidePanelOpen;
window.openExclusivePanel = openExclusivePanel;
