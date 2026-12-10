/* Live tmux output, subscribed to only while its pane is open. */

const TERMINAL_COLORS = [
    '#262626', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#dcdfe4',
    '#5c6370', '#ff7a85', '#b3e88c', '#ffda8a', '#74b9ff', '#d99bff', '#66d9e8', '#ffffff',
];
const TERMINAL_PASTE_LIMIT = 4096;
const TERMINAL_CTRL_C_CONFIRM_MS = 1200;
const TERMINAL_LAYOUT_SETTLE_MS = 220;
const TERMINAL_WIDTH_KEY = 'coagentspace-terminal-width';

let screenSocket = null;
let terminalAgent = '';
let terminalFollow = true;
let terminalWasOnline = false;
let terminalGeneration = 0;
let terminalReconnectTimer = null;
let terminalHasScreen = false;
let terminalInterruptPending = false;
let terminalInterruptTimer = null;
let terminalInputStatusTimer = null;
let terminalIsComposing = false;
let terminalCompositionGeneration = null;
let terminalSuppressedInput = '';
let terminalSuppressedInputTimer = null;
let terminalInitialWidthApplied = false;
let terminalWidthPreferenceSaved = false;
let terminalCurrentCols = 0;
let terminalCurrentRows = 0;

function terminalKeysForEvent(event) {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return null;
    if (event.key === 'Tab' && event.shiftKey) return ['BTab'];

    const namedKeys = {
        ArrowUp: 'Up',
        ArrowDown: 'Down',
        ArrowLeft: 'Left',
        ArrowRight: 'Right',
        Enter: 'Enter',
        Escape: 'Escape',
        Tab: 'Tab',
        Backspace: 'BSpace',
        ' ': 'Space',
    };
    if (namedKeys[event.key]) return [namedKeys[event.key]];
    return null;
}

function terminalPasteWithinLimit(text) {
    return new TextEncoder().encode(text).length <= TERMINAL_PASTE_LIMIT;
}

window.terminalKeysForEvent = terminalKeysForEvent;
window.terminalPasteWithinLimit = terminalPasteWithinLimit;

function terminalWidthForColumns(cols, charWidth, paddingWidth, gripWidth) {
    return Math.ceil(cols * charWidth + paddingWidth + gripWidth);
}

function terminalWidthBounds(viewportWidth = window.innerWidth) {
    const max = Math.floor(viewportWidth * 0.75);
    return { min: Math.min(320, max), max };
}

function setTerminalPaneWidth(width, persist = false) {
    const app = document.getElementById('app');
    if (!app || window.matchMedia('(max-width: 899px)').matches) return null;
    const bounds = terminalWidthBounds();
    const next = Math.round(Math.max(bounds.min, Math.min(width, bounds.max)));
    app.style.setProperty('--terminal-pane-width', next + 'px');
    const grip = document.getElementById('terminal-grip');
    if (grip) grip.setAttribute('aria-valuenow', String(next));
    if (persist) {
        window.localStorage.setItem(TERMINAL_WIDTH_KEY, String(next));
        terminalWidthPreferenceSaved = true;
        terminalInitialWidthApplied = true;
    }
    return next;
}

function terminalCharacterWidth(output) {
    const style = getComputedStyle(output);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    context.font = `${style.fontSize} ${style.fontFamily}`;
    return context.measureText('M').width;
}

function applyInitialTerminalWidth(cols) {
    if (terminalInitialWidthApplied || !Number.isFinite(cols) || cols < 1 ||
        window.matchMedia('(max-width: 899px)').matches) return;
    terminalInitialWidthApplied = true;
    if (terminalWidthPreferenceSaved) {
        const generation = terminalGeneration;
        // Wait for the grid to open before measuring the saved pane width.
        setTimeout(() => {
            if (generation !== terminalGeneration || !terminalHasScreen ||
                !terminalCurrentCols || !terminalCurrentRows ||
                window.matchMedia('(max-width: 899px)').matches ||
                document.getElementById('app').classList.contains('terminal-resizing')) return;
            const size = measureTerminalSize();
            if (size && size.cols !== terminalCurrentCols) {
                sendTerminalSize({ cols: size.cols, rows: terminalCurrentRows });
            }
        }, TERMINAL_LAYOUT_SETTLE_MS);
        return;
    }
    const output = document.getElementById('terminal-output');
    const style = getComputedStyle(output);
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const grip = document.getElementById('terminal-grip');
    const panel = document.getElementById('terminal-panel');
    const trim = (grip?.getBoundingClientRect().width || 0) + parseFloat(getComputedStyle(panel).borderLeftWidth);
    const charWidth = terminalCharacterWidth(output);
    if (!charWidth) return;
    setTerminalPaneWidth(terminalWidthForColumns(cols, charWidth, padding, trim));
}

function terminalColor(code) {
    if (code < TERMINAL_COLORS.length) return TERMINAL_COLORS[code];
    if (code >= 232 && code <= 255) {
        const gray = 8 + (code - 232) * 10;
        return `rgb(${gray},${gray},${gray})`;
    }
    if (code >= 16 && code <= 231) {
        const value = code - 16;
        const component = [0, 95, 135, 175, 215, 255];
        return `rgb(${component[Math.floor(value / 36)]},${component[Math.floor(value / 6) % 6]},${component[value % 6]})`;
    }
    return '';
}

function terminalSegments(input) {
    const text = String(input).replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, sequence => sequence.endsWith('m') ? sequence : '')
        .replace(/\x1b(?!\[)/g, '')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '');
    const state = { color: '', background: '', bold: false, dim: false, underline: false };
    const segments = [];
    const sgr = /\x1b\[([0-9;]*)m/g;
    let start = 0;
    let match;

    function append(value) {
        if (!value) return;
        const style = { ...state };
        const previous = segments[segments.length - 1];
        if (previous && Object.keys(style).every(key => previous[key] === style[key])) {
            previous.text += value;
        } else {
            segments.push({ text: value, ...style });
        }
    }

    while ((match = sgr.exec(text)) !== null) {
        append(text.slice(start, match.index));
        const codes = (match[1] || '0').split(';').map(value => Number(value || 0));
        for (let i = 0; i < codes.length; i++) {
            const code = codes[i];
            if (code === 0) Object.assign(state, { color: '', background: '', bold: false, dim: false, underline: false });
            else if (code === 1) state.bold = true;
            else if (code === 2) state.dim = true;
            else if (code === 4) state.underline = true;
            else if (code === 22) { state.bold = false; state.dim = false; }
            else if (code === 24) state.underline = false;
            else if (code === 39) state.color = '';
            else if (code === 49) state.background = '';
            else if (code >= 30 && code <= 37) state.color = terminalColor(code - 30);
            else if (code >= 90 && code <= 97) state.color = terminalColor(code - 90 + 8);
            else if (code >= 40 && code <= 47) state.background = terminalColor(code - 40);
            else if (code >= 100 && code <= 107) state.background = terminalColor(code - 100 + 8);
            else if ((code === 38 || code === 48) && codes[i + 1] === 5) {
                const value = terminalColor(codes[i + 2]);
                if (value) state[code === 38 ? 'color' : 'background'] = value;
                i += 2;
            } else if ((code === 38 || code === 48) && codes[i + 1] === 2) {
                const rgb = codes.slice(i + 2, i + 5).map(value => Math.min(255, Math.max(0, value)));
                state[code === 38 ? 'color' : 'background'] = `rgb(${rgb.join(',')})`;
                i += 4;
            }
        }
        start = sgr.lastIndex;
    }
    append(text.slice(start));
    return segments;
}

function renderTerminalText(text) {
    const output = document.getElementById('terminal-output');
    const wasAtBottom = terminalFollow;
    const previousTop = output.scrollTop;
    const fragment = document.createDocumentFragment();
    for (const segment of terminalSegments(text)) {
        const span = document.createElement('span');
        span.textContent = segment.text;
        span.style.color = segment.color || '';
        span.style.backgroundColor = segment.background || '';
        span.style.fontWeight = segment.bold ? '700' : '';
        span.style.opacity = segment.dim ? '0.65' : '';
        span.style.textDecoration = segment.underline ? 'underline' : '';
        fragment.appendChild(span);
    }
    output.replaceChildren(fragment);
    output.scrollTop = wasAtBottom ? output.scrollHeight : previousTop;
    updateTerminalFollowButton();
}

function isTerminalAgentOnline(name) {
    const pill = document.getElementById(`status-${name}`);
    return Boolean(pill && !pill.classList.contains('offline') && !pill.classList.contains('pending'));
}

function closeScreenSocket() {
    terminalGeneration++;
    clearTerminalInputConfirmation();
    if (terminalInputStatusTimer !== null) clearTimeout(terminalInputStatusTimer);
    terminalInputStatusTimer = null;
    const inputStatus = document.getElementById('terminal-input-status');
    if (inputStatus && document.activeElement === document.getElementById('terminal-ime')) {
        inputStatus.textContent = terminalTypingStatus();
        inputStatus.classList.remove('terminal-input-confirm');
    }
    terminalHasScreen = false;
    terminalCurrentCols = 0;
    terminalCurrentRows = 0;
    if (terminalReconnectTimer !== null) {
        clearTimeout(terminalReconnectTimer);
        terminalReconnectTimer = null;
    }
    if (!screenSocket) return;
    const previous = screenSocket;
    screenSocket = null;
    previous.close();
}

function clearTerminalInputConfirmation() {
    terminalInterruptPending = false;
    if (terminalInterruptTimer !== null) clearTimeout(terminalInterruptTimer);
    terminalInterruptTimer = null;
}

function terminalTypingStatus() {
    const config = window.agentConfig?.[terminalAgent] || {};
    return 'Typing → ' + (config.label || terminalAgent || 'agent');
}

function setTerminalStatus(message) {
    document.getElementById('terminal-status').textContent = message;
}

function getTerminalInputStatus() {
    let status = document.getElementById('terminal-input-status');
    if (status) return status;

    const header = document.querySelector('.terminal-header');
    if (!header) return null;
    status = document.createElement('span');
    status.id = 'terminal-input-status';
    status.className = 'terminal-input-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    header.insertBefore(status, header.querySelector('.terminal-close'));
    return status;
}

function showTerminalInputStatus(message, resetAfterMs = 0) {
    const status = getTerminalInputStatus();
    if (!status) return;
    if (terminalInputStatusTimer !== null) clearTimeout(terminalInputStatusTimer);
    terminalInputStatusTimer = null;
    status.textContent = message;
    status.classList.toggle('terminal-input-confirm', message.startsWith('Press Ctrl+C'));
    if (resetAfterMs) {
        terminalInputStatusTimer = setTimeout(() => {
            terminalInputStatusTimer = null;
            status.textContent = document.activeElement === document.getElementById('terminal-ime')
                ? terminalTypingStatus()
                : '';
        }, resetAfterMs);
    }
}

function sendTerminalKeys(keys) {
    if (!terminalInputReady()) {
        return false;
    }
    try {
        screenSocket.send(JSON.stringify({ type: 'keys', keys }));
        return true;
    } catch {
        return false;
    }
}

function terminalInputReady() {
    const ime = document.getElementById('terminal-ime');
    return document.activeElement === ime && terminalHasScreen
        && screenSocket && screenSocket.readyState === WebSocket.OPEN;
}

function sendTerminalText(text) {
    if (!text) return false;
    if (!terminalPasteWithinLimit(text)) {
        showTerminalInputStatus('Input limited to 4 KB', 1600);
        return false;
    }
    return sendTerminalKeys([{ text }]);
}

function handleTerminalInput(event) {
    const ime = document.getElementById('terminal-ime');
    if (event.isComposing || terminalIsComposing) return;
    const text = ime.value || event.data || '';
    if (!text) return;
    if (terminalSuppressedInput && (event.data === terminalSuppressedInput || text === terminalSuppressedInput)) {
        terminalSuppressedInput = '';
        if (terminalSuppressedInputTimer !== null) clearTimeout(terminalSuppressedInputTimer);
        terminalSuppressedInputTimer = null;
        ime.value = '';
        return;
    }
    ime.value = '';
    sendTerminalText(text);
}

function handleTerminalCompositionStart() {
    terminalIsComposing = true;
    terminalCompositionGeneration = terminalGeneration;
    terminalSuppressedInput = '';
    if (terminalSuppressedInputTimer !== null) clearTimeout(terminalSuppressedInputTimer);
    terminalSuppressedInputTimer = null;
}

function handleTerminalCompositionEnd(event) {
    terminalIsComposing = false;
    const generation = terminalCompositionGeneration;
    terminalCompositionGeneration = null;
    const ime = document.getElementById('terminal-ime');
    const text = typeof event.data === 'string' ? event.data : ime.value;
    ime.value = '';
    if (!text) return;
    terminalSuppressedInput = text;
    if (terminalSuppressedInputTimer !== null) clearTimeout(terminalSuppressedInputTimer);
    terminalSuppressedInputTimer = setTimeout(() => {
        terminalSuppressedInput = '';
        terminalSuppressedInputTimer = null;
    }, 0);
    if (generation === terminalGeneration) sendTerminalText(text);
}

function handleTerminalCtrlC(event) {
    if (window.getSelection?.().toString() || !terminalInputReady()) return;
    event.preventDefault();
    event.stopPropagation();

    if (terminalInterruptPending) {
        clearTimeout(terminalInterruptTimer);
        terminalInterruptTimer = null;
        terminalInterruptPending = false;
        showTerminalInputStatus(
            sendTerminalKeys(['C-c']) ? 'Ctrl+C sent' : 'Terminal input unavailable',
            1200,
        );
        return;
    }

    terminalInterruptPending = true;
    showTerminalInputStatus('Press Ctrl+C again to interrupt', TERMINAL_CTRL_C_CONFIRM_MS);
    terminalInterruptTimer = setTimeout(() => {
        terminalInterruptPending = false;
        terminalInterruptTimer = null;
    }, TERMINAL_CTRL_C_CONFIRM_MS);
}

function handleTerminalKeydown(event) {
    if (event.isComposing || event.keyCode === 229 || event.metaKey || event.altKey) return;
    if (event.ctrlKey) {
        if (event.key.toLowerCase() === 'c' && !event.shiftKey) {
            if (window.getSelection?.().toString()) return;
            if (event.repeat) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            handleTerminalCtrlC(event);
        }
        return;
    }
    const keys = terminalKeysForEvent(event);
    if (keys && sendTerminalKeys(keys)) {
        event.preventDefault();
        event.stopPropagation();
    }
}

function handleTerminalPaste(event) {
    if (document.activeElement !== document.getElementById('terminal-ime')) return;
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    if (!terminalPasteWithinLimit(text)) {
        showTerminalInputStatus('Paste limited to 4 KB', 1600);
        return;
    }
    showTerminalInputStatus(
        sendTerminalKeys([{ text }]) ? 'Pasted to agent' : 'Terminal input unavailable',
        1200,
    );
}

function connectScreenSocket(name) {
    closeScreenSocket();
    const generation = terminalGeneration;
    terminalHasScreen = false;
    terminalInitialWidthApplied = false;
    terminalWasOnline = isTerminalAgentOnline(name);
    const output = document.getElementById('terminal-output');
    output.replaceChildren();
    terminalFollow = true;
    updateTerminalFollowButton();

    if (!terminalWasOnline) {
        setTerminalStatus('Agent is offline');
        return;
    }

    setTerminalStatus('Connecting');
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = window.SESSION_TOKEN || window.__SESSION_TOKEN__ || '';
    const url = `${protocol}//${location.host}/ws/agent/${encodeURIComponent(name)}/screen?token=${encodeURIComponent(token)}`;
    const socket = new WebSocket(url);
    screenSocket = socket;

    socket.onopen = () => {
        if (generation === terminalGeneration && screenSocket === socket) {
            setTerminalStatus('Live');
        }
    };
    socket.onmessage = event => {
        if (generation !== terminalGeneration || screenSocket !== socket) return;
        let payload;
        try { payload = JSON.parse(event.data); } catch { return; }
        if (payload.type === 'screen') {
            terminalHasScreen = true;
            terminalCurrentCols = Number(payload.cols) || terminalCurrentCols;
            terminalCurrentRows = Number(payload.rows) || terminalCurrentRows;
            if (Number.isFinite(Number(payload.cols))) applyInitialTerminalWidth(Number(payload.cols));
            renderTerminalText(payload.data || '');
            setTerminalStatus('Live');
        } else if (payload.type === 'unavailable') {
            terminalHasScreen = false;
            setTerminalStatus(payload.message || 'No live tmux session');
        }
    };
    socket.onerror = () => {
        if (generation === terminalGeneration && screenSocket === socket) setTerminalStatus('Terminal feed unavailable');
    };
    socket.onclose = event => {
        if (generation !== terminalGeneration || screenSocket !== socket) return;
        screenSocket = null;
        terminalHasScreen = false;
        if (event.code === 4003) {
            setTerminalStatus('Reload to reconnect');
            return;
        }
        const panelOpen = !document.getElementById('terminal-panel').classList.contains('hidden');
        if (!panelOpen || terminalAgent !== name || !isTerminalAgentOnline(name)) {
            setTerminalStatus(terminalWasOnline ? 'Terminal feed closed' : 'Agent is offline');
            return;
        }
        setTerminalStatus('Reconnecting in 2s');
        terminalReconnectTimer = setTimeout(() => {
            terminalReconnectTimer = null;
            if (generation === terminalGeneration && screenSocket === null
                && terminalAgent === name
                && !document.getElementById('terminal-panel').classList.contains('hidden')
                && isTerminalAgentOnline(name)) {
                connectScreenSocket(name);
            }
        }, 2000);
    };
}

function measureTerminalSize() {
    const output = document.getElementById('terminal-output');
    if (!output.clientWidth || !output.clientHeight) return null;
    const style = getComputedStyle(output);
    const charWidth = terminalCharacterWidth(output);
    const width = output.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const height = output.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return {
        cols: Math.floor(width / charWidth),
        rows: Math.floor(height / parseFloat(style.lineHeight)),
    };
}

function sendTerminalSize(size) {
    if (!screenSocket || screenSocket.readyState !== WebSocket.OPEN) return false;
    if (!size || size.cols < 1 || size.rows < 1) return false;
    screenSocket.send(JSON.stringify({ type: 'resize', ...size }));
    terminalCurrentCols = size.cols;
    terminalCurrentRows = size.rows;
    return true;
}

function commitTerminalPaneWidth(width) {
    const app = document.getElementById('app');
    app.classList.add('terminal-resizing');
    const next = setTerminalPaneWidth(width, true);
    if (next !== null) {
        const size = measureTerminalSize();
        if (size && size.cols !== terminalCurrentCols) {
            sendTerminalSize({ cols: size.cols, rows: terminalCurrentRows || size.rows });
        }
    }
    app.classList.remove('terminal-resizing');
}

function syncSelectedTerminalAgent() {
    const selected = !document.getElementById('terminal-panel').classList.contains('hidden');
    const dot = document.getElementById('terminal-agent-dot');
    if (dot) {
        const pill = document.getElementById(`status-${terminalAgent}`);
        dot.dataset.state = pill?.classList.contains('needs-input') ? 'needs-input'
            : (isTerminalAgentOnline(terminalAgent) ? 'online' : 'offline');
    }
    document.querySelectorAll('#agent-status .status-pill').forEach(pill => {
        const active = selected && pill.id === `status-${terminalAgent}`;
        pill.classList.toggle('terminal-active', active);
        pill.setAttribute('aria-expanded', String(active));
    });
}

function selectTerminalAgent(name) {
    if (!name) return;
    if (name !== terminalAgent) {
        terminalAgent = name;
        document.getElementById('terminal-agent-name').textContent = (window.agentConfig[name] || {}).label || name;
        connectScreenSocket(name);
    } else if (screenSocket === null && !document.getElementById('terminal-panel').classList.contains('hidden')) {
        connectScreenSocket(name);
    }
    syncSelectedTerminalAgent();
}

function refreshTerminalAgents() {
    if (terminalAgent && !window.agentConfig[terminalAgent]) {
        closeScreenSocket();
        terminalAgent = '';
        document.getElementById('terminal-agent-name').textContent = 'Live terminal';
        setTerminalStatus('Agent is no longer registered');
        syncSelectedTerminalAgent();
        return;
    }
    syncSelectedTerminalAgent();
    if (document.getElementById('terminal-panel').classList.contains('hidden') || !terminalAgent) return;
    const config = window.agentConfig[terminalAgent] || {};
    document.getElementById('terminal-agent-name').textContent = config.label || terminalAgent;
    const online = isTerminalAgentOnline(terminalAgent);
    if (online !== terminalWasOnline) connectScreenSocket(terminalAgent);
}

function openTerminalPanel(name, options = {}) {
    const changePanel = () => {
        window.setSidePanelOpen('terminal-panel', true);
        if (name) selectTerminalAgent(name);
        else selectTerminalAgent(isTerminalAgentOnline(terminalAgent)
            ? terminalAgent
            : Object.keys(window.agentConfig || {}).find(isTerminalAgentOnline));
        if (options.focus) document.getElementById('terminal-ime').focus({ preventScroll: true });
    };
    if (window._preserveScroll) window._preserveScroll(changePanel);
    else changePanel();
}

function toggleAgentTerminal(name) {
    if (!name || !isTerminalAgentOnline(name)) return;
    const panel = document.getElementById('terminal-panel');
    if (!panel.classList.contains('hidden') && terminalAgent === name) {
        closeTerminalPanel();
    } else {
        openTerminalPanel(name, { focus: true });
    }
}

function closeTerminalPanel() {
    const panel = document.getElementById('terminal-panel');
    if (panel.classList.contains('hidden')) return;
    const returnFocus = panel.contains(document.activeElement);
    closeScreenSocket();
    const changePanel = () => {
        window.setSidePanelOpen('terminal-panel', false);
        syncSelectedTerminalAgent();
        if (returnFocus) document.getElementById('status-' + terminalAgent)?.focus({ preventScroll: true });
    };
    if (window._preserveScroll) window._preserveScroll(changePanel);
    else changePanel();
}

function updateTerminalFollowButton() {
    const output = document.getElementById('terminal-output');
    const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 30;
    const button = document.getElementById('terminal-bottom');
    button.classList.toggle('hidden', terminalFollow && atBottom);
}

function terminalFollowBottom() {
    terminalFollow = true;
    const output = document.getElementById('terminal-output');
    output.scrollTop = output.scrollHeight;
    updateTerminalFollowButton();
}

function setupTerminalPanel() {
    const output = document.getElementById('terminal-output');
    const ime = document.getElementById('terminal-ime');
    const panel = document.getElementById('terminal-panel');
    const grip = document.getElementById('terminal-grip');
    const app = document.getElementById('app');
    const savedWidth = Number(window.readCoAgentPreference(TERMINAL_WIDTH_KEY));
    if (savedWidth > 0 && Number.isFinite(savedWidth)) {
        terminalWidthPreferenceSaved = true;
        app.style.setProperty('--terminal-pane-width', savedWidth + 'px');
    }
    output.tabIndex = -1;
    output.addEventListener('click', () => ime.focus({ preventScroll: true }));
    ime.addEventListener('focus', () => {
        panel.classList.add('input-focused');
        showTerminalInputStatus(terminalTypingStatus());
    });
    ime.addEventListener('blur', () => {
        panel.classList.remove('input-focused');
        clearTerminalInputConfirmation();
        if (terminalInputStatusTimer !== null) clearTimeout(terminalInputStatusTimer);
        terminalInputStatusTimer = null;
        showTerminalInputStatus('');
    });
    ime.addEventListener('keydown', handleTerminalKeydown);
    ime.addEventListener('input', handleTerminalInput);
    ime.addEventListener('compositionstart', handleTerminalCompositionStart);
    ime.addEventListener('compositionend', handleTerminalCompositionEnd);
    ime.addEventListener('paste', handleTerminalPaste);
    output.addEventListener('scroll', () => {
        const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 30;
        terminalFollow = atBottom;
        updateTerminalFollowButton();
    });

    let dragging = false;
    let dragStartX = 0;
    let dragStartWidth = 0;
    let dragStartPreference = '';
    grip.addEventListener('pointerdown', event => {
        if (window.matchMedia('(max-width: 899px)').matches || (event.button !== undefined && event.button !== 0)) return;
        event.preventDefault();
        dragging = true;
        dragStartX = event.clientX;
        dragStartWidth = panel.getBoundingClientRect().width;
        dragStartPreference = app.style.getPropertyValue('--terminal-pane-width');
        app.classList.add('terminal-resizing');
        grip.classList.add('dragging');
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'col-resize';
        grip.setPointerCapture?.(event.pointerId);
    });
    grip.addEventListener('pointermove', event => {
        if (dragging) setTerminalPaneWidth(dragStartWidth + dragStartX - event.clientX);
    });
    const endDrag = event => {
        if (!dragging) return;
        dragging = false;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        grip.classList.remove('dragging');
        if (event.type === 'pointerup' && event.clientX !== dragStartX) {
            commitTerminalPaneWidth(dragStartWidth + dragStartX - event.clientX);
        } else {
            app.style.setProperty('--terminal-pane-width', dragStartPreference);
        }
        app.classList.remove('terminal-resizing');
    };
    grip.addEventListener('pointerup', endDrag);
    grip.addEventListener('pointercancel', endDrag);
    grip.addEventListener('keydown', event => {
        const step = event.shiftKey ? 64 : 16;
        if (event.key === 'ArrowLeft') commitTerminalPaneWidth(panel.getBoundingClientRect().width + step);
        else if (event.key === 'ArrowRight') commitTerminalPaneWidth(panel.getBoundingClientRect().width - step);
        else return;
        event.preventDefault();
    });
    // Track geometry without sending tmux updates when the pane opens or changes agents.
    let observedWidth = output.clientWidth;
    new ResizeObserver(() => { observedWidth = output.clientWidth; }).observe(output);
    let beforeViewportResize;
    let viewportResizeTimer = null;
    window.addEventListener('resize', () => {
        if (viewportResizeTimer === null) beforeViewportResize = observedWidth;
        clearTimeout(viewportResizeTimer);
        viewportResizeTimer = setTimeout(() => {
            viewportResizeTimer = null;
            if (!terminalHasScreen || output.clientWidth >= beforeViewportResize) return;
            const current = measureTerminalSize();
            if (current && terminalCurrentCols && current.cols < terminalCurrentCols) {
                sendTerminalSize({ cols: current.cols, rows: terminalCurrentRows || current.rows });
            }
        }, TERMINAL_LAYOUT_SETTLE_MS);
    });
}

window.openTerminalPanel = openTerminalPanel;
window.closeTerminalPanel = closeTerminalPanel;
window.toggleAgentTerminal = toggleAgentTerminal;
window.refreshTerminalAgents = refreshTerminalAgents;
window.terminalFollowBottom = terminalFollowBottom;
document.addEventListener('DOMContentLoaded', setupTerminalPanel);
