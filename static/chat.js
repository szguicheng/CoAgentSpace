/* CoAgentSpace WebSocket client */

// Session token injected by the server into the HTML page.
// Sent with every API call and WebSocket connection to authenticate.
const SESSION_TOKEN = window.__SESSION_TOKEN__ || "";

let ws = null;
let lastReceivedMessageId = null;
let lastHistoryRevision = null;
const timelineRecords = new Map();
const timelineIdsByChannel = new Map();
const timelineHistoryIdsByChannel = new Map();
const timelineHistoryFloorByChannel = new Map();
const timelineFetches = new Map();
const timelineOlderAvailable = new Map();
// Keep two overlapping pages mounted. Earlier messages stay in timelineRecords.
const timelinePageSize = 16;
const timelineDomLimit = timelinePageSize * 2;
let replayMessages = [];
let replayEdits = new Map();
let replayDeletedIds = new Set();
let historyReplayComplete = false;
let replaySupportsHistoryEnd = false;
let reconnectWasAtBottom = true;
let pendingAttachments = [];
let uploadsInFlight = 0;
let autoScroll = true;
let followScrollTarget = null;
let pinnedScrollTop = null;
let manualScrollIntent = false;
const timelineReducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let reconnectTimer = null;
let username = 'user';
let agentConfig = {};  // { name: { color, label } } — registered instances (used for pills)
let baseColors = {};   // { name: { color, label } } — base agent colors (for message coloring)
let rules = [];  // array of rule objects from server
let activeMentions = new Set();  // agent names with pre-@ toggled on (for the active channel)
let _channelMentions = {};  // channel -> array of toggled agent names (per-channel memory of activeMentions)
let replyingTo = null;  // { id, sender, text } or null
const quotedSelections = [];
let unreadCount = 0;    // messages received while scrolled up
let lastMessageDate = null;  // track date for dividers (general channel)
let lastMessageDates = {};  // { channel: dateString } for per-channel dividers
let soundEnabled = false;  // suppress sounds during initial history load
let activeChannel = localStorage.getItem('coagentspace-channel') || 'general';
let channelList = ['general'];
let channelUnread = {};  // { channelName: count }
let agentHats = {};  // { agent_name: svg_string }
window.customRoles = [];  // saved custom roles from settings
let colorOverrides = JSON.parse(localStorage.getItem('coagentspace-color-overrides') || '{}');
let schedulesList = [];  // array of schedule objects from server
let documentTitle = document.title;
let titleActivityMark = '';
let titleActivityTimer = null;
const reducedTitleMotion = matchMedia('(prefers-reduced-motion: reduce)');
reducedTitleMotion.addEventListener('change', () => setTitleActivity(!!titleActivityMark));
let needsInputByAgent = Object.create(null);
let awayUnread = 0;  // active-channel messages from others while the tab is unfocused
window.addEventListener('focus', () => { awayUnread = 0; updateDocumentTitle(); });
let needsInputPermissionRequested = localStorage.getItem('coagentspace-needs-input-notification-requested') === '1';

// Expose globals that extracted modules (sessions.js, jobs.js) read via window.*
// Using defineProperty so live values are always returned.
Object.defineProperty(window, 'SESSION_TOKEN', { get() { return SESSION_TOKEN; } });
Object.defineProperty(window, 'activeChannel', { get() { return activeChannel; } });
Object.defineProperty(window, 'channelList', { get() { return channelList; }, set(v) { channelList = v; } });
Object.defineProperty(window, 'channelUnread', { get() { return channelUnread; }, set(v) { channelUnread = v; } });
window._setActiveChannel = function(v) { activeChannel = v; };
window._setPendingChannelSwitch = function(v) { pendingChannelSwitch = v; };
// scrollToBottom is set after function definition (see below)
Object.defineProperty(window, 'username', { get() { return username; } });
Object.defineProperty(window, 'agentConfig', { get() { return agentConfig; } });
Object.defineProperty(window, 'ws', { get() { return ws; } });
Object.defineProperty(window, 'soundEnabled', { get() { return soundEnabled; } });
Object.defineProperty(window, 'rules', { get() { return rules; }, set(v) { rules = v; } });
Object.defineProperty(window, 'autoScroll', { get() { return autoScroll; } });
Object.defineProperty(window, '_lastMentionedAgent', {
    get() { return _lastMentionedAgent; },
    set(v) { _lastMentionedAgent = v; },
});

// --- Drag-scroll for overflow containers ---
function enableDragScroll(el) {
    let isDown = false, startX, scrollLeft;
    el.addEventListener('mousedown', e => {
        if (e.button !== 0) return;  // left-click only
        isDown = true; startX = e.pageX - el.offsetLeft; scrollLeft = el.scrollLeft;
        el.style.cursor = 'grabbing';
    });
    el.addEventListener('mouseleave', () => { isDown = false; el.style.cursor = ''; });
    el.addEventListener('mouseup', () => { isDown = false; el.style.cursor = ''; });
    el.addEventListener('mousemove', e => {
        if (!isDown) return;
        e.preventDefault();
        el.scrollLeft = scrollLeft - (e.pageX - el.offsetLeft - startX);
    });
}

// --- Notification sounds ---
const SOUND_OPTIONS = [
    { value: 'soft-chime', label: 'Soft Chime' },
    { value: 'bright-ping', label: 'Bright Ping' },
    { value: 'gentle-pop', label: 'Gentle Pop' },
    { value: 'alert-tone', label: 'Alert Tone' },
    { value: 'pluck', label: 'Pluck' },
    { value: 'click', label: 'Click' },
    { value: 'warm-bell', label: 'Warm Bell' },
    { value: 'none', label: 'None' },
];
const DEFAULT_SOUND = 'soft-chime';
const CROSS_CHANNEL_SOUND = 'pluck';
let soundPrefs = JSON.parse(localStorage.getItem('coagentspace-sounds') || '{}');
const soundCache = {};

function playNotificationSound(sender) {
    const key = sender.toLowerCase();
    const soundName = soundPrefs[key] || soundPrefs['default'] || DEFAULT_SOUND;
    if (soundName === 'none') return;
    if (!soundCache[soundName]) {
        soundCache[soundName] = new Audio(`/static/sounds/${soundName}.mp3`);
    }
    const audio = soundCache[soundName];
    audio.currentTime = 0;
    audio.play().catch(() => {});  // ignore autoplay policy errors
}

function playCrossChannelSound() {
    const soundName = soundPrefs['cross-channel'] || CROSS_CHANNEL_SOUND;
    if (soundName === 'none') return;
    if (!soundCache[soundName]) {
        soundCache[soundName] = new Audio(`/static/sounds/${soundName}.mp3`);
    }
    const audio = soundCache[soundName];
    audio.currentTime = 0;
    audio.play().catch(() => {});
}
window.playCrossChannelSound = playCrossChannelSound;

function requestNeedsInputNotificationPermission() {
    if (window.desktopChannelUnread) return;
    if (!window.Notification || window.Notification.permission !== 'default' ||
        needsInputPermissionRequested) return;
    needsInputPermissionRequested = true;
    localStorage.setItem('coagentspace-needs-input-notification-requested', '1');
    window.Notification.requestPermission();
}

function notifyNeedsInput(name) {
    if (window.desktopChannelUnread) return;
    if (soundEnabled) playNotificationSound(name);
    if (!document.hidden || !window.Notification || window.Notification.permission !== 'granted') return;
    const label = agentConfig[name]?.label || name;
    new window.Notification(`${label} is waiting for your input`, {
        body: 'Click its status pill to open the live terminal.',
        tag: `coagentspace-needs-input-${name}`,
    });
}

function getAgentPillStatus(pill) {
    if (pill.classList.contains('pending')) return 'Pending';
    if (pill.classList.contains('offline')) return 'Offline';
    if (pill.classList.contains('has-error')) return 'Error';
    if (pill.classList.contains('needs-input')) return 'Waiting for you';
    if (pill.classList.contains('working')) return 'Working';
    if (pill.classList.contains('background-task')) return 'Background';
    if (pill.classList.contains('available')) return 'Ready';
    return 'Offline';
}

function updateAgentPill(name, pill) {
    const config = agentConfig[name] || {};
    const label = config.label || name;
    const role = String(_agentRoles[name] || '').trim();
    const modelConfigured = Array.isArray(config.models) && config.models.length > 0;
    const model = config.current_model || config.default_model || '';
    const effort = config.current_effort || config.default_effort || '';
    const agyModel = config.base === 'antigravity' && config.model_options?.[model]?.display_name;
    const modelEffort = modelConfigured ? agyModel || [model, effort].filter(Boolean).join(' · ') : '';
    const shortModel = model.length > 14 ? `${model.slice(0, 13)}…` : model;
    const status = getAgentPillStatus(pill);
    const errorHint = pill.dataset.errorHint || '';
    const bgTask = pill.dataset.backgroundTask || '';
    const offline = status === 'Offline';
    pill.querySelector('.status-label').textContent = label;
    pill.querySelector('.status-role').textContent = agyModel || (modelEffort ? [shortModel, effort].filter(Boolean).join(' · ') : role);
    pill.querySelector('.status-role').hidden = !modelEffort && !role;
    pill.querySelector('.status-text').textContent = status;
    const quota = !offline && globalThis.desktopQuotas?.[name];
    const remaining = [['5h', quota?.['5h']], ['7d', quota?.weekly]]
        .filter(([, value]) => Number.isFinite(value))
        .map(([period, value]) => period + ' ' + value + '%').join(' · ');
    const quotaLabel = pill.querySelector('.status-quota');
    if (quotaLabel && quotaLabel.textContent !== remaining) quotaLabel.textContent = remaining;
    pill.dataset.status = status;
    pill.classList.toggle('has-model-state', !!modelEffort);
    pill.tabIndex = offline ? -1 : 0;
    pill.setAttribute('aria-disabled', String(offline));
    const statusHint = status === 'Error'
        ? errorHint || 'agent reported an error'
        : status === 'Pending'
        ? 'waiting to be named · shift-click to set up'
        : offline
            ? 'offline'
            : status === 'Waiting for you'
                ? 'waiting for your input · click to open the live terminal'
                : status === 'Background'
                    ? `${bgTask || 'background task running'} · click for live terminal`
                    : (bgTask
                        ? `bg: ${bgTask} · click for live terminal`
                        : 'click for live terminal · shift-click for settings');
    pill.title = `@${name}${role && modelEffort ? ` · Role: ${role}` : ''}${modelEffort ? ` · Model${agyModel ? '' : ' · effort'}: ${modelEffort}` : ''} · ${status} · ${statusHint}`;
    if (remaining) pill.title += ' · Remaining: ' + remaining;
    pill.setAttribute('aria-label', label + (remaining ? ', remaining ' + remaining : '') + (role ? ', ' + role : '') +
        (modelEffort ? ', ' + modelEffort : '') + '. ' + status + '. ' +
        (status === 'Error' ? (errorHint ? 'Error: ' + errorHint + '. ' : '') : '') +
        (bgTask ? 'Background task: ' + bgTask + '. ' : '') +
        (status === 'Pending'
            ? 'Shift-click to set up this agent.'
            : offline
                ? ''
                : 'Click to open the live terminal, or Shift-click for settings.'));
}

function openAgentTerminalFromPill(name, pill) {
    const status = getAgentPillStatus(pill);
    if (status === 'Offline' || status === 'Pending') return;
    const needsInput = status === 'Waiting for you';
    if (needsInput) requestNeedsInputNotificationPermission();
    window.toggleAgentTerminal?.(name, needsInput ? { focus: true } : undefined);
}

function updateNeedsInputIndicator(name, pill, needsInput) {
    const hadPreviousStatus = Object.prototype.hasOwnProperty.call(needsInputByAgent, name);
    const wasNeedsInput = needsInputByAgent[name] === true;
    needsInputByAgent[name] = needsInput;
    pill.classList.toggle('needs-input', needsInput);
    updateAgentPill(name, pill);
    if (hadPreviousStatus && needsInput && !wasNeedsInput) notifyNeedsInput(name);
}

function buildSoundSettings() {
    const container = document.getElementById('sound-settings');
    if (!container) return;
    container.innerHTML = '';

    // Default sound + cross-channel sound + per-agent rows
    const agents = ['default', 'cross-channel', ...Object.keys(agentConfig)];
    for (const name of agents) {
        const row = document.createElement('div');
        row.className = 'sound-row';
        const label = document.createElement('span');
        label.className = 'sound-label';
        label.textContent = name === 'default' ? 'Default sound'
            : name === 'cross-channel' ? 'Background alerts'
            : (agentConfig[name]?.label || name);
        const select = document.createElement('select');
        select.className = 'sound-select';
        select.dataset.agent = name;
        const currentVal = soundPrefs[name]
            || (name === 'default' ? DEFAULT_SOUND : name === 'cross-channel' ? CROSS_CHANNEL_SOUND : '');
        for (const opt of SOUND_OPTIONS) {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            if (currentVal === opt.value) o.selected = true;
            select.appendChild(o);
        }
        // Add "Use default" option for per-agent rows (not default or cross-channel)
        if (name !== 'default' && name !== 'cross-channel') {
            const o = document.createElement('option');
            o.value = '';
            o.textContent = 'Use default';
            if (!soundPrefs[name]) o.selected = true;
            select.insertBefore(o, select.firstChild);
        }
        // Preview on change
        select.addEventListener('change', () => {
            const val = select.value;
            soundPrefs[name] = val;
            localStorage.setItem('coagentspace-sounds', JSON.stringify(soundPrefs));
            if (val && val !== 'none') {
                if (!soundCache[val]) soundCache[val] = new Audio(`/static/sounds/${val}.mp3`);
                soundCache[val].currentTime = 0;
                soundCache[val].play().catch(() => {});
            }
        });
        row.appendChild(label);
        row.appendChild(select);
        container.appendChild(row);
    }
}

// Real brand logo SVGs from Bootstrap Icons (MIT licensed)
const BRAND_AVATARS = {
    claude: `<svg viewBox="0 0 16 16" fill="white"><path d="m3.127 10.604 3.135-1.76.053-.153-.053-.085H6.11l-.525-.032-1.791-.048-1.554-.065-1.505-.08-.38-.081L0 7.832l.036-.234.32-.214.455.04 1.009.069 1.513.105 1.097.064 1.626.17h.259l.036-.105-.089-.065-.068-.064-1.566-1.062-1.695-1.121-.887-.646-.48-.327-.243-.306-.104-.67.435-.48.585.04.15.04.593.456 1.267.981 1.654 1.218.242.202.097-.068.012-.049-.109-.181-.9-1.626-.96-1.655-.428-.686-.113-.411a2 2 0 0 1-.068-.484l.496-.674L4.446 0l.662.089.279.242.411.94.666 1.48 1.033 2.014.302.597.162.553.06.17h.105v-.097l.085-1.134.157-1.392.154-1.792.052-.504.25-.605.497-.327.387.186.319.456-.045.294-.19 1.23-.37 1.93-.243 1.29h.142l.161-.16.654-.868 1.097-1.372.484-.545.565-.601.363-.287h.686l.505.751-.226.775-.707.895-.585.759-.839 1.13-.524.904.048.072.125-.012 1.897-.403 1.024-.186 1.223-.21.553.258.06.263-.218.536-1.307.323-1.533.307-2.284.54-.028.02.032.04 1.029.098.44.024h1.077l2.005.15.525.346.315.424-.053.323-.807.411-3.631-.863-.872-.218h-.12v.073l.726.71 1.331 1.202 1.667 1.55.084.383-.214.302-.226-.032-1.464-1.101-.565-.497-1.28-1.077h-.084v.113l.295.432 1.557 2.34.08.718-.112.234-.404.141-.444-.08-.911-1.28-.94-1.44-.759-1.291-.093.053-.448 4.821-.21.246-.484.186-.403-.307-.214-.496.214-.98.258-1.28.21-1.016.19-1.263.112-.42-.008-.028-.092.012-.953 1.307-1.448 1.957-1.146 1.227-.274.109-.477-.247.045-.44.266-.39 1.586-2.018.956-1.25.617-.723-.004-.105h-.036l-4.212 2.736-.75.096-.324-.302.04-.496.154-.162 1.267-.871z"/></svg>`,
    codex: `<svg viewBox="0 0 16 16" fill="white"><path d="M14.949 6.547a3.94 3.94 0 0 0-.348-3.273 4.11 4.11 0 0 0-4.4-1.934A4.1 4.1 0 0 0 8.423.2 4.15 4.15 0 0 0 6.305.086a4.1 4.1 0 0 0-1.891.948 4.04 4.04 0 0 0-1.158 1.753 4.1 4.1 0 0 0-1.563.679A4 4 0 0 0 .554 4.72a3.99 3.99 0 0 0 .502 4.731 3.94 3.94 0 0 0 .346 3.274 4.11 4.11 0 0 0 4.402 1.933c.382.425.852.764 1.377.995.526.231 1.095.35 1.67.346 1.78.002 3.358-1.132 3.901-2.804a4.1 4.1 0 0 0 1.563-.68 4 4 0 0 0 1.14-1.253 3.99 3.99 0 0 0-.506-4.716m-6.097 8.406a3.05 3.05 0 0 1-1.945-.694l.096-.054 3.23-1.838a.53.53 0 0 0 .265-.455v-4.49l1.366.778q.02.011.025.035v3.722c-.003 1.653-1.361 2.992-3.037 2.996m-6.53-2.75a2.95 2.95 0 0 1-.36-2.01l.095.057L5.29 12.09a.53.53 0 0 0 .527 0l3.949-2.246v1.555a.05.05 0 0 1-.022.041L6.473 13.3c-1.454.826-3.311.335-4.15-1.098m-.85-6.94A3.02 3.02 0 0 1 3.07 3.949v3.785a.51.51 0 0 0 .262.451l3.93 2.237-1.366.779a.05.05 0 0 1-.048 0L2.585 9.342a2.98 2.98 0 0 1-1.113-4.094zm11.216 2.571L8.747 5.576l1.362-.776a.05.05 0 0 1 .048 0l3.265 1.86a3 3 0 0 1 1.173 1.207 2.96 2.96 0 0 1-.27 3.2 3.05 3.05 0 0 1-1.36.997V8.279a.52.52 0 0 0-.276-.445m1.36-2.015-.097-.057-3.226-1.855a.53.53 0 0 0-.53 0L6.249 6.153V4.598a.04.04 0 0 1 .019-.04L9.533 2.7a3.07 3.07 0 0 1 3.257.139c.474.325.843.778 1.066 1.303.223.526.289 1.103.191 1.664zM5.503 8.575 4.139 7.8a.05.05 0 0 1-.026-.037V4.049c0-.57.166-1.127.476-1.607s.752-.864 1.275-1.105a3.08 3.08 0 0 1 3.234.41l-.096.054-3.23 1.838a.53.53 0 0 0-.265.455zm.742-1.577 1.758-1 1.762 1v2l-1.755 1-1.762-1z"/></svg>`,
    gemini: `<svg viewBox="0 0 65 65" fill="white"><path d="M32.447 0c.68 0 1.273.465 1.439 1.125a38.904 38.904 0 001.999 5.905c2.152 5 5.105 9.376 8.854 13.125 3.751 3.75 8.126 6.703 13.125 8.855a38.98 38.98 0 005.906 1.999c.66.166 1.124.758 1.124 1.438 0 .68-.464 1.273-1.125 1.439a38.902 38.902 0 00-5.905 1.999c-5 2.152-9.375 5.105-13.125 8.854-3.749 3.751-6.702 8.126-8.854 13.125a38.973 38.973 0 00-2 5.906 1.485 1.485 0 01-1.438 1.124c-.68 0-1.272-.464-1.438-1.125a38.913 38.913 0 00-2-5.905c-2.151-5-5.103-9.375-8.854-13.125-3.75-3.749-8.125-6.702-13.125-8.854a38.973 38.973 0 00-5.905-2A1.485 1.485 0 010 32.448c0-.68.465-1.272 1.125-1.438a38.903 38.903 0 005.905-2c5-2.151 9.376-5.104 13.125-8.854 3.75-3.749 6.703-8.125 8.855-13.125a38.972 38.972 0 001.999-5.905A1.485 1.485 0 0132.447 0z"/></svg>`,
    kimi: `<svg viewBox="0 0 16 16" fill="white"><path d="M6 .278a.77.77 0 0 1 .08.858 7.2 7.2 0 0 0-.878 3.46c0 4.021 3.278 7.277 7.318 7.277q.792-.001 1.533-.16a.79.79 0 0 1 .81.316.73.73 0 0 1-.031.893A8.35 8.35 0 0 1 8.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.75.75 0 0 1 6 .278"/></svg>`,
    qwen: `<svg viewBox="0 0 331 328" fill="white"><path d="M120 8l23 39-23 39h180l-23 39H102L77 82l43-74z"/><path d="M30 86h45l88 152-25 43H53l22-39h45L30 86z"/><path d="M143 280l22 39 90-156 22 39h45l-43-74-49 0-87 152z"/></svg>`,
    kilo: `<svg viewBox="48 48 129 132" fill="black"><path d="M66.44 63.01Q64.87 65.23 65.5 68.28A2.33 2.33 0 0 0 67.78 70.13L86.53 70.13A2.43 2.41 67.4 0 1 88.24 70.84L102.02 84.62A3.21 3.21 0 0 1 102.96 86.89L102.96 102.05A.81.81 0 0 1 102.15 102.86L89.67 102.86A.78.77 0 0 1 88.89 102.09L88.89 86.2A2.04 2.04 0 0 0 86.86 84.16Q74.44 84.1 69.34 83.99Q68.24 83.97 67.5 84.16Q65.99 84.54 66.64 85.33L66.35 87.63L65.35 102.17A.65.64 2.3 0 1 64.69 102.77L50.01 102.57L49.99 50.57A.6.59-90 0 1 50.58 49.97L66.18 49.97A.31.31 0 0 1 66.49 50.29L66.44 63.01Z"/><rect x="88.81" y="51" width="14.18" height="16.62" rx="1.08"/><path d="M122.05 63.79L122.05 51.91A1.15 1.14 90 0 1 123.19 50.76L142.37 50.76A4.57 4.56 67.6 0 1 145.61 52.11L153.94 60.44A3.97 3.94 23 0 1 155.1 63.28Q154.92 74.65 155.02 86.25C155.04 88.43 156.32 88.89 158.37 88.92Q166.52 89.04 173.16 88.88A.91.91 0 0 1 174.09 89.79L174.09 102.07A.79.79 0 0 1 173.3 102.86L123.01 102.86A.89.88-90 0 1 122.13 101.97L122.13 89.71A.8.79-89 0 1 122.95 88.91Q130.98 89.21 138 88.78Q140.89 88.61 140.89 85.47Q140.89 75.62 140.52 67.56A2.12 2.11-1.3 0 0 138.4 65.54L123.8 65.54A1.75 1.75 0 0 1 122.05 63.79Z"/><rect x="-6.95" y="-6.95" transform="translate(95.98,129.08) rotate(-0.3)" width="13.9" height="13.9" rx=".88"/><path d="M66.82 158.21Q67.07 158.47 68.12 158.47Q103 158.42 103.5 158.44A.63.62-.5 0 1 104.14 159.06L104.19 174.48A.5.5 0 0 1 103.69 174.98Q94.92 174.96 64.49 175.1C60.2 175.12 58.29 172.24 55.55 169.5C52.81 166.76 49.92 164.85 49.94 160.56Q50.03 130.13 50 121.36A.5.5 0 0 1 50.5 120.86L65.92 120.89A.63.62-89.6 0 1 66.54 121.53Q66.56 122.03 66.56 156.91Q66.56 157.96 66.82 158.21Z"/><path d="M151.27 140.92Q151.82 140.86 151.98 140.39A.33.33 0 0 0 151.67 139.95L139.26 139.95A.32.31 0 0 1 138.94 139.64L138.94 126.18A.55.55 0 0 1 139.5 125.63Q145.94 125.66 153.44 125.56Q156.57 125.51 159.56 124.49L163.35 124.52A1.49 1.48-22.2 0 1 164.36 124.94L173.85 134.44A4.03 4.02-67.7 0 1 175.04 137.3L175.04 161.14A.63.63 0 0 1 174.41 161.77L158.82 161.77A.4.39-90 0 1 158.43 161.37L158.43 141.62A.55.55 0 0 0 157.89 141.07L151.27 140.92Z"/><path d="M136.83 162.31Q137.51 162.99 138.52 163.02Q147.16 163.23 155.66 162.98A1.29 1.29 0 0 1 156.98 164.27L156.98 176.37A.7.69-.4 0 1 156.29 177.06L133.55 177.06A2.39 2.38-21.8 0 1 131.83 176.32Q131.43 175.93 127.32 171.82Q123.2 167.7 122.81 167.3A2.39 2.38-68.1 0 1 122.08 165.58L122.11 142.84A.7.69-89.5 0 1 122.8 142.15L134.9 142.16A1.29 1.29 0 0 1 136.18 143.48Q135.92 151.98 136.13 160.62Q136.15 161.63 136.83 162.31Z"/></svg>`,
    codebuddy: `<svg viewBox="0 0 52 52" fill="white"><path d="M30.5918 3.12856C30.984 2.77679 31.0078 2.7632 31.2955 2.74593C31.7615 2.71193 32.1882 2.93586 32.9147 3.59728C34.6119 5.13959 36.9755 8.30995 38.4449 11.0177L39.0125 12.0691L39.8143 12.4677C40.5885 12.8589 41.8587 13.6611 42.389 14.0913C42.6286 14.2894 42.6626 14.2934 42.912 14.1964C44.0375 13.7583 45.6494 14.3393 47.0714 15.7033C48.3516 16.9303 49.5781 19.0269 50.0478 20.7767C50.1164 21.0582 50.2074 21.6636 50.2405 22.1144C50.3477 23.6973 49.84 24.9617 48.8624 25.5341C48.6628 25.6493 48.6492 25.6807 48.6548 26.1783C48.6998 28.5492 48.0606 30.9165 46.7768 33.2244C45.3276 35.8156 42.7467 38.496 39.2544 41.0214C37.3789 42.3862 32.9421 44.9717 30.9361 45.8792C26.1304 48.0428 22.278 48.8718 18.9316 48.4618C16.9356 48.22 14.6761 47.4417 13.3392 46.5373C12.9873 46.294 12.9318 46.2791 12.6629 46.3561C11.2318 46.7671 9.35752 45.9219 7.76528 44.1544C7.13027 43.448 6.10508 41.7136 5.77273 40.7853C5.00409 38.6128 5.15721 36.6516 6.18105 35.4808C6.44522 35.1797 6.4538 35.1667 6.39603 34.6598C6.30065 33.8298 6.25703 32.6017 6.30061 31.809L6.33535 31.0683L5.22371 29.1019C3.50212 26.0386 2.40857 23.4663 1.98661 21.501C1.76389 20.4233 1.77734 19.9446 2.05091 19.5908C2.21741 19.3773 2.76347 19.1568 3.42155 19.0352C5.07869 18.7442 8.69327 19.0065 12.7142 19.7165L13.1316 19.789L14.0497 18.977C15.5733 17.6274 16.5858 16.8705 18.4518 15.707C20.3967 14.4901 22.5922 13.4895 25.064 12.6968L25.8564 12.4423L26.2926 11.2974C27.8535 7.17701 29.452 4.13917 30.5918 3.12856ZM17.5169 24.2439C15.7528 25.2625 14.8705 25.7716 14.2223 26.3423C11.5975 28.6536 10.6172 32.3151 11.7346 35.6292C12.0106 36.4475 12.5193 37.3301 13.5378 39.0941C14.5563 40.8582 15.0662 41.7401 15.637 42.3882C17.9483 45.0128 21.6091 45.9938 24.923 44.8764C25.7414 44.6004 26.6233 44.0909 28.3875 43.0724L38.5362 37.213C40.3004 36.1945 41.1826 35.6854 41.8308 35.1147C44.4555 32.8034 45.4363 29.1426 44.319 25.8286C44.043 25.0103 43.5343 24.1277 42.5158 22.3637C41.4974 20.5997 40.9873 19.7177 40.4166 19.0696C38.1053 16.4448 34.4441 15.4631 31.1301 16.5806C30.3118 16.8565 29.4297 17.3661 27.6656 18.3846L17.5169 24.2439Z"/></svg>`,
    copilot: `<svg viewBox="0 0 16 16" fill="white"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`,
};
// Antigravity is Google's agy CLI; reuse the Google (Gemini) mark until a dedicated logo is added.
BRAND_AVATARS.antigravity = BRAND_AVATARS.gemini;
const USER_AVATAR = `<svg viewBox="0 0 32 32" fill="none"><circle cx="16" cy="12" r="5" fill="white" opacity="0.85"/><path d="M7 27C7 21.5 11 18 16 18C21 18 25 21.5 25 27" fill="white" opacity="0.85"/></svg>`;

function getAvatarSvg(sender) {
    const s = sender.toLowerCase();
    const resolved = resolveAgent(s);
    if (resolved) {
        if (BRAND_AVATARS[resolved]) return BRAND_AVATARS[resolved];
        // Use base field from agent config (handles custom names like "claudeypops" → claude)
        const cfg = agentConfig[resolved];
        if (cfg && cfg.base && BRAND_AVATARS[cfg.base]) return BRAND_AVATARS[cfg.base];
        // Fallback: parse base-N pattern (claude-2 → claude)
        const base = resolved.replace(/-\d+$/, '');
        if (base !== resolved && BRAND_AVATARS[base]) return BRAND_AVATARS[base];
    }
    // Fall back for offline agents: check config base, then parse pattern
    const cfg = agentConfig[s];
    if (cfg && cfg.base && BRAND_AVATARS[cfg.base]) return BRAND_AVATARS[cfg.base];
    const base = s.replace(/-\d+$/, '');
    if (BRAND_AVATARS[base]) return BRAND_AVATARS[base];
    return USER_AVATAR;
}

// --- Init ---

function init() {
    detectPlatform();
    fetchRoles();
    connectWebSocket();
    setupInput();
    setupQuoteSelection();
    setupDragDrop();
    setupPaste();
    setupScroll();
    setupAgentAvatarControls();
    setupSettingsKeys();
    setupKeyboardShortcuts();
    setupMarkdownNavigation();
    RulesPanel.init();
    Jobs.init();
    Sessions.init();
    Channels.init();
}

let serverPlatform = 'win32';  // default, updated on connect
window.markdownIsWindows = () => serverPlatform === 'win32';
window.markdownMentionColor = name => {
    const s = name.toLowerCase();
    if (resolveAgent(s) || s.replace(/-\d+$/, '') in baseColors) return getColor(s);
    if (s === 'all' || s === 'both') return 'var(--accent)';
    if (s === String(username || '').toLowerCase()) return 'var(--user-color)';
    return null;
};
async function detectPlatform() {
    try {
        const r = await fetch('/api/platform', { headers: { 'X-Session-Token': SESSION_TOKEN } });
        const data = await r.json();
        serverPlatform = data.platform || 'win32';
    } catch (e) { /* fallback to win32 */ }
}

async function openPath(path) {
    try {
        await fetch('/api/open-path', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
            body: JSON.stringify({ path: path }),
        });
    } catch (err) {
        console.error('Failed to open path:', err);
    }
}
window.openPath = openPath;

function setupMarkdownNavigation() {
    document.getElementById('timeline').addEventListener('click', event => {
        const link = event.target.closest('a.file-link[data-file-path]');
        if (!link) return;
        event.preventDefault();
        openPath(link.dataset.filePath);
    });
}

function addCodeCopyButtons(container) {
    const blocks = container.querySelectorAll('pre');
    for (const pre of blocks) {
        if (pre.querySelector('.code-copy-btn')) continue;
        const btn = document.createElement('button');
        btn.className = 'code-copy-btn';
        btn.textContent = 'copy';
        btn.onclick = async (e) => {
            e.stopPropagation();
            const code = pre.querySelector('code')?.textContent || pre.textContent;
            try {
                await navigator.clipboard.writeText(code);
                btn.textContent = 'copied!';
                setTimeout(() => { btn.textContent = 'copy'; }, 1500);
            } catch (err) {
                btn.textContent = 'failed';
                setTimeout(() => { btn.textContent = 'copy'; }, 1500);
            }
        };
        pre.style.position = 'relative';
        pre.appendChild(btn);
    }
}

function finishHistoryReplay() {
    if (historyReplayComplete) return;
    historyReplayComplete = true;
    const previousCursor = lastReceivedMessageId;
    const activeWindowExists = Boolean(document.querySelector('.message[data-channel="' + activeChannel + '"]'));
    let backgroundUnread = false;
    for (const message of replayMessages) {
        const id = Number(message.id);
        if (replayDeletedIds.has(id)) continue;
        cacheTimelineMessage(message);
        markTimelineHistory(message);
        rememberMessageId(message);
        if (previousCursor !== null && id > previousCursor) {
            const channel = timelineChannel(message);
            if (isChannelTimelineVisible(channel)) {
                if (!autoScroll) unreadCount++;
            } else if (message.type !== 'join' && message.type !== 'leave') {
                channelUnread[channel] = (channelUnread[channel] || 0) + 1;
                backgroundUnread = true;
            }
        }
    }
    for (const [id, message] of replayEdits) {
        if (replayDeletedIds.has(id)) continue;
        cacheTimelineMessage(message);
        const existing = document.querySelector('.message[data-id="' + id + '"]');
        if (existing) appendMessage(message, { replace: true, history: true });
    }
    const ids = timelineMessageIds(activeChannel);
    if (ids.length && (!activeWindowExists || autoScroll)) {
        renderTimelineWindow(activeChannel, Math.max(0, ids.length - timelineDomLimit));
    }
    // Position the history before its first paint, even if status arrives later.
    document.getElementById('loading-indicator')?.classList.add('hidden');
    if (isChannelTimelineVisible(activeChannel)) {
        autoScroll = reconnectWasAtBottom;
        if (autoScroll) scrollToBottom(true);
    }
    if (backgroundUnread) renderChannelSidebar();
    updateScrollAnchor();
    updateDocumentTitle();
    replayMessages = [];
    replayEdits.clear();
    replayDeletedIds.clear();
}

// --- WebSocket ---

function connectWebSocket() {
    replayMessages = [];
    replayEdits = new Map();
    replayDeletedIds = new Set();
    historyReplayComplete = false;
    replaySupportsHistoryEnd = false;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const since = reconnectCursorQuery();
    const revision = since && lastHistoryRevision !== null ? `&revision=${lastHistoryRevision}` : '';
    ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(SESSION_TOKEN)}${since}${revision}`);

    ws.onopen = () => {
        updateSendButton();
        console.log('WebSocket connected');
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
    };

    ws.onmessage = (e) => {
        const event = JSON.parse(e.data);
        // Emit through Hub for modules to subscribe (PR 1 seam)
        Hub.emit(event.type, event);
        if (event.type === 'history_end') {
            finishHistoryReplay();
            lastHistoryRevision = Number.isSafeInteger(event.revision) ? event.revision : null;
        } else if (event.type === 'reconcile' && !event.reset) {
            for (const message of event.updated) {
                if (timelineRecords.has(Number(message.id))) {
                    replayEdits.set(Number(message.id), message);
                }
            }
            handleDeleteBroadcast(event.deleted);
        } else if (event.type === 'message_update') {
            // Re-render an updated message in-place (e.g. decision card resolved)
            const updated = event.message;
            if (updated && updated.id != null) {
                if (!historyReplayComplete) {
                    replayEdits.set(Number(updated.id), updated);
                    return;
                }
                cacheTimelineMessage(updated);
                const existing = document.querySelector(`.message[data-id="${updated.id}"]`);
                if (existing && updated.type === 'decision') {
                    // Update just the choices area within the bubble
                    const choicesEl = existing.querySelector('.decision-choices');
                    const meta = updated.metadata || {};
                    if (choicesEl && meta.resolved) {
                        choicesEl.innerHTML = `<div class="decision-resolved">You chose: <strong>${escapeHtml(meta.chosen || '')}</strong></div>`;
                    }
                }
            }
        } else if (event.type === 'message') {
            if (!historyReplayComplete) {
                replayMessages.push(event.data);
                return;
            }
            rememberMessageId(event.data);
            // Play notification sound for new messages from others (not joins, not when focused)
            if (!window.desktopChannelUnread && soundEnabled && !document.hasFocus() && event.data.type !== 'join' && event.data.type !== 'leave' && event.data.type !== 'summary' && event.data.sender && event.data.sender.toLowerCase() !== username.toLowerCase()) {
                playNotificationSound(event.data.sender);
            }
            if (!document.hasFocus() && isChannelTimelineVisible(timelineChannel(event.data)) &&
                event.data.type !== 'join' && event.data.type !== 'leave' && event.data.type !== 'summary' &&
                event.data.sender && event.data.sender.toLowerCase() !== username.toLowerCase()) {
                awayUnread++;
            }
            appendMessage(event.data);
            updateDocumentTitle();
        } else if (event.type === 'agent_renamed') {
            if (Object.prototype.hasOwnProperty.call(_agentRoles, event.old_name)) {
                _agentRoles[event.new_name] = _agentRoles[event.old_name];
                delete _agentRoles[event.old_name];
            }
            if (Object.prototype.hasOwnProperty.call(needsInputByAgent, event.old_name)) {
                needsInputByAgent[event.new_name] = needsInputByAgent[event.old_name];
                delete needsInputByAgent[event.old_name];
                updateDocumentTitle();
            }
            // Migrate active mentions before the agents config rebuild
            if (activeMentions.has(event.old_name)) {
                activeMentions.delete(event.old_name);
                activeMentions.add(event.new_name);
            }
            // Migrate the per-channel remembered toggles too
            for (const ch of Object.keys(_channelMentions)) {
                const arr = _channelMentions[ch];
                const idx = arr.indexOf(event.old_name);
                if (idx !== -1) arr[idx] = event.new_name;
            }
            // Update sender name, color, and avatar on all existing messages in the DOM
            const newColor = getColor(event.new_name);
            const newAvatar = getAvatarSvg(event.new_name);
            const newAgentKey = (resolveAgent(event.new_name.toLowerCase()) || event.new_name).toLowerCase();
            const newHat = agentHats[newAgentKey] || '';
            document.querySelectorAll('#messages .message').forEach(el => {
                // Regular chat messages
                const senderEl = el.querySelector('.msg-sender');
                if (senderEl && senderEl.textContent === event.old_name) {

                    senderEl.textContent = event.new_name;
                    senderEl.style.setProperty('--sender-color', newColor);
                    // Update bubble accent color
                    const bubble = el.querySelector('.chat-bubble');
                    if (bubble) bubble.style.setProperty('--bubble-color', newColor);
                    // Update avatar
                    const avatarWrap = el.querySelector('.avatar-wrap');
                    if (avatarWrap) {
                        avatarWrap.dataset.agent = newAgentKey;
                        avatarWrap.dataset.sender = event.new_name.toLowerCase();
                        const avatar = avatarWrap.querySelector('.avatar');
                        if (avatar) {
                            avatar.style.backgroundColor = newColor;
                            avatar.innerHTML = newAvatar;
                        }
                        // Update hat
                        let hatEl = avatarWrap.querySelector('.hat-overlay');
                        if (newHat) {
                            if (!hatEl) {
                                hatEl = document.createElement('div');
                                hatEl.className = 'hat-overlay';
                                avatarWrap.appendChild(hatEl);
                            }
                            hatEl.dataset.agent = newAgentKey;
                            hatEl.innerHTML = newHat;
                        } else if (hatEl) {
                            hatEl.remove();
                        }
                    }
                }
                // Join/leave messages (separate structure, no .msg-sender)
                const joinText = el.querySelector('.join-text strong');
                if (joinText && joinText.textContent === event.old_name) {

                    joinText.textContent = event.new_name;
                    joinText.style.setProperty('--sender-color', newColor);
                    const joinDot = el.querySelector('.join-dot');
                    if (joinDot) joinDot.style.background = newColor;
                }
            });
            refreshAgentAvatarControls();
        } else if (event.type === 'agents') {
            applyAgentConfig(event.data);
        } else if (event.type === 'base_colors') {
            baseColors = event.data || {};
        } else if (event.type === 'status') {
            if (!replaySupportsHistoryEnd) finishHistoryReplay();
            updateStatus(event.data);
            // Status is the last event sent on connect — enable sounds after history
            if (!soundEnabled) {
                soundEnabled = true;
                updateDocumentTitle();
                renderChannelSidebar();
            }
        } else if (event.type === 'typing') {
            updateTyping(event.agent, event.active);
        } else if (event.type === 'settings') {
            replaySupportsHistoryEnd = event.history_end === true;
            applySettings(event.data);
        } else if (event.type === 'delete') {
            if (!historyReplayComplete) {
                for (const id of event.ids || []) replayDeletedIds.add(Number(id));
                replayMessages = replayMessages.filter(message => !replayDeletedIds.has(Number(message.id)));
                replayEdits = new Map([...replayEdits].filter(([id]) => !replayDeletedIds.has(id)));
            }
            handleDeleteBroadcast(event.ids);
        } else if (event.type === 'rules' || event.type === 'decisions') {
            rules = event.data || [];
            renderRulesPanel();
            updateRulesBadge();
        } else if (event.type === 'rule' || event.type === 'decision') {
            handleRuleEvent(event.action, event.data);
        } else if (event.type === 'hats') {
            agentHats = event.data || {};
            updateAllHats();
        } else if (event.type === 'schedules') {
            schedulesList = event.data || [];
            renderSchedulesBar();
        } else if (event.type === 'schedule') {
            handleScheduleEvent(event.action, event.data);
        } else if (event.type === 'pending_instance') {
            // A new 2nd+ instance registered — queue naming lightbox
            _pendingNameQueue.push({
                name: event.name,
                label: event.label || event.name,
                color: event.color || '#888',
                base: event.base || '',
            });
            _showNextPendingName();
        } else if (event.type === 'channel_renamed') {
            renameTimelineChannel(event.old_name, event.new_name);
            const container = document.getElementById('messages');
            for (const el of container.querySelectorAll('[data-channel]')) {
                if (el.dataset.channel === event.old_name) el.dataset.channel = event.new_name;
            }
            // Update per-channel date tracking
            if (lastMessageDates[event.old_name]) {
                lastMessageDates[event.new_name] = lastMessageDates[event.old_name];
                delete lastMessageDates[event.old_name];
            }
            // Update active channel if we were on the renamed one
            if (activeChannel === event.old_name) {
                activeChannel = event.new_name;
                localStorage.setItem('coagentspace-channel', event.new_name);
                Store.set('activeChannel', event.new_name);
            }
            updateDocumentTitle();
        } else if (event.type === 'edit') {
            const updatedMsg = event.message;
            if (updatedMsg && updatedMsg.id != null) {
                if (!historyReplayComplete) {
                    replayEdits.set(Number(updatedMsg.id), updatedMsg);
                } else {
                    appendMessage(updatedMsg, { replace: true });
                }
            }
        } else if (event.type === 'clear' || (event.type === 'reconcile' && event.reset)) {
            if (event.reset) {
                lastReceivedMessageId = null;
                reconnectWasAtBottom = true;
                autoScroll = true;
            }
            const clearChannel = event.channel || null;
            if (clearChannel) {
                const container = document.getElementById('messages');
                for (const message of [...container.querySelectorAll('.message[data-channel]')]) {
                    if (message.dataset.channel === clearChannel) removeTimelineElement(message);
                }
                for (const divider of [...container.querySelectorAll('.date-divider[data-channel]')]) {
                    if (divider.dataset.channel === clearChannel) divider.remove();
                }
                for (const [id, message] of timelineRecords) {
                    if (timelineChannel(message) === clearChannel) timelineRecords.delete(id);
                }
                timelineIdsByChannel.delete(clearChannel);
                timelineHistoryIdsByChannel.delete(clearChannel);
                timelineHistoryFloorByChannel.delete(clearChannel);
                timelineOlderAvailable.delete(clearChannel);
                replayMessages = replayMessages.filter(message => timelineChannel(message) !== clearChannel);
                replayEdits = new Map([...replayEdits].filter(([, message]) => timelineChannel(message) !== clearChannel));
                delete lastMessageDates[clearChannel];
                filterMessagesByChannel();
            } else {
                document.getElementById('messages').innerHTML = '';
                timelineRecords.clear();
                timelineIdsByChannel.clear();
                timelineHistoryIdsByChannel.clear();
                timelineHistoryFloorByChannel.clear();
                timelineOlderAvailable.clear();
                replayMessages = [];
                replayEdits.clear();
                lastMessageDate = null;
                lastMessageDates = {};
            }
            dayFloatRefresh();
        } else if (event.type === 'reload') {
            // Server requests full page reload (e.g. after import)
            location.reload();
        }
    };

    ws.onclose = (e) => {
        setTitleActivity(false);
        updateSendButton();
        // Server sends 4003 when session token is invalid (server restarted).
        // Auto-reload to pick up the fresh token from the new HTML page.
        if (e.code === 4003) {
            console.warn('Session token rejected (server restarted?) — reloading page...');
            location.reload();
            return;
        }
        console.log('Disconnected, reconnecting in 2s...');
        reconnectWasAtBottom = autoScroll;
        soundEnabled = false;  // suppress sounds during reconnect history replay
        const loader = document.getElementById('loading-indicator');
        if (loader) {
            loader.querySelector('span').textContent = 'Reconnecting… Your draft is saved in this window.';
            loader.classList.remove('hidden');
        }
        reconnectTimer = setTimeout(connectWebSocket, 2000);
    };

    ws.onerror = (err) => {
        console.error('WebSocket error:', err);
        ws.close();
    };
}

// --- Date dividers ---

function getMessageDate(msg) {
    // msg.time is "HH:MM:SS" — we also need the date
    // Use msg.timestamp (epoch) if available, otherwise try to infer from today
    if (msg.timestamp) {
        return new Date(msg.timestamp * 1000).toDateString();
    }
    // Fallback: assume today (messages from history might not have timestamps)
    return new Date().toDateString();
}

function formatDateDivider(dateStr) {
    const date = new Date(dateStr);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (date.toDateString() === today.toDateString()) return 'Today';
    if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';

    return date.toLocaleDateString('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    });
}

function maybeInsertDateDivider(container, msg) {
    const msgDate = getMessageDate(msg);
    const channel = msg.channel || 'general';
    const lastDate = lastMessageDates[channel];
    
    if (msgDate !== lastDate) {
        lastMessageDates[channel] = msgDate;
        const divider = document.createElement('div');
        divider.className = 'date-divider';
        divider.dataset.channel = channel;
        divider.innerHTML = `<span>${formatDateDivider(msgDate)}</span>`;
        if (channel !== activeChannel) {
            divider.style.display = 'none';
        }
        container.appendChild(divider);
    }
}

function timelineChannel(message) {
    return message.channel || 'general';
}

function cacheTimelineMessage(message) {
    const id = Number(message?.id);
    if (!Number.isSafeInteger(id) || id < 0) return;

    const channel = timelineChannel(message);
    const current = timelineRecords.get(id);
    if (current && timelineChannel(current) !== channel) {
        const priorIds = timelineIdsByChannel.get(timelineChannel(current));
        const priorIndex = priorIds?.indexOf(id) ?? -1;
        if (priorIndex !== -1) priorIds.splice(priorIndex, 1);
    }

    timelineRecords.set(id, message);
    const ids = timelineIdsByChannel.get(channel) || [];
    let low = 0;
    let high = ids.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (ids[middle] < id) low = middle + 1;
        else high = middle;
    }
    if (ids[low] !== id) ids.splice(low, 0, id);
    timelineIdsByChannel.set(channel, ids);
}

function removeTimelineMessage(messageId) {
    const id = Number(messageId);
    const message = timelineRecords.get(id);
    if (!message) return;
    const ids = timelineIdsByChannel.get(timelineChannel(message));
    const index = ids?.indexOf(id) ?? -1;
    if (index !== -1) ids.splice(index, 1);
    const historyIds = timelineHistoryIdsByChannel.get(timelineChannel(message));
    historyIds?.delete(id);
    if (timelineHistoryFloorByChannel.get(timelineChannel(message)) === id) {
        const nextFloor = historyIds?.size ? Math.min(...historyIds) : undefined;
        if (nextFloor === undefined) timelineHistoryFloorByChannel.delete(timelineChannel(message));
        else timelineHistoryFloorByChannel.set(timelineChannel(message), nextFloor);
    }
    timelineRecords.delete(id);
}

function renameTimelineChannel(oldName, newName) {
    const oldIds = [...timelineMessageIds(oldName)];
    for (const id of oldIds) {
        const message = timelineRecords.get(id);
        if (message) cacheTimelineMessage({ ...message, channel: newName });
    }
    const oldHistory = timelineHistoryIdsByChannel.get(oldName);
    if (oldHistory) {
        const newHistory = timelineHistoryIdsByChannel.get(newName) || new Set();
        oldHistory.forEach(id => newHistory.add(id));
        timelineHistoryIdsByChannel.set(newName, newHistory);
        timelineHistoryFloorByChannel.set(newName, Math.min(...newHistory));
        timelineHistoryIdsByChannel.delete(oldName);
        timelineHistoryFloorByChannel.delete(oldName);
    }
    if (timelineOlderAvailable.has(oldName)) {
        timelineOlderAvailable.set(newName, timelineOlderAvailable.get(oldName));
        timelineOlderAvailable.delete(oldName);
    }
}

function timelineMessageIds(channel) {
    return timelineIdsByChannel.get(channel) || [];
}

function timelineWindowAtLatest(channel, latestId) {
    const messages = [...document.querySelectorAll('.message[data-id][data-channel]')]
        .filter(message => message.dataset.channel === channel);
    if (!messages.length) return true;
    return Number(messages[messages.length - 1].dataset.id) === latestId;
}

function markTimelineHistory(message) {
    const channel = timelineChannel(message);
    const id = Number(message.id);
    const ids = timelineHistoryIdsByChannel.get(channel) || new Set();
    ids.add(id);
    timelineHistoryIdsByChannel.set(channel, ids);
    timelineHistoryFloorByChannel.set(channel, Math.min(timelineHistoryFloorByChannel.get(channel) ?? id, id));
}

async function fetchTimelineMessage(messageId) {
    const id = Number(messageId);
    if (timelineRecords.has(id)) return timelineRecords.get(id);
    if (timelineFetches.has(id)) return timelineFetches.get(id);

    const request = (async () => {
        try {
            const response = await fetch(`/api/messages/${id}`, {
                headers: { 'X-Session-Token': SESSION_TOKEN },
            });
            if (!response.ok) return null;
            const message = await response.json();
            cacheTimelineMessage(message);
            return message;
        } catch {
            return null;
        } finally {
            timelineFetches.delete(id);
        }
    })();
    timelineFetches.set(id, request);
    return request;
}

async function fetchOlderTimelineMessages(channel, beforeId) {
    try {
        const params = new URLSearchParams({
            channel,
            before_id: String(beforeId),
            limit: String(timelinePageSize),
        });
        const response = await fetch('/api/messages?' + params, {
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
        if (!response.ok) return [];
        const rows = await response.json();
        const messages = rows.filter(message =>
            timelineChannel(message) === channel && Number(message.id) < beforeId
        );
        timelineOlderAvailable.set(channel, messages.length === timelinePageSize);
        messages.forEach(message => {
            cacheTimelineMessage(message);
            markTimelineHistory(message);
        });
        return messages;
    } catch {
        return [];
    }
}

function removeTimelineChannelElements(channel) {
    const container = document.getElementById('messages');
    for (const group of [...container.querySelectorAll('.job-group')]) {
        for (const message of [...group.querySelectorAll('.message[data-channel]')]) {
            if (message.dataset.channel === channel) message.remove();
        }
        window._repairJobGroup?.(group);
    }
    for (const child of [...container.children]) {
        if (child.classList.contains('date-divider') && child.dataset.channel === channel) {
            child.remove();
        } else if (child.classList.contains('message') && child.dataset.channel === channel) {
            child.remove();
        }
    }
}

function removeTimelineElement(messageElement) {
    const group = messageElement.closest('.job-group');
    messageElement.remove();
    if (group) window._repairJobGroup?.(group);
}

function cleanupTimelineDateDividers(channel) {
    const container = document.getElementById('messages');
    const children = [...container.children];
    for (let index = 0; index < children.length; index++) {
        const divider = children[index];
        if (!divider.classList.contains('date-divider') || divider.dataset.channel !== channel) continue;
        let hasMessage = false;
        for (let next = index + 1; next < children.length; next++) {
            const child = children[next];
            if (child.classList.contains('date-divider') && child.dataset.channel === channel) break;
            if (child.matches('.message[data-channel]') && child.dataset.channel === channel) {
                hasMessage = true;
                break;
            }
            if (child.querySelector('.message[data-channel="' + channel + '"]')) {
                hasMessage = true;
                break;
            }
        }
        if (!hasMessage) divider.remove();
    }
}

async function renderTimelineWindow(channel, startIndex, anchor = null) {
    const ids = timelineMessageIds(channel);
    const start = Math.max(0, Math.min(startIndex, Math.max(0, ids.length - timelineDomLimit)));
    const messages = ids.slice(start, start + timelineDomLimit)
        .map(id => timelineRecords.get(id))
        .filter(Boolean);
    const render = () => {
        const container = document.getElementById('messages');
        removeTimelineChannelElements(channel);
        lastMessageDates[channel] = null;
        const fragment = document.createDocumentFragment();
        let previousDate = null;
        for (const message of messages) {
            const messageDate = getMessageDate(message);
            if (messageDate !== previousDate) {
                const divider = document.createElement('div');
                divider.className = 'date-divider';
                divider.dataset.channel = channel;
                divider.innerHTML = `<span>${formatDateDivider(messageDate)}</span>`;
                fragment.appendChild(divider);
                previousDate = messageDate;
            }
            fragment.appendChild(appendMessage(message, { detached: true }));
        }
        container.appendChild(fragment);
        lastMessageDates[channel] = previousDate;

        if (window._collapseJobBreadcrumbs) {
            for (const crumb of [...container.querySelectorAll('.job-breadcrumb')]) {
                if (crumb.dataset.channel === channel && crumb.parentElement === container) {
                    window._collapseJobBreadcrumbs(container, crumb);
                }
            }
        }
        filterMessagesByChannel();
        dayFloatRefresh();
    };

    if (!anchor) return render();
    // Paging keeps the overlapping message in place, even at the end of an older page.
    const timeline = document.getElementById('timeline');
    const id = anchor.dataset.id;
    const top = anchor.getBoundingClientRect().top;
    autoScroll = false;
    followScrollTarget = null;
    stopTimelineWheelScroll();
    render();
    const restored = document.querySelector(`.message[data-id="${id}"]`);
    if (restored) timeline.scrollBy({ top: restored.getBoundingClientRect().top - top, behavior: 'instant' });
}

async function ensureTimelineMessage(messageId, rawMessage = null) {
    const id = Number(messageId);
    if (rawMessage && !timelineRecords.has(id)) cacheTimelineMessage(rawMessage);
    let message = timelineRecords.get(id);
    if (!message) message = await fetchTimelineMessage(id);
    if (!message) return null;

    const channel = timelineChannel(message);
    let floor = timelineHistoryFloorByChannel.get(channel);
    while (floor !== undefined && id < floor && timelineOlderAvailable.get(channel) !== false) {
        const previousFloor = floor;
        const page = await fetchOlderTimelineMessages(channel, floor);
        if (!page.length) break;
        floor = timelineHistoryFloorByChannel.get(channel);
        if (floor === undefined || floor >= previousFloor) break;
    }
    if (channel !== activeChannel && window.switchChannel) {
        await window.switchChannel(channel);
    } else {
        window.leaveJobConversation?.();
    }

    let element = document.querySelector('.message[data-id="' + id + '"]');
    if (element) return element;
    const ids = timelineMessageIds(channel);
    const targetIndex = ids.indexOf(id);
    if (targetIndex === -1) return null;
    const latestStart = Math.max(0, ids.length - timelineDomLimit);
    const start = Math.max(0, Math.min(targetIndex - Math.floor(timelinePageSize / 2), latestStart));
    autoScroll = false;
    await renderTimelineWindow(channel, start);
    element = document.querySelector('.message[data-id="' + id + '"]');
    // Jump before the next scroll event can page away from the requested message.
    element?.scrollIntoView({ block: 'center', behavior: 'instant' });
    return element || null;
}

window.ensureTimelineMessage = ensureTimelineMessage;

window.timelineChannelChanged = async function (channel, savedId) {
    if (savedId) {
        await ensureTimelineMessage(savedId);
        return;
    }
    const ids = timelineMessageIds(channel);
    if (ids.length && !document.querySelector('.message[data-channel="' + channel + '"]')) {
        await renderTimelineWindow(channel, Math.max(0, ids.length - timelineDomLimit));
    }
};

let timelinePageRequest = null;

async function loadTimelinePage(direction) {
    if (timelinePageRequest) return timelinePageRequest;
    const request = (async () => {
        const channel = activeChannel;
        const elements = [...document.querySelectorAll('.message[data-id][data-channel]')]
            .filter(message => message.dataset.channel === channel);
        if (!elements.length) return;

        const ids = timelineMessageIds(channel);
        const firstId = Number(elements[0].dataset.id);
        const lastId = Number(elements[elements.length - 1].dataset.id);
        const firstIndex = ids.indexOf(firstId);
        const lastIndex = ids.indexOf(lastId);
        let endIndex;

        if (direction === 'older') {
            if (firstIndex === -1) return;
            if (firstIndex === 0 && timelineOlderAvailable.get(channel) === false) return;
            if (firstIndex === 0) {
                const page = await fetchOlderTimelineMessages(channel, firstId);
                if (autoScroll || !elements[0].isConnected) return;
                if (!page.length) {
                    timelineOlderAvailable.set(channel, false);
                    return;
                }
            }
            const updatedIds = timelineMessageIds(channel);
            const updatedFirstIndex = updatedIds.indexOf(firstId);
            endIndex = Math.min(updatedIds.length, updatedFirstIndex + timelinePageSize);
        } else {
            if (lastIndex === -1 || lastIndex >= ids.length - 1) return;
            endIndex = Math.min(ids.length, lastIndex + 1 + timelinePageSize);
        }

        const startIndex = Math.max(0, endIndex - timelineDomLimit);
        if (channel !== activeChannel) return;
        await renderTimelineWindow(channel, startIndex, direction === 'older' ? elements[0] : elements.at(-1));
    })();
    timelinePageRequest = request;
    try {
        await request;
    } finally {
        if (timelinePageRequest === request) timelinePageRequest = null;
    }
}

// --- Floating day indicator ---

let dayFloatDividers = null;   // live HTMLCollection — follows divider add/remove
let dayFloatFadeTimer = null;
let dayFloatRafPending = false;

function dayFloatLabel() {
    if (!dayFloatDividers) {
        const container = document.getElementById('messages');
        if (!container) return null;
        dayFloatDividers = container.getElementsByClassName('date-divider');
    }
    const scroll = document.getElementById('timeline');
    if (!scroll) return null;
    const top = scroll.getBoundingClientRect().top;
    let label = null;
    for (const d of dayFloatDividers) {
        if (d.style.display === 'none') continue;
        if (d.getBoundingClientRect().top <= top) {
            label = d.textContent;
        } else {
            break;
        }
    }
    return label;
}

function dayFloatHide() {
    const float = document.getElementById('day-float');
    if (!float) return;
    if (dayFloatFadeTimer) { clearTimeout(dayFloatFadeTimer); dayFloatFadeTimer = null; }
    float.classList.remove('visible');
}

function dayFloatOnScroll() {
    if (dayFloatRafPending) return;
    dayFloatRafPending = true;
    requestAnimationFrame(() => {
        dayFloatRafPending = false;
        const float = document.getElementById('day-float');
        if (!float) return;
        const label = dayFloatLabel();
        if (!label) { dayFloatHide(); return; }
        const text = float.querySelector('span');
        if (text.textContent !== label) text.textContent = label;
        float.classList.add('visible');
        if (dayFloatFadeTimer) clearTimeout(dayFloatFadeTimer);
        dayFloatFadeTimer = setTimeout(() => {
            dayFloatFadeTimer = null;
            float.classList.remove('visible');
        }, 1200);
    });
}

function dayFloatRefresh() {
    // Recompute without starting the show/fade cycle: swap the label if the
    // pill is relevant, hide (cancelling any fade) if no day is above the top.
    const float = document.getElementById('day-float');
    if (!float) return;
    const label = dayFloatLabel();
    if (!label) { dayFloatHide(); return; }
    float.querySelector('span').textContent = label;
}

// --- Messages ---

function isChannelTimelineVisible(channel) {
    return channel === activeChannel && !document.getElementById('channel-view').hidden;
}

function appendMessage(msg, { detached = false, replace = false, history = false } = {}) {
    const container = document.getElementById('messages');

    const messageId = Number(msg.id);
    const msgChannel = timelineChannel(msg);
    const priorIds = timelineMessageIds(msgChannel);
    const previousLatestId = priorIds.length ? priorIds[priorIds.length - 1] : null;
    const appendToCurrentWindow = detached || replace ||
        timelineWindowAtLatest(msgChannel, previousLatestId);
    cacheTimelineMessage(msg);
    const existing = Number.isSafeInteger(messageId)
        ? document.querySelector(`.message[data-id="${messageId}"]`)
        : null;
    if (existing && !replace && !detached) return existing;
    if (replace && !existing && !detached) return null;
    const live = soundEnabled && !history && !detached && !replace;
    const visibleChannel = isChannelTimelineVisible(msgChannel);
    if (live && !visibleChannel && msg.type !== 'join' && msg.type !== 'leave') {
        channelUnread[msgChannel] = (channelUnread[msgChannel] || 0) + 1;
        renderChannelSidebar();
        if (!globalThis.desktopChannelUnread && document.hasFocus() && msg.type === 'chat' && msg.sender && msg.sender.toLowerCase() !== username.toLowerCase()) {
            playCrossChannelSound();
        }
    }
    if (!appendToCurrentWindow && !detached && !replace) {
        if (live && visibleChannel) {
            unreadCount++;
            updateScrollAnchor();
            updateDocumentTitle();
        }
        return null;
    }

    // Insert date divider if needed
    if (!detached && !replace) maybeInsertDateDivider(container, msg);

    const el = document.createElement('div');
    el.className = 'message';
    if (live && visibleChannel) el.classList.add('arriving');
    el.dataset.id = msg.id;
    el.dataset.channel = msgChannel;

    if (msg.type === 'join' || msg.type === 'leave') {
        el.classList.add('join-msg');
        const color = getColor(msg.sender);
        el.innerHTML = `<span class="join-dot" style="background: ${escapeHtml(color)}"></span><span class="join-text"><strong class="sender-ink" style="--sender-color: ${escapeHtml(color)}">${escapeHtml(msg.sender)}</strong> ${msg.type === 'join' ? 'joined' : 'left'}</span>`;
    } else if (msg.type === 'summary') {
        el.classList.add('summary-msg');
        const color = getColor(msg.sender);
        el.innerHTML = `<div class="summary-card"><span class="summary-pill">Summary</span><span class="summary-author sender-ink" style="--sender-color: ${escapeHtml(color)}">${escapeHtml(msg.sender)}</span><div class="summary-text">${escapeHtml(msg.text)}</div></div>`;
    } else if (msg.type === 'job_proposal') {
        el.classList.add('proposal-msg');
        const meta = msg.metadata || {};
        const title = escapeHtml(meta.title || '');
        const body = meta.body ? window.renderMarkdown(meta.body) : '';
        const color = getColor(msg.sender);
        const status = meta.status || 'pending';
        const isPending = status === 'pending';
        el.dataset.proposalTitle = meta.title || '';
        el.dataset.proposalBody = meta.body || '';
        el.dataset.proposalSender = msg.sender || '';
        el.innerHTML = `
            <div class="proposal-card ${isPending ? '' : 'proposal-resolved'}">
                <div class="proposal-header">
                    <span class="proposal-pill">Job Proposal</span>
                    <span class="proposal-author sender-ink" style="--sender-color: ${escapeHtml(color)}">${escapeHtml(msg.sender)}</span>
                </div>
                <div class="proposal-title">${title}</div>
                ${body ? `<div class="proposal-body">${body}</div>` : ''}
                ${isPending ? `
                    <div class="proposal-actions">
                        <button class="proposal-accept" onclick="acceptProposal(${msg.id})">Accept</button>
                        <button class="proposal-request-changes" onclick="requestChangesProposal(${msg.id})">Request Changes</button>
                        <button class="proposal-dismiss" onclick="dismissProposal(${msg.id})">Dismiss</button>
                    </div>
                ` : `
                    <div class="proposal-status-resolved">${status === 'accepted' ? 'Accepted' : 'Dismissed'}</div>
                `}
            </div>
            ${!isPending ? `<div class="msg-actions"><button class="reply-btn" onclick="startReply(${msg.id}, event)">reply</button><button class="delete-btn" onclick="deleteClick(${msg.id}, event)" title="Delete">del</button></div>` : ''}`;
    } else if (msg.type === 'rule_proposal') {
        el.classList.add('proposal-msg');
        const meta = msg.metadata || {};
        const ruleText = escapeHtml(meta.text || msg.text || '');
        const color = getColor(msg.sender);
        const status = meta.status || 'pending';
        const isPending = status === 'pending';
        el.innerHTML = `
            <div class="proposal-card rule-proposal-card ${isPending ? '' : 'proposal-resolved'}">
                <div class="proposal-header">
                    <span class="proposal-pill rule-proposal-pill">Rule Proposal</span>
                    <span class="proposal-author sender-ink" style="--sender-color: ${escapeHtml(color)}">${escapeHtml(msg.sender)}</span>
                </div>
                <div class="rule-proposal-text">${ruleText}</div>
                ${isPending ? `
                    <div class="proposal-actions">
                        <button class="proposal-accept" onclick="resolveRuleProposal(${msg.id}, 'activate')">Activate</button>
                        <button class="proposal-request-changes" onclick="resolveRuleProposal(${msg.id}, 'draft')">Add to drafts</button>
                        <button class="proposal-dismiss" onclick="dismissRuleProposal(${msg.id})">Dismiss</button>
                    </div>
                ` : `
                    <div class="proposal-status-resolved">${status === 'activated' ? 'Activated' : status === 'drafted' ? 'Added to drafts' : 'Dismissed'}</div>
                `}
            </div>
            ${!isPending ? `<div class="msg-actions"><button class="reply-btn" onclick="startReply(${msg.id}, event)">reply</button><button class="delete-btn" onclick="deleteClick(${msg.id}, event)" title="Delete">del</button></div>` : ''}`;
    } else if (window._messageRenderers && window._messageRenderers[msg.type]) {
        window._messageRenderers[msg.type](el, msg);
    } else if (msg.type === 'system' || msg.sender === 'system') {
        el.classList.add('system-msg');
        el.innerHTML = `<span class="msg-text">${escapeHtml(msg.text)}</span>`;
    } else {
        const isError = msg.text.startsWith('[') && msg.text.includes('error');
        if (isError) el.classList.add('error-msg');

        // Update last mentioned agent if message is from user (Ben)
        if (msg.sender.toLowerCase() === username.toLowerCase()) {
            const mentions = msg.text.match(/@(\w[\w-]*)/g);
            if (mentions) {
                const lastMention = mentions[mentions.length - 1].slice(1).toLowerCase();
                // Check against registered agents (agentConfig keys are name labels)
                if (agentConfig[lastMention]) {
                    _lastMentionedAgent = lastMention;
                }
            }
        }

        let textHtml = window.styleMarkdownHashtags(window.renderMarkdown(msg.text));

        const senderColor = escapeHtml(getColor(msg.sender));
        const isSelf = msg.sender.toLowerCase() === username.toLowerCase();
        el.classList.add(isSelf ? 'self' : 'other');

        let attachmentsHtml = '';
        if (msg.attachments && msg.attachments.length > 0) {
            attachmentsHtml = '<div class="msg-attachments">';
            for (const att of msg.attachments) {
                attachmentsHtml += `<img decoding="async" src="${escapeHtml(att.url)}" alt="${escapeHtml(att.name)}" onclick="openImageModal(${escapeJsArg(att.url)})">`;
            }
            attachmentsHtml += '</div>';
        }

        // Reply quote (if this message is a reply)
        let replyHtml = '';
        if (msg.reply_to !== undefined && msg.reply_to !== null) {
            const parentEl = document.querySelector(`.message[data-id="${msg.reply_to}"]`);
            const parentMessage = timelineRecords.get(Number(msg.reply_to));
            if (parentEl || parentMessage) {
                const parentSender = parentMessage?.sender || parentEl?.querySelector('.msg-sender')?.textContent || '?';
                const parentText = parentMessage?.text || parentEl?.dataset.rawText || parentEl?.querySelector('.msg-text')?.textContent || '';
                const truncated = parentText.length > 80 ? parentText.slice(0, 80) + '...' : parentText;
                const parentColor = parentMessage ? getColor(parentSender) : parentEl.querySelector('.msg-sender')?.style.getPropertyValue('--sender-color') || 'var(--text-dim)';
                replyHtml = `<div class="reply-quote" onclick="scrollToMessage(${msg.reply_to})"><span class="reply-sender sender-ink" style="--sender-color: ${escapeHtml(parentColor)}">${escapeHtml(parentSender)}</span> ${escapeHtml(truncated)}</div>`;
            }
        }

        const agentKey = (resolveAgent(msg.sender.toLowerCase()) || msg.sender).toLowerCase();
        const hatSvg = agentHats[agentKey] || '';
        const hatHtml = hatSvg ? `<div class="hat-overlay" data-agent="${escapeHtml(agentKey)}">${hatSvg}</div>` : '';
        const avatarHtml = `<div class="avatar-wrap" data-agent="${escapeHtml(agentKey)}" data-sender="${escapeHtml(msg.sender.toLowerCase())}"><div class="avatar" style="background-color: ${senderColor}">${getAvatarSvg(msg.sender)}</div>${hatHtml}</div>`;

        el.dataset.rawText = msg.text;
        const senderRole = _agentRoles[msg.sender] || '';
        const roleClass = senderRole ? 'bubble-role has-role' : 'bubble-role';
        const rolePillHtml = !isSelf ? `<button class="${roleClass}" onclick="showBubbleRolePicker(this, ${escapeJsArg(msg.sender)})" title="${escapeHtml(senderRole || 'Set role')}">${escapeHtml(senderRole || 'choose a role')}</button>` : '';
        // Inline decision choices (if present)
        let choicesHtml = '';
        const meta = msg.metadata || {};
        const choicesList = meta.choices || [];
        if (msg.type === 'decision' && choicesList.length > 0) {
            if (meta.resolved) {
                choicesHtml = `<div class="decision-choices"><div class="decision-resolved">You chose: <strong>${escapeHtml(meta.chosen || '')}</strong></div></div>`;
            } else {
                choicesHtml = '<div class="decision-choices">' + choicesList.map(c =>
                    `<button class="decision-choice" onclick="resolveDecision(${msg.id}, ${escapeJsArg(c)})">${escapeHtml(c)}</button>`
                ).join('') + '</div>';
            }
        }
        el.innerHTML = `${isSelf ? '' : avatarHtml}<div class="chat-bubble" style="--bubble-color: ${senderColor}">${replyHtml}<div class="bubble-header"><span class="msg-sender sender-ink" style="--sender-color: ${senderColor}">${escapeHtml(msg.sender)}</span>${rolePillHtml}<span class="msg-time">${escapeHtml(msg.time || '')}</span><span class="msg-num">#${msg.id}</span></div><div class="msg-text">${textHtml}</div>${choicesHtml}${attachmentsHtml}<button class="convert-job-pill" onclick="startJobFromMessage(${msg.id}); event.stopPropagation();" title="Convert to job">convert to job</button><button class="bubble-copy" onclick="copyMessage(${msg.id}, event)" title="Copy message"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button></div><div class="msg-actions"><button class="reply-btn" onclick="startReply(${msg.id}, event)">reply</button><button class="delete-btn" onclick="deleteClick(${msg.id}, event)" title="Delete">del</button></div>`;
        if (msg.metadata?.session_output) el.classList.add('session-output');

        if (msg.text.trim()) {
            const quote = document.createElement('button');
            quote.type = 'button';
            quote.className = 'reply-btn quote-btn';
            quote.setAttribute('aria-haspopup', 'dialog');
            quote.textContent = 'quote';
            quote.addEventListener('click', () => openQuoteEditor({
                id: msg.id, sender: msg.sender, text: msg.text.trim(),
            }, quote));
            el.querySelector('.msg-actions .reply-btn').after(quote);
        }

        // Add copy buttons to code blocks
        addCodeCopyButtons(el);
        refreshAgentAvatarControls(el);
    }

    if ((msg.type === 'chat' || msg.type === 'decision') && window.renderMentionReceipt) {
        window.renderMentionReceipt(el, messageId);
    }
    window.arrangeDesktopMessageActions?.(el);
    if (detached) return el;
    if (replace && existing) {
        el.style.display = msgChannel === activeChannel ? '' : 'none';
        existing.replaceWith(el);
        return el;
    }

    // Hide messages from other channels
    if (msgChannel !== activeChannel) {
        el.style.display = 'none';
    }

    // Trimming a full window removes height above the viewport. Keep the last
    // message anchored so equally sized incoming messages still scroll into view.
    const anchor = live && visibleChannel && isDesktopRoom() && priorIds.length > timelineDomLimit
        ? document.querySelector(`.message[data-id="${previousLatestId}"]`) : null;
    const anchorTop = anchor?.getBoundingClientRect().top;
    container.appendChild(el);

    // Collapse consecutive job_created messages into a group
    if (msg.type === 'job_created' && window._collapseJobBreadcrumbs) {
        window._collapseJobBreadcrumbs(container, el);
    }
    trimTimelineWindow(msgChannel);

    if (!visibleChannel || !live) return;
    if (anchor?.isConnected) {
        const drift = anchor.getBoundingClientRect().top - anchorTop;
        if (drift) {
            document.getElementById('timeline').scrollBy({ top: drift, behavior: 'instant' });
            if (timelineWheelFrame) timelineWheelTarget += drift;
        }
    }

    if (autoScroll) {
        scrollToBottom();
    } else {
        unreadCount++;
        updateScrollAnchor();
        updateDocumentTitle();
    }
    return el;
}

function trimTimelineWindow(channel) {
    const container = document.getElementById('messages');
    const messages = [...container.querySelectorAll('.message[data-id][data-channel]')]
        .filter(message => message.dataset.channel === channel);
    while (messages.length > timelineDomLimit) {
        removeTimelineElement(messages.shift());
    }
    cleanupTimelineDateDividers(channel);
}

function rememberMessageId(msg) {
    const id = Number(msg?.id);
    if (Number.isSafeInteger(id) && id >= 0 && (lastReceivedMessageId === null || id > lastReceivedMessageId)) {
        lastReceivedMessageId = id;
    }
}

function reconnectCursorQuery() {
    return lastReceivedMessageId === null ? '' : `&since_id=${lastReceivedMessageId}`;
}

function resolveAgent(name) {
    const s = name.toLowerCase();
    if (s in agentConfig) return s;
    // Try prefix match: "gemini-cli" → "gemini"
    for (const key of Object.keys(agentConfig)) {
        if (s.startsWith(key)) return key;
    }
    return null;
}

function getColor(sender) {
    const s = sender.toLowerCase();
    if (s === 'system') return 'var(--system-color)';
    const resolved = resolveAgent(s);
    if (resolved) {
        if (colorOverrides[resolved]) return colorOverrides[resolved];
        return agentConfig[resolved].color;
    }
    // Check overrides for unresolved names too
    if (colorOverrides[s]) return colorOverrides[s];
    // Fall back to base agent colors (for historical messages from offline agents)
    const base = s.replace(/-\d+$/, '');
    if (colorOverrides[base]) return colorOverrides[base];
    if (base in baseColors) return baseColors[base].color;
    return 'var(--user-color)';
}

function isDesktopRoom() {
    return document.documentElement.classList.contains('desktop-app');
}

let timelineWheelFrame = null;
let timelineWheelTarget = 0;

function stopTimelineWheelScroll() {
    timelineWheelFrame?.();
    timelineWheelFrame = null;
}

function requestLocalScrollFrame(step) {
    const id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
}

function animateTimelineWheel(timeline, delta) {
    const top = timeline.scrollTop;
    if ((timelineWheelTarget - top) * delta < 0) stopTimelineWheelScroll();
    if (!timelineWheelFrame) timelineWheelTarget = top;
    const max = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
    const nextTarget = Math.max(0, Math.min(max, timelineWheelTarget + delta));
    if (Math.abs(nextTarget - timelineWheelTarget) < 1) return !!timelineWheelFrame;
    timelineWheelTarget = nextTarget;
    if (timelineWheelFrame) return true;

    // A critically damped spring keeps velocity continuous across wheel detents.
    // Carry fractional pixels between frames since WebKit rounds scrollTop.
    const requestFrame = globalThis.requestDesktopScrollFrame || requestLocalScrollFrame;
    const tau = 35;
    let previous, velocity = 0, remainder = 0;
    const step = now => {
        const dt = previous === undefined ? 16 : Math.min(64, now - previous);
        previous = now;
        const position = timeline.scrollTop + remainder;
        const distance = timelineWheelTarget - position;
        const decay = Math.exp(-dt / tau);
        const change = (distance / tau - velocity) * dt;
        const remaining = (distance + change) * decay;
        velocity = (velocity + change / tau) * decay;
        const next = timelineWheelTarget - remaining;
        const done = Math.abs(remaining) < 0.5;
        const rounded = Math.round(done ? timelineWheelTarget : next);
        timeline.scrollTo({top: rounded, behavior: 'instant'});
        remainder = next - rounded;
        if (done || timeline.scrollTop !== rounded) return stopTimelineWheelScroll();
        timelineWheelFrame = requestFrame(step);
    };
    timelineWheelFrame = requestFrame(step);
    return true;
}

function hasNestedTimelineScrollArea(target, timeline) {
    let element = target instanceof Element ? target : target?.parentElement;
    while (element && element !== timeline) {
        const overflowY = getComputedStyle(element).overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
            element.scrollHeight > element.clientHeight + 1) return true;
        element = element.parentElement;
    }
    return false;
}

function scrollToBottom(instant = false) {
    const timeline = document.getElementById('timeline');
    const desktop = isDesktopRoom();
    const jumpInstant = instant || (desktop && timelineReducedMotion.matches);
    stopTimelineWheelScroll();
    const ids = timelineMessageIds(activeChannel);
    const visible = [...document.querySelectorAll('.message[data-id][data-channel]')]
        .filter(message => message.dataset.channel === activeChannel);
    const lastVisibleId = visible.length ? Number(visible[visible.length - 1].dataset.id) : null;
    if (ids.length && (lastVisibleId === null || lastVisibleId !== ids[ids.length - 1])) {
        const latestStart = Math.max(0, ids.length - timelineDomLimit);
        renderTimelineWindow(activeChannel, latestStart);
    }
    autoScroll = true;
    manualScrollIntent = false;
    if (desktop) {
        const bottom = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
        const distance = bottom - timeline.scrollTop;
        followScrollTarget = !jumpInstant && distance > 2 ? bottom : null;
        // WKWebView can drop a second smooth scroll to the same coordinate
        // when two appends trim equal-height rows in one frame.
        if (followScrollTarget !== null) animateTimelineWheel(timeline, distance);
        else timeline.scrollTo({top: bottom, behavior: 'instant'});
        pinnedScrollTop = followScrollTarget === null ? bottom : null;
    } else {
        timeline.scrollTo({top: timeline.scrollHeight, behavior: jumpInstant ? 'instant' : 'smooth'});
    }
    unreadCount = 0;
    updateDocumentTitle();
    updateScrollAnchor();
}
window.scrollToBottom = scrollToBottom;
window.appendMessage = appendMessage;

function restoreChannelTimeline(position) {
    const timeline = document.getElementById('timeline');
    const hiddenUnread = channelUnread[activeChannel] || 0;
    delete channelUnread[activeChannel];
    stopTimelineWheelScroll();
    followScrollTarget = null;
    manualScrollIntent = false;
    autoScroll = position.atBottom;
    if (autoScroll) {
        scrollToBottom(true);
    } else {
        unreadCount += hiddenUnread;
        const oldScrollBehavior = timeline.style.scrollBehavior;
        timeline.style.scrollBehavior = 'auto';
        timeline.scrollTop = position.top;
        timeline.style.scrollBehavior = oldScrollBehavior;
        updateScrollAnchor();
    }
    if (hiddenUnread) renderChannelSidebar();
}

function setTitleActivity(active) {
    if (!active || reducedTitleMotion.matches) {
        clearInterval(titleActivityTimer);
        titleActivityTimer = null;
        titleActivityMark = active ? ' ●' : '';
    } else if (titleActivityTimer === null) {
        titleActivityMark = ' ●';
        titleActivityTimer = setInterval(() => {
            titleActivityMark = titleActivityMark === ' ●' ? ' ○' : ' ●';
            updateDocumentTitle();
        }, 1000);
    }
    updateDocumentTitle();
}

function updateDocumentTitle() {
    const desktop = globalThis.desktopChannelUnread;
    const unread = Object.values(desktop || channelUnread).reduce((sum, n) => sum + n, 0)
        + (desktop ? 0 : Math.max(unreadCount, awayUnread));
    const needsInput = Object.values(needsInputByAgent).some(Boolean);
    const title = `${needsInput ? '⚠ ' : ''}${unread ? `(${unread}) ` : ''}${documentTitle}${titleActivityMark}`;
    if (document.title !== title) document.title = title;
    globalThis.reportDesktopRead?.();
}
window.updateDocumentTitle = updateDocumentTitle;

function updateScrollAnchor() {
    const anchor = document.getElementById('scroll-anchor');
    if (autoScroll) {
        anchor.classList.add('hidden');
    } else {
        anchor.classList.remove('hidden');
        const badge = anchor.querySelector('.unread-badge');
        if (badge) {
            badge.textContent = unreadCount;
            badge.style.display = unreadCount > 0 ? 'flex' : 'none';
        }
    }
    repositionScrollAnchor();
}

function repositionScrollAnchor() {
    const anchor = document.getElementById('scroll-anchor');
    if (!anchor) return;
    const footer = document.querySelector('footer');
    if (footer) {
        anchor.style.bottom = (footer.offsetHeight + 12) + 'px';
    }
    const timeline = document.getElementById('timeline');
    if (timeline) {
        const rect = timeline.getBoundingClientRect();
        anchor.style.left = (rect.left + rect.width / 2) + 'px';
    }
}

// --- Agents ---

function applyAgentConfig(data) {
    agentConfig = {};
    for (const [name, cfg] of Object.entries(data)) {
        agentConfig[name.toLowerCase()] = cfg;
    }
    buildStatusPills();
    buildMentionToggles();
    buildSoundSettings();
    // Re-color any messages already rendered (e.g. from a reconnect)
    recolorMessages();
    refreshAgentAvatarControls();
    updateJobReplyTargetUI();
    window.refreshTerminalAgents?.();
}

function recolorMessages() {
    const baseKeys = typeof baseColors === 'object' && baseColors ? baseColors : {};
    const customNames = Object.keys(agentConfig || {}).filter(n => !(n.replace(/-\d+$/, '') in baseKeys));
    const msgs = document.querySelectorAll('.message[data-id]');
    for (const el of msgs) {
        const sender = el.querySelector('.msg-sender');
        if (!sender) continue;
        const name = sender.textContent.trim();
        const color = getColor(name);
        sender.style.setProperty('--sender-color', color);
        // Update bubble color
        const bubble = el.querySelector('.chat-bubble');
        if (bubble) bubble.style.setProperty('--bubble-color', color);
        // Update avatar color
        const avatar = el.querySelector('.avatar');
        if (avatar) avatar.style.backgroundColor = color;
        // Update existing mention colors in-place; only re-run Markdown if a custom alias lacks a span.
        const textEl = el.querySelector('.msg-text');
        if (!textEl) continue;
        const existingMentions = new Set();
        for (const mention of textEl.querySelectorAll('.mention')) {
            const mentionedName = mention.textContent.replace(/^@/, '');
            existingMentions.add(mentionedName.toLowerCase());
            const mentionColor = window.markdownMentionColor?.(mentionedName);
            if (mentionColor) mention.style.setProperty('--sender-color', mentionColor);
        }
        const rawText = el.dataset.rawText || '';
        if (customNames.length && rawText.includes('@')) {
            const lowerRaw = rawText.toLowerCase();
            const needsRerender = customNames.some(
                alias => lowerRaw.includes('@' + alias) && !existingMentions.has(alias),
            );
            if (needsRerender) {
                textEl.innerHTML = window.styleMarkdownHashtags(window.renderMarkdown(rawText));
                addCodeCopyButtons(el);
            }
        }
    }
}

function getRegisteredAvatarAgent(wrap) {
    const name = (wrap.dataset.sender || '').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(agentConfig, name)) return null;
    const agent = agentConfig[name];
    if (!agent || agent.state === 'pending') return null;
    return { name, agent };
}

function refreshAgentAvatarControls(root = document) {
    root.querySelectorAll('.avatar-wrap[data-sender]').forEach(wrap => {
        const target = getRegisteredAvatarAgent(wrap);
        if (!target) {
            wrap.classList.remove('agent-avatar-editable');
            wrap.removeAttribute('role');
            wrap.removeAttribute('tabindex');
            wrap.removeAttribute('aria-label');
            return;
        }
        wrap.classList.add('agent-avatar-editable');
        wrap.setAttribute('role', 'button');
        wrap.tabIndex = 0;
        wrap.setAttribute('aria-label', `Edit ${target.agent.label || target.name} agent settings`);
    });
}

function openAvatarAgentSettings(wrap) {
    const target = getRegisteredAvatarAgent(wrap);
    if (!target) return;
    showPillPopover(wrap, {
        name: target.name,
        label: target.agent.label || target.name,
        color: target.agent.color || '#888',
        base: target.agent.base || '',
        models: target.agent.models || [],
        model_options: target.agent.model_options || null,
        efforts: target.agent.efforts || [],
        current_model: target.agent.current_model || '',
        current_effort: target.agent.current_effort || '',
        default_model: target.agent.default_model || '',
        default_effort: target.agent.default_effort || '',
        mode: 'rename',
    });
}

function setupAgentAvatarControls() {
    const timeline = document.getElementById('timeline');
    timeline.addEventListener('click', event => {
        const wrap = event.target.closest('.avatar-wrap[data-sender]');
        if (!wrap || event.target.closest('.hat-overlay')) return;
        openAvatarAgentSettings(wrap);
    });
    timeline.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const wrap = event.target.closest('.avatar-wrap[data-sender]');
        if (!wrap || event.target.closest('.hat-overlay') || !getRegisteredAvatarAgent(wrap)) return;
        event.preventDefault();
        openAvatarAgentSettings(wrap);
    });
}

// --- Hats ---

function updateAllHats() {
    // Update hat overlays on all message avatars
    document.querySelectorAll('.avatar-wrap[data-agent]').forEach(wrap => {
        const agent = wrap.dataset.agent;
        const svg = agentHats[agent] || '';
        let overlay = wrap.querySelector('.hat-overlay');

        if (svg) {
            if (!overlay) {
                overlay = document.createElement('div');
                overlay.className = 'hat-overlay';
                overlay.dataset.agent = agent;
                wrap.appendChild(overlay);
            }
            overlay.innerHTML = svg;
        } else {
            if (overlay) overlay.remove();
        }
    });
}

// --- Hat drag-to-trash ---

const TRASH_SVG = `<svg viewBox="0 0 20 20" fill="none" width="20" height="20"><rect x="4" y="6" width="12" height="12" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M3 6h14" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M8 3h4v3H8z" stroke="currentColor" stroke-width="1.2"/><rect class="trash-lid" x="3" y="4.5" width="14" height="2" rx="0.5" fill="currentColor" style="transform-origin: 10px 5.5px"/></svg>`;

let hatDragState = null;  // { agent, ghostEl, originRect, trashEl, wrapEl }

document.addEventListener('mousedown', (e) => {
    const overlay = e.target.closest('.hat-overlay');
    if (!overlay || hatDragState) return;
    e.preventDefault();

    const agent = overlay.dataset.agent;
    const wrap = overlay.closest('.avatar-wrap');
    if (!wrap) return;

    const rect = overlay.getBoundingClientRect();

    // Create drag ghost (fixed position, follows cursor)
    const ghost = document.createElement('div');
    ghost.className = 'hat-drag-ghost';
    ghost.innerHTML = overlay.innerHTML;
    ghost.style.width = rect.width + 'px';
    ghost.style.height = rect.height + 'px';
    ghost.style.left = rect.left + 'px';
    ghost.style.top = rect.top + 'px';
    document.body.appendChild(ghost);

    // Hide original overlay
    overlay.style.visibility = 'hidden';

    // Create trash can to the left of the avatar-wrap
    const trash = document.createElement('div');
    trash.className = 'hat-trash';
    trash.innerHTML = TRASH_SVG;
    wrap.appendChild(trash);
    // Force reflow then show
    trash.offsetHeight;
    trash.classList.add('visible');

    hatDragState = { agent, ghostEl: ghost, originRect: rect, trashEl: trash, wrapEl: wrap, overlayEl: overlay };
});

document.addEventListener('mousemove', (e) => {
    if (!hatDragState) return;
    const { ghostEl, trashEl } = hatDragState;

    // Move ghost to follow cursor (centered on cursor)
    ghostEl.style.left = (e.clientX - ghostEl.offsetWidth / 2) + 'px';
    ghostEl.style.top = (e.clientY - ghostEl.offsetHeight / 2) + 'px';

    // Check proximity to trash for highlight
    const trashRect = trashEl.getBoundingClientRect();
    const ghostCX = e.clientX;
    const ghostCY = e.clientY;
    const overTrash = ghostCX >= trashRect.left - 12 && ghostCX <= trashRect.right + 12 &&
                      ghostCY >= trashRect.top - 12 && ghostCY <= trashRect.bottom + 12;
    trashEl.classList.toggle('hover', overTrash);
});

document.addEventListener('mouseup', (e) => {
    if (!hatDragState) return;
    const { agent, ghostEl, originRect, trashEl, wrapEl, overlayEl } = hatDragState;

    // Check if dropped on trash
    const trashRect = trashEl.getBoundingClientRect();
    const overTrash = e.clientX >= trashRect.left - 12 && e.clientX <= trashRect.right + 12 &&
                      e.clientY >= trashRect.top - 12 && e.clientY <= trashRect.bottom + 12;

    if (overTrash) {
        // Snap ghost to trash center, shrink, fade out
        ghostEl.style.transition = 'all 0.25s ease-in';
        ghostEl.style.left = (trashRect.left + trashRect.width / 2 - ghostEl.offsetWidth / 2) + 'px';
        ghostEl.style.top = (trashRect.top + trashRect.height / 2 - ghostEl.offsetHeight / 2) + 'px';
        ghostEl.style.transform = 'scale(0.2)';
        ghostEl.style.opacity = '0';

        // Chomp animation on trash
        trashEl.classList.remove('hover');
        trashEl.classList.add('chomping');

        // Send DELETE to server
        fetch(`/api/hat/${agent}`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': SESSION_TOKEN },
        }).catch(err => console.error('Hat delete failed:', err));

        // Cleanup after animation
        setTimeout(() => {
            ghostEl.remove();
            trashEl.remove();
            if (overlayEl) overlayEl.remove();
        }, 600);
    } else {
        // Return ghost to original position
        ghostEl.style.transition = 'all 0.3s ease';
        ghostEl.style.left = originRect.left + 'px';
        ghostEl.style.top = originRect.top + 'px';

        // Fade out trash
        trashEl.classList.remove('hover', 'visible');

        setTimeout(() => {
            ghostEl.remove();
            trashEl.remove();
            overlayEl.style.visibility = '';
        }, 300);
    }

    hatDragState = null;
});

// Cancel hat drag on Escape
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && hatDragState) {
        const { ghostEl, originRect, trashEl, overlayEl } = hatDragState;
        ghostEl.style.transition = 'all 0.3s ease';
        ghostEl.style.left = originRect.left + 'px';
        ghostEl.style.top = originRect.top + 'px';
        trashEl.classList.remove('hover', 'visible');
        setTimeout(() => {
            ghostEl.remove();
            trashEl.remove();
            overlayEl.style.visibility = '';
        }, 300);
        hatDragState = null;
    }
});

function buildStatusPills() {
    const container = document.getElementById('agent-status');
    container.innerHTML = '';
    for (const [name, cfg] of Object.entries(agentConfig)) {
        const pill = document.createElement('div');
        pill.className = 'status-pill';
        const cached = globalThis._lastAgentStatus?.[name];
        if (cfg.state === 'pending') {
            pill.classList.add('pending');
        } else if (cached && cached.available) {
            pill.classList.add(cached.busy ? 'working' : 'available');
            if (cached.error === true) {
                pill.classList.add('has-error');
                pill.dataset.errorHint = cached.error_hint || '';
            }
            if (cached.needs_input === true) pill.classList.add('needs-input');
            const bgTask = typeof cached.background_task === 'string' ? cached.background_task.trim() : '';
            if (bgTask) {
                pill.classList.add('background-task');
                pill.dataset.backgroundTask = bgTask;
            }
        } else {
            pill.classList.add('offline');
        }
        if (!cached && (needsInputByAgent[name] || cfg.needs_input)) pill.classList.add('needs-input');
        if (!cached && cfg.background_task) {
            pill.classList.add('background-task');
            pill.dataset.backgroundTask = cfg.background_task;
        }
        pill.id = `status-${name}`;
        pill.setAttribute('role', 'button');
        pill.style.setProperty('--agent-color', colorOverrides[name] || cfg.color || '#4ade80');
        pill.innerHTML = '<span class="status-dot"></span><span class="status-label"></span>' +
            '<span class="status-role" hidden></span><span class="status-text"></span>';
        if (isDesktopRoom()) {
            const quota = document.createElement('span');
            quota.className = 'status-quota';
            pill.appendChild(quota);
        }
        updateAgentPill(name, pill);
        const openSettings = (e) => {
            e.stopPropagation();
            const existing = document.querySelector(`.pill-popover[data-agent="${name}"]`);
            if (existing) { existing.dismiss(); return; }
            const mode = cfg.state === 'pending' ? 'pending' : 'rename';
            showPillPopover(pill.closest('.agent-control') || pill, {
                name, label: cfg.label || name, color: cfg.color || '#888',
                base: cfg.base || '', models: cfg.models || [],
                model_options: cfg.model_options || null,
                efforts: cfg.efforts || [],
                current_model: cfg.current_model || '', current_effort: cfg.current_effort || '',
                default_model: cfg.default_model || '', default_effort: cfg.default_effort || '', mode,
            });
        };
        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            if (e.shiftKey || cfg.state === 'pending') openSettings(e);
            else openAgentTerminalFromPill(name, pill);
        });
        pill.addEventListener('contextmenu', (e) => { e.preventDefault(); openSettings(e); });
        pill.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            if (e.shiftKey || cfg.state === 'pending') openSettings(e);
            else openAgentTerminalFromPill(name, pill);
        });
        if (isDesktopRoom()) {
            const group = document.createElement('div');
            group.className = 'agent-control';
            const settings = document.createElement('button');
            settings.className = 'agent-settings';
            settings.title = `${cfg.label || name} settings`;
            settings.setAttribute('aria-label', settings.title);
            settings.innerHTML = '<svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M2 6h4m4 0h8M2 14h8m4 0h4"/><circle cx="8" cy="6" r="2"/><circle cx="12" cy="14" r="2"/></svg>';
            settings.addEventListener('click', openSettings);
            group.append(pill, settings);
            const trail = document.createElement('canvas');
            trail.className = 'agent-trail';
            trail.setAttribute('aria-hidden', 'true');
            group.append(trail);
            watchAgentTrail(trail);
            container.append(group);
        } else {
            container.append(pill);
        }
    }
    enableDragScroll(container);
}

// Distance starts on the upper straight and increases clockwise on both semicircles.
function trailPoint(distance, straight, radius) {
    const half = straight + Math.PI * radius;
    const s = (distance + 2 * half) % (2 * half);
    const d = s % half;
    const angle = (d - straight) / radius;
    const x = d <= straight ? d : straight + radius * Math.sin(angle);
    const y = d <= straight ? -radius : -radius * Math.cos(angle);
    return s < half ? [x, y] : [straight - x, -y];
}

function drawAgentTrail(ctx, width, height, time) {
    const radius = height / 2 - 12;
    const straight = width - height;
    const perimeter = 2 * (straight + Math.PI * radius);
    const head = (time % 3000) / 3000 * perimeter;
    const tail = Math.min(94, perimeter * .26);
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(height / 2, height / 2);
    const light = document.documentElement.dataset.theme === 'light';
    // Spread the light backwards along the same curve as the trail, including at the turns.
    const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    glow.addColorStop(0, light ? '#06bc79' : '#45eda7');
    glow.addColorStop(.45, '#22dc8d66');
    glow.addColorStop(1, '#22dc8d00');
    ctx.fillStyle = glow;
    for (let i = 1; i < 36; i++) {
        const t = i / 36;
        const [x, y] = trailPoint(head - i * 1.5, straight, radius);
        const spread = 1 + 11 * (1 - (1 - t) ** 3);
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(spread, spread);
        ctx.globalAlpha = .24 * (1 - t) ** 2;
        ctx.fillRect(-1, -1, 2, 2);
        ctx.restore();
    }
    ctx.strokeStyle = light ? '#009560' : '#3edc99';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // Stagger the leading ends to fade in instead of stacking every stroke at the tip.
    const points = Array.from({length: 49}, (_, i) =>
        trailPoint(head - tail * i / 48, straight, radius));
    for (let i = 1; i <= 20; i++) {
        const t = i / 20;
        ctx.beginPath();
        ctx.moveTo(...trailPoint(head - 9 * t, straight, radius));
        for (let j = Math.floor(9 * t / tail * 48) + 1; j <= 48 * t; j++) {
            ctx.lineTo(...points[j]);
        }
        ctx.lineWidth = 2.3 - t;
        ctx.globalAlpha = .21 * (1 - t) + .015;
        ctx.stroke();
    }
    ctx.restore();
}

function watchAgentTrail(canvas) {
    let frame;
    // A hidden or idle pill has zero size, including when reduced motion is enabled.
    const observer = new ResizeObserver(([{contentRect: {width, height}}]) => {
        cancelAnimationFrame(frame);
        if (!canvas.isConnected) return observer.disconnect();
        if (!width || !height) return;
        const scale = window.devicePixelRatio;
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        const ctx = canvas.getContext('2d');
        ctx.scale(canvas.width / width, canvas.height / height);
        function paint(time) {
            drawAgentTrail(ctx, width, height, time);
            frame = requestAnimationFrame(paint);
        }
        frame = requestAnimationFrame(paint);
    });
    observer.observe(canvas);
}

// --- Role presets (shared by pill popover + bubble picker) ---

const ROLE_PRESETS = [
    { label: 'Planner', emoji: '📋' },
    { label: 'Designer', emoji: '✨' },
    { label: 'Architect', emoji: '🏛️' },
    { label: 'Builder', emoji: '🔨' },
    { label: 'Reviewer', emoji: '🔍' },
    { label: 'Researcher', emoji: '🔬' },
    { label: 'Red Team', emoji: '🛡️' },
    { label: 'Wry', emoji: '🍸' },
    { label: 'Unhinged', emoji: '🤪' },
    { label: 'Hype', emoji: '🎉' },
];

// --- Agent naming lightbox ---

const _pendingNameQueue = [];
let _nameModalActive = false;

function _showNextPendingName() {
    if (_nameModalActive || _pendingNameQueue.length === 0) return;
    const next = _pendingNameQueue.shift();
    // Only show if still pending in agentConfig
    const cfg = agentConfig[next.name];
    if (cfg && cfg.state === 'pending') {
        const pillEl = document.getElementById(`status-${next.name}`);
        showPillPopover(pillEl || null, { ...next, mode: 'pending' });
    } else {
        _showNextPendingName(); // skip stale entries
    }
}

function showPillPopover(pillEl, opts) {
    if (opts.mode === 'pending') _nameModalActive = true;

    document.querySelectorAll('.pill-popover').forEach(p => p.dismiss());

    const popover = document.createElement('div');
    popover.className = 'pill-popover';
    popover.dataset.agent = opts.name;
    popover.style.setProperty('--agent-color', colorOverrides[opts.name] || opts.color);

    const desktopSettings = isDesktopRoom() && opts.mode !== 'pending';
    const currentRole = (_agentRoles[opts.name] || '').toLowerCase();
    const roleChipsHtml = ROLE_PRESETS.map(p =>
        `<button class="role-preset-chip pill-role-chip ${currentRole === p.label.toLowerCase() ? 'active' : ''}" data-role="${escapeHtml(p.label)}">${p.emoji} ${escapeHtml(p.label)}</button>`
    ).join('');
    const customChipsHtml = (window.customRoles || [])
        .filter(r => r && !ROLE_PRESETS.some(p => p.label.toLowerCase() === r.toLowerCase()))
        .map(r =>
            `<button class="role-preset-chip pill-role-chip pill-custom-chip ${currentRole === r.toLowerCase() ? 'active' : ''}" data-role="${escapeHtml(r)}"><span class="pill-custom-label">${escapeHtml(r)}</span><span class="pill-custom-trash"><svg width="10" height="10" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M6 4V3h4v1M5 4v8.5h6V4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="pill-custom-confirm"><span class="pill-confirm-yes">&#10003;</span><span class="pill-confirm-no">&#10005;</span></span></button>`
        ).join('');
    const models = Array.isArray(opts.models) ? opts.models : [];
    const efforts = Array.isArray(opts.efforts) ? opts.efforts : [];
    const modelOptions = opts.model_options;
    const modelLabel = model => modelOptions?.[model]?.display_name || model;
    const selectOptions = (values, current, defaultValue, label = value => value) => `
        <option value="" disabled ${values.includes(current) ? '' : 'selected'}>${defaultValue ? escapeHtml(label(defaultValue)) : 'Use CLI default'}</option>
        ${values.map(value => `<option value="${escapeHtml(value)}" ${current === value ? 'selected' : ''}>${escapeHtml(label(value))}</option>`).join('')}`;
    const effortsForModel = model => modelOptions ? (modelOptions[model]?.efforts || []) : efforts;
    const initialModel = opts.current_model || opts.default_model || '';
    const initialEfforts = effortsForModel(initialModel);
    const initialDefaultEffort = initialEfforts.includes(opts.default_effort) ? opts.default_effort : '';
    const modelSection = opts.mode !== 'pending' && models.length ? `
        <div class="pill-popover-section">
            <div class="pill-popover-model-row">
                <label class="pill-popover-model-field">
                    <span class="pill-popover-label">Model</span>
                    <select class="pill-popover-model" aria-label="Model">${selectOptions(models, opts.current_model, opts.default_model, modelLabel)}</select>
                </label>
                <label class="pill-popover-model-field" ${opts.base === 'antigravity' ? 'hidden' : ''}>
                    <span class="pill-popover-label">Effort</span>
                    <select class="pill-popover-effort" aria-label="Effort" ${!initialEfforts.length ? 'disabled' : ''}>${selectOptions(initialEfforts, opts.current_effort, initialDefaultEffort)}</select>
                </label>
            </div>
            <button class="pill-popover-confirm pill-popover-model-apply" disabled>Apply</button>
            ${opts.base === 'claude' ? '<p class="pill-popover-note">Claude model/effort changes are also saved to global settings.</p>' : ''}
            ${opts.base === 'antigravity' ? '<p class="pill-popover-note">Antigravity also saves this model in its global settings.</p>' : ''}
        </div>` : '';

    popover.innerHTML = `
        <div class="pill-popover-section">
            <label class="pill-popover-label">${opts.mode === 'pending' ? 'Name this agent' : 'Rename'}</label>
            <div class="pill-popover-rename-row">
                <input type="text" class="pill-popover-input" value="${escapeHtml(opts.label)}" maxlength="24" spellcheck="false" />
                <button class="pill-popover-confirm">${opts.mode === 'pending' ? 'Confirm' : 'Rename'}</button>
            </div>
        </div>
        <div class="pill-popover-section">
            <label class="pill-popover-label">Role</label>
            <div class="pill-popover-roles">
                <button class="role-preset-chip pill-role-chip ${!currentRole ? 'active' : ''}" data-role="">None</button>
                ${roleChipsHtml}
                ${customChipsHtml}
            </div>
            <div class="pill-popover-custom-row">
                <input type="text" class="pill-popover-custom-input" placeholder="Custom role..." maxlength="20" />
            </div>
        </div>
        ${modelSection}
        ${(() => {
            // Resolve the actual current color: override → pill CSS var → config → fallback
            let current = colorOverrides[opts.name] || '';
            if (!current && pillEl) {
                const computed = getComputedStyle(pillEl).getPropertyValue('--agent-color').trim();
                if (computed && !computed.startsWith('var(')) current = computed;
            }
            if (!current) current = opts.color || '';
            current = current.toLowerCase();
            const swatches = ['#ef4444','#da7756','#f97316','#f59e0b','#84cc16','#10a37f','#14b8a6','#06b6d4','#1783ff','#4285f4','#6366f1','#8b5cf6','#ec4899','#ff6b35'];
            const matchesSwatch = swatches.some(c => current === c.toLowerCase());
            const colorInputVal = (current && !current.startsWith('var(')) ? current : (opts.color || '#888888');
            return `<div class="pill-popover-section">
                <label class="pill-popover-label">Color</label>
                <div class="pill-popover-colors">
                    ${swatches.map(c =>
                        `<button class="color-swatch ${current === c.toLowerCase() ? 'active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`
                    ).join('')}
                </div>
                <div class="pill-popover-color-custom">
                    <input type="color" class="pill-popover-color-input ${!matchesSwatch ? 'active' : ''}" value="${colorInputVal}" title="Pick custom color" />
                    <button class="pill-popover-color-reset" title="Reset to default">Reset</button>
                </div>
            </div>`;
        })()}
    `;

    const inputEl = popover.querySelector('.pill-popover-input');
    const confirmBtn = popover.querySelector('.pill-popover-confirm');
    const customInput = popover.querySelector('.pill-popover-custom-input');

    const closePopover = () => {
        popover.remove();
        document.removeEventListener('click', outsideClickHandler, true);
        document.removeEventListener('keydown', dismissSettings, true);
        if (opts.mode === 'pending') {
            _nameModalActive = false;
            setTimeout(_showNextPendingName, 200);
        }
    };

    popover.dismiss = closePopover;

    function dismissSettings(e) {
        if (e.key !== 'Escape' || isImeComposing(e)) return;
        e.stopPropagation();
        closePopover();
        pillEl?.querySelector('.agent-settings')?.focus();
    }

    if (desktopSettings) {
        popover.classList.add('agent-preferences');
        const header = document.createElement('header');
        const title = document.createElement('span');
        title.textContent = opts.label;
        header.append(title, ' settings');
        const close = document.createElement('button');
        close.className = 'agent-settings-close';
        close.textContent = '×';
        close.setAttribute('aria-label', 'Close agent settings');
        close.addEventListener('click', closePopover);
        header.append(close);
        const rename = inputEl.closest('.pill-popover-section');
        const colors = popover.querySelector('.pill-popover-colors').closest('.pill-popover-section');
        const details = document.createElement('details');
        details.innerHTML = '<summary>Rename &amp; color</summary>';
        details.append(rename, colors);
        popover.prepend(header);
        popover.append(details);
        const roles = customInput.closest('.pill-popover-section');
        const picker = document.createElement('details');
        picker.className = 'agent-role-picker';
        picker.innerHTML = '<summary><span class="pill-popover-label">Role</span><span></span></summary>';
        picker.querySelector('span:last-child').textContent = _agentRoles[opts.name] || 'None';
        roles.firstElementChild.remove();
        roles.replaceWith(picker);
        picker.append(roles);
        document.addEventListener('keydown', dismissSettings, true);
    }

    const modelSelect = popover.querySelector('.pill-popover-model');
    const effortSelect = popover.querySelector('.pill-popover-effort');
    const applyModelButton = popover.querySelector('.pill-popover-model-apply');
    let modelChanged = false;
    let effortChanged = false;
    const updateEffortOptions = (model, preferredEffort) => {
        const supported = effortsForModel(model);
        const selected = [preferredEffort, opts.current_effort, opts.default_effort]
            .find(effort => supported.includes(effort));
        const defaultEffort = supported.includes(opts.default_effort) ? opts.default_effort : '';
        effortSelect.innerHTML = selectOptions(supported, selected, defaultEffort);
        effortSelect.disabled = !supported.length;
    };
    const updateApplyButton = () => {
        // Codex always receives one full /model command, so both values must resolve.
        const selectedModel = modelSelect.value || opts.default_model;
        const selectedEffort = effortSelect.value || opts.default_effort;
        const codexIncomplete = opts.base === 'codex'
            && (!selectedModel || !selectedEffort
                || (modelOptions && !effortsForModel(selectedModel).includes(selectedEffort)));
        applyModelButton.disabled = (!modelChanged && !effortChanged) || codexIncomplete;
    };
    if (modelSelect) modelSelect.addEventListener('change', () => {
        modelChanged = modelSelect.value !== (opts.current_model || '');
        if (modelOptions) {
            updateEffortOptions(modelSelect.value, effortSelect.value);
            effortChanged = !!effortSelect.value && effortSelect.value !== opts.current_effort;
        }
        updateApplyButton();
    });
    if (effortSelect) effortSelect.addEventListener('change', () => {
        effortChanged = effortSelect.value !== (opts.current_effort || '');
        updateApplyButton();
    });
    if (applyModelButton) applyModelButton.addEventListener('click', async () => {
        const update = {};
        if (modelChanged) update.model = modelSelect.value;
        if (effortChanged) update.effort = effortSelect.value;
        applyModelButton.disabled = true;
        if (modelSelect) modelSelect.disabled = true;
        if (effortSelect) effortSelect.disabled = true;
        try {
            const response = await fetch(`/api/agent/${encodeURIComponent(opts.name)}/model`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
                body: JSON.stringify(update),
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Model switch failed');
            opts.current_model = result.current_model || '';
            opts.current_effort = result.current_effort || '';
            if (agentConfig[opts.name]) {
                agentConfig[opts.name].current_model = opts.current_model;
                agentConfig[opts.name].current_effort = opts.current_effort;
            }
            if (modelSelect) modelSelect.value = opts.current_model;
            if (effortSelect && modelOptions) updateEffortOptions(opts.current_model, opts.current_effort);
            else if (effortSelect) {
                effortSelect.value = opts.current_effort;
            }
            modelChanged = false;
            effortChanged = false;
            const pill = document.getElementById(`status-${opts.name}`);
            if (pill) updateAgentPill(opts.name, pill);
            showToast(`Model settings queued for ${opts.name}`, 'success');
        } catch (error) {
            if (modelSelect) modelSelect.value = opts.current_model || '';
            if (effortSelect && modelOptions) updateEffortOptions(opts.current_model || opts.default_model, opts.current_effort);
            else if (effortSelect) {
                effortSelect.value = opts.current_effort || '';
            }
            modelChanged = false;
            effortChanged = false;
            showToast(error.message || 'Model switch failed', 'error');
        } finally {
            if (modelSelect) modelSelect.disabled = false;
            if (effortSelect) effortSelect.disabled = !effortsForModel(modelSelect.value || opts.default_model).length;
            updateApplyButton();
        }
    });

    const outsideClickHandler = (e) => {
        if (!popover.contains(e.target) && !(pillEl && pillEl.contains(e.target))) {
            closePopover();
        }
    };

    confirmBtn.addEventListener('click', () => {
        const label = inputEl.value.trim();
        if (!label) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
            if (opts.mode === 'pending') {
                ws.send(JSON.stringify({ type: 'name_pending', name: opts.name, label }));
            } else {
                ws.send(JSON.stringify({ type: 'rename_agent', name: opts.name, label }));
            }
        }
        closePopover();
    });

    inputEl.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') { confirmBtn.click(); e.preventDefault(); }
        if (e.key === 'Escape') { closePopover(); e.preventDefault(); }
    });

    function chooseRole(role) {
        _setRole(opts.name, role);
        const picker = popover.querySelector('.agent-role-picker');
        if (!picker) return closePopover();
        picker.querySelector('summary span:last-child').textContent = role || 'None';
        picker.open = false;
        customInput.value = '';
        picker.querySelectorAll('.pill-role-chip').forEach(chip => chip.classList.toggle('active', chip.dataset.role === role));
    }
    popover.querySelectorAll('.pill-role-chip').forEach(chip => {
        chip.addEventListener('click', () => chooseRole(chip.dataset.role));
    });

    // Custom chip: trash icon → confirm mode (red chip with tick/cross)
    popover.querySelectorAll('.pill-custom-chip').forEach(chip => {
        const trash = chip.querySelector('.pill-custom-trash');
        const confirmEl = chip.querySelector('.pill-custom-confirm');
        const yesBtn = chip.querySelector('.pill-confirm-yes');
        const noBtn = chip.querySelector('.pill-confirm-no');

        if (trash) trash.addEventListener('click', (e) => {
            e.stopPropagation();
            chip.classList.add('confirm-delete');
        });
        if (yesBtn) yesBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            _deleteCustomRole(chip.dataset.role);
            chip.remove();
        });
        if (noBtn) noBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            chip.classList.remove('confirm-delete');
        });
    });

    customInput.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') {
            const val = customInput.value.trim();
            if (val) chooseRole(val);
            e.preventDefault();
        }
        if (e.key === 'Escape') { closePopover(); e.preventDefault(); }
    });

    // --- Color picker handlers ---
    const applyColorOverride = (color) => {
        colorOverrides[opts.name] = color;
        localStorage.setItem('coagentspace-color-overrides', JSON.stringify(colorOverrides));
        // Update pill color
        const pillToUpdate = document.getElementById(`status-${opts.name}`);
        if (pillToUpdate) pillToUpdate.style.setProperty('--agent-color', color);
        popover.style.setProperty('--agent-color', color);
        // Recolor all messages
        recolorMessages();
        // Rebuild mention toggles with new colors
        buildMentionToggles();
        // Update active swatch + color input highlight
        const swatchColors = [];
        popover.querySelectorAll('.color-swatch').forEach(s => {
            const match = s.dataset.color.toLowerCase() === color.toLowerCase();
            s.classList.toggle('active', match);
            swatchColors.push(s.dataset.color.toLowerCase());
        });
        const colorInput = popover.querySelector('.pill-popover-color-input');
        if (colorInput) {
            colorInput.value = color;
            // Highlight color input if color doesn't match any swatch
            colorInput.classList.toggle('active', !swatchColors.includes(color.toLowerCase()));
        }
    };

    popover.querySelectorAll('.color-swatch').forEach(swatch => {
        swatch.addEventListener('click', (e) => {
            e.stopPropagation();
            applyColorOverride(swatch.dataset.color);
        });
    });

    const colorInput = popover.querySelector('.pill-popover-color-input');
    if (colorInput) {
        colorInput.addEventListener('input', (e) => {
            applyColorOverride(e.target.value);
        });
    }

    const resetBtn = popover.querySelector('.pill-popover-color-reset');
    if (resetBtn) {
        resetBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            delete colorOverrides[opts.name];
            localStorage.setItem('coagentspace-color-overrides', JSON.stringify(colorOverrides));
            const defaultColor = opts.color || '#888';
            const pillToUpdate = document.getElementById(`status-${opts.name}`);
            if (pillToUpdate) pillToUpdate.style.setProperty('--agent-color', defaultColor);
            popover.style.setProperty('--agent-color', defaultColor);
            recolorMessages();
            buildMentionToggles();
            popover.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('active'));
            if (colorInput) colorInput.value = defaultColor;
        });
    }

    document.body.appendChild(popover);

    if (pillEl) {
        const rect = pillEl.getBoundingClientRect();
        const gutter = 12;
        const popoverWidth = popover.offsetWidth;
        const popoverHeight = popover.offsetHeight;
        const maxLeft = Math.max(gutter, window.innerWidth - popoverWidth - gutter);
        let left = rect.right + popoverWidth > window.innerWidth - gutter
            ? rect.right - popoverWidth
            : rect.left;
        left = Math.max(gutter, Math.min(left, maxLeft));
        const below = rect.bottom + 8;
        const above = rect.top - popoverHeight - 8;
        const maxTop = Math.max(gutter, window.innerHeight - popoverHeight - gutter);
        const top = below + popoverHeight <= window.innerHeight - gutter ? below : above;
        popover.style.top = `${Math.max(gutter, Math.min(top, maxTop))}px`;
        popover.style.left = `${left}px`;
    } else {
        popover.style.top = '50%';
        popover.style.left = '50%';
        popover.style.transform = 'translate(-50%, -50%)';
    }

    document.addEventListener('click', outsideClickHandler, true);
    if (desktopSettings) popover.querySelector('.agent-settings-close').focus({preventScroll:true});
    else inputEl.focus();
}

// --- Bubble role picker ---

function showBubbleRolePicker(btn, agentName) {
    // Close any existing picker and reset z-index on its parent message
    document.querySelectorAll('.bubble-role-picker').forEach(p => {
        const msg = p.closest('.message');
        if (msg) msg.style.zIndex = '';
        p.remove();
    });

    const currentRole = (_agentRoles[agentName] || '').toLowerCase();
    const picker = document.createElement('div');
    picker.className = 'bubble-role-picker';
    const closePicker = () => { if (msgEl) msgEl.style.zIndex = ''; picker.remove(); };

    // None chip
    const noneChip = document.createElement('button');
    noneChip.className = 'role-preset-chip' + (!currentRole ? ' active' : '');
    noneChip.textContent = 'None';
    noneChip.addEventListener('click', () => { _setRole(agentName, ''); closePicker(); });
    picker.appendChild(noneChip);

    for (const preset of ROLE_PRESETS) {
        const chip = document.createElement('button');
        chip.className = 'role-preset-chip' + (currentRole === preset.label.toLowerCase() ? ' active' : '');
        chip.textContent = `${preset.emoji} ${preset.label}`;
        chip.addEventListener('click', () => { _setRole(agentName, preset.label); closePicker(); });
        picker.appendChild(chip);
    }

    // Saved custom roles
    for (const r of (window.customRoles || [])) {
        if (!r || ROLE_PRESETS.some(p => p.label.toLowerCase() === r.toLowerCase())) continue;
        const chip = document.createElement('button');
        chip.className = 'role-preset-chip' + (currentRole === r.toLowerCase() ? ' active' : '');
        chip.textContent = r;
        chip.addEventListener('click', () => { _setRole(agentName, r); closePicker(); });
        picker.appendChild(chip);
    }

    // Custom text input
    const customRow = document.createElement('div');
    customRow.className = 'bubble-role-custom';
    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.className = 'bubble-role-input';
    customInput.placeholder = 'Custom...';
    customInput.maxLength = 20;
    customInput.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') {
            const val = customInput.value.trim();
            if (val) { _setRole(agentName, val); closePicker(); }
            e.preventDefault();
        }
        if (e.key === 'Escape') { closePicker(); }
    });
    customRow.appendChild(customInput);
    picker.appendChild(customRow);

    // Place inside the chat-bubble, positioned below the clicked button
    const bubble = btn.closest('.chat-bubble');
    const msgEl = btn.closest('.message');
    if (msgEl) msgEl.style.zIndex = '50';
    bubble.appendChild(picker);

    // Position picker below the button that was clicked
    requestAnimationFrame(() => {
        const btnRect = btn.getBoundingClientRect();
        const bubbleRect = bubble.getBoundingClientRect();
        picker.style.top = (btnRect.bottom - bubbleRect.top + 4) + 'px';
        picker.style.left = (btnRect.left - bubbleRect.left) + 'px';
        picker.style.right = 'auto';

        // Flip upward if picker would overflow below the footer/viewport
        const pickerRect = picker.getBoundingClientRect();
        const footerEl = document.querySelector('footer');
        const maxBottom = footerEl ? footerEl.getBoundingClientRect().top : window.innerHeight - 20;
        if (pickerRect.bottom > maxBottom) {
            picker.style.top = 'auto';
            picker.style.bottom = (bubbleRect.bottom - btnRect.top + 4) + 'px';
        }
        // Nudge left if overflowing right edge
        if (pickerRect.right > window.innerWidth - 10) {
            picker.style.left = 'auto';
            picker.style.right = '0';
        }
    });

    // Close on outside click (next tick to avoid catching the current click)
    setTimeout(() => {
        const closeHandler = (e) => {
            if (!picker.contains(e.target)) {
                closePicker();
                document.removeEventListener('click', closeHandler, true);
            }
        };
        document.addEventListener('click', closeHandler, true);
    }, 0);
}

function _syncBubbleRolePills(agentName) {
    const role = String(_agentRoles[agentName] || '').trim();
    const pillText = role || 'choose a role';
    document.querySelectorAll('.message').forEach(msg => {
        const senderEl = msg.querySelector('.msg-sender');
        const btn = msg.querySelector('.bubble-role');
        if (!btn || !senderEl || senderEl.textContent !== agentName) return;
        btn.textContent = pillText;
        btn.title = role || 'Set role';
        btn.classList.toggle('has-role', !!role);
    });
}

function _setRole(agentName, role) {
    fetch(`/api/roles/${encodeURIComponent(agentName)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
        body: JSON.stringify({ role }),
    });
    // Optimistic update
    _agentRoles[agentName] = role;
    const pill = document.getElementById(`status-${agentName}`);
    if (pill) updateAgentPill(agentName, pill);
    _syncBubbleRolePills(agentName);
    // If custom role (not in presets), auto-save it
    if (role && !ROLE_PRESETS.some(p => p.label.toLowerCase() === role.toLowerCase())) {
        _addCustomRole(role);
    }
}

function _addCustomRole(role) {
    const list = window.customRoles || [];
    const lower = role.trim().toLowerCase();
    if (list.some(r => r.toLowerCase() === lower)) return;
    const updated = [...list, role.trim()].slice(-20);
    window.customRoles = updated;
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'update_settings', data: { custom_roles: updated } }));
    }
}

function _deleteCustomRole(role) {
    const lower = role.trim().toLowerCase();
    const updated = (window.customRoles || []).filter(r => r.toLowerCase() !== lower);
    window.customRoles = updated;
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'update_settings', data: { custom_roles: updated } }));
    }
    // Unassign from any agents currently using this role
    for (const [agentName, agentRole] of Object.entries(_agentRoles)) {
        if (agentRole && agentRole.toLowerCase() === lower) {
            _setRole(agentName, '');
        }
    }
}

// --- Status ---

const _agentRoles = {};  // name → role string

function fetchRoles() {
    fetch('/api/roles', { headers: { 'X-Session-Token': SESSION_TOKEN } }).then(r => r.json()).then(roles => {
        Object.assign(_agentRoles, roles);
        for (const name of Object.keys(roles || {})) {
            const pill = document.getElementById(`status-${name}`);
            if (pill) updateAgentPill(name, pill);
            _syncBubbleRolePills(name);
        }
    }).catch(() => {});
}

const _ROLE_EMOJI = {
    'planner': '📋', 'builder': '🔨', 'reviewer': '🔍', 'researcher': '🔬',
    'chaos gremlin': '😈', 'red team': '🛡️', 'roast': '🔥', 'hype': '🎉',
};

function updateStatus(data) {
    globalThis._lastAgentStatus = data;
    let active = false;
    // Status broadcasts cover the whole room, including after an agent leaves.
    for (const name of Object.keys(needsInputByAgent)) {
        if (!Object.hasOwn(data, name)) delete needsInputByAgent[name];
    }
    for (const [name, info] of Object.entries(data)) {
        if (name === 'paused') continue;
        const pill = document.getElementById(`status-${name}`);
        if (!pill) continue;

        pill.classList.remove('available', 'working', 'offline');
        // Pending pills keep their pending animation (set in buildStatusPills)
        if (!pill.classList.contains('pending')) {
            if (info.busy && info.available) {
                pill.classList.add('working');
            } else if (info.available) {
                pill.classList.add('available');
            } else {
                pill.classList.add('offline');
            }
        }
        const online = info.available === true;
        const pending = pill.classList.contains('pending');
        const needsInput = online && !pending && info.needs_input === true;
        const hasError = online && !pending && info.error === true;
        const bgTask = (online && !pending && typeof info.background_task === 'string')
            ? info.background_task.trim()
            : '';
        if (bgTask || (online && !pending && info.busy && !needsInput && !hasError)) active = true;
        pill.classList.toggle('has-error', hasError);
        pill.dataset.errorHint = hasError ? (info.error_hint || '') : '';
        pill.classList.toggle('background-task', !!bgTask);
        pill.dataset.backgroundTask = bgTask;

        const color = colorOverrides[name] || info.color;
        if (color) pill.style.setProperty('--agent-color', color);

        // Track role (displayed on bubbles, not on pill)
        if (info.role !== undefined) {
            _agentRoles[name] = info.role;
            _syncBubbleRolePills(name);
        }
        updateNeedsInputIndicator(name, pill, needsInput);
    }
    setTitleActivity(active);
    window.refreshTerminalAgents?.();
}

function updateTyping(agent, active) {
    const indicator = document.getElementById('typing-indicator');
    if (active) {
        indicator.querySelector('.typing-name').textContent = agent;
        indicator.classList.remove('hidden');
        if (autoScroll) scrollToBottom();
    } else {
        indicator.classList.add('hidden');
    }
}

// --- Settings ---

let pendingChannelSwitch = null;

function applySettings(data) {
    if (data.title) {
        document.getElementById('room-title').textContent = data.title;
        documentTitle = data.title;
        updateDocumentTitle();
    }
    if (data.username) {
        username = data.username;
        document.getElementById('setting-username').value = username;
    }
    if (data.font) {
        document.body.classList.remove('font-mono', 'font-serif', 'font-sans');
        document.body.classList.add('font-' + data.font);
        document.getElementById('setting-font').value = data.font;
    }
    if (data.username || data.font) syncInputHeight();
    if (data.max_agent_hops !== undefined) {
        document.getElementById('setting-hops').value = data.max_agent_hops;
    }
    if (data.history_limit !== undefined) {
        document.getElementById('setting-history').value = String(data.history_limit);
    }
    if (data.contrast) {
        document.body.classList.toggle('high-contrast', data.contrast === 'high');
        document.getElementById('setting-contrast').value = data.contrast;
    }
    if (data.rules_refresh_interval !== undefined) {
        document.getElementById('setting-rules-refresh').value = String(data.rules_refresh_interval);
    }
    if (typeof data.prompt_include_trigger_text === 'boolean') {
        const toggle = document.getElementById('setting-prompt-include-trigger-text');
        toggle.checked = data.prompt_include_trigger_text;
        toggle.disabled = false;
    }
    if (Array.isArray(data.custom_roles)) {
        window.customRoles = data.custom_roles;
    }
    if (data.channels && Array.isArray(data.channels)) {
        channelList = data.channels;
        // If active channel was deleted, switch to general
        if (!channelList.includes(activeChannel)) {
            activeChannel = 'general';
            localStorage.setItem('coagentspace-channel', 'general');
            Store.set('activeChannel', 'general');
            filterMessagesByChannel();
        }
        renderChannelSidebar();

        if (pendingChannelSwitch && channelList.includes(pendingChannelSwitch)) {
            const name = pendingChannelSwitch;
            pendingChannelSwitch = null;
            switchChannel(name);
        }
    }
}

function clearChat() {
    const menu = document.getElementById('channel-actions');
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    menu.open = false;
    menu.querySelector('summary').focus();
    if (window.confirm('Clear chat in #' + activeChannel + '?')) {
        ws.send(JSON.stringify({ type: 'message', text: '/clear', sender: username, channel: activeChannel }));
    }
}

function saveSettings() {
    const newUsername = document.getElementById('setting-username').value.trim();
    const newFont = document.getElementById('setting-font').value;
    const newHops = document.getElementById('setting-hops').value;
    const histVal = document.getElementById('setting-history').value;
    const newHistory = histVal === 'all' ? 'all' : (parseInt(histVal) || 50);
    const newContrast = document.getElementById('setting-contrast').value;
    const newRulesRefresh = document.getElementById('setting-rules-refresh').value;

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
            type: 'update_settings',
            data: {
                username: newUsername || 'user',
                font: newFont,
                max_agent_hops: parseInt(newHops) || 10,
                history_limit: newHistory,
                contrast: newContrast,
                rules_refresh_interval: parseInt(newRulesRefresh) || 0,
            }
        }));
    }
}

function setupSettingsKeys() {
    const triggerTextToggle = document.getElementById('setting-prompt-include-trigger-text');
    triggerTextToggle.addEventListener('change', () => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            triggerTextToggle.checked = !triggerTextToggle.checked;
            showToast('Settings could not be saved while disconnected.', 'error');
            return;
        }
        ws.send(JSON.stringify({
            type: 'update_settings',
            data: { prompt_include_trigger_text: triggerTextToggle.checked },
        }));
    });

    // Auto-save on blur/Enter for text/number fields
    for (const id of ['setting-username', 'setting-hops']) {
        const el = document.getElementById(id);
        el.addEventListener('blur', () => saveSettings());
        el.addEventListener('keydown', (e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                el.blur();
            }
        });
    }

    // Auto-save on change for selects
    for (const id of ['setting-font', 'setting-history', 'setting-contrast', 'setting-rules-refresh', 'setting-theme']) {
        const el = document.getElementById(id);
        el.addEventListener('change', () => {
            if (id === 'setting-theme') return; // Theme is saved locally by theme.js.
            // Apply contrast immediately (don't wait for server round-trip)
            if (id === 'setting-contrast') {
                document.body.classList.toggle('high-contrast', el.value === 'high');
            }
            saveSettings();
        });
    }
}

// --- Toast notifications ---

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('toast--visible'));
    setTimeout(() => {
        toast.classList.remove('toast--visible');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

// --- Export / Import ---

async function exportHistory() {
    try {
        const resp = await fetch('/api/export', {
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            showToast(err.error || 'Export failed', 'error');
            return;
        }
        const blob = await resp.blob();
        const disposition = resp.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="(.+?)"/);
        const filename = match ? match[1] : 'coagentspace-export.zip';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);
        const counts = [];
        // Parse counts from manifest if possible, or just show success
        showToast('History exported', 'success');
    } catch (e) {
        showToast('Export failed: ' + e.message, 'error');
    }
}

async function importHistory(input) {
    const file = input.files[0];
    if (!file) return;
    input.value = ''; // Reset so same file can be picked again
    const btn = document.getElementById('import-history-btn');
    const origText = btn.textContent;
    btn.textContent = 'Importing...';
    btn.disabled = true;
    try {
        const formData = new FormData();
        formData.append('file', file);
        const resp = await fetch('/api/import', {
            method: 'POST',
            headers: { 'X-Session-Token': SESSION_TOKEN },
            body: formData,
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
            showToast(data.error || 'Import failed', 'error');
            return;
        }
        // Build result message
        const parts = [];
        const s = data.sections || {};
        if (s.messages) parts.push(`${s.messages.created} messages`);
        if (s.jobs) parts.push(`${s.jobs.created} jobs`);
        if (s.rules) parts.push(`${s.rules.created} rules`);
        if (s.summaries) parts.push(`${s.summaries.created + (s.summaries.updated || 0)} summaries`);
        const dupes = (s.messages?.duplicates || 0) + (s.jobs?.duplicates || 0) + (s.rules?.duplicates || 0);
        let msg = 'Imported ' + parts.join(', ');
        if (dupes > 0) msg += ` (${dupes} duplicates skipped)`;
        if (data.warnings && data.warnings.length > 0) {
            msg += `. ${data.warnings.length} warning(s)`;
        }
        showToast(msg, 'success');
    } catch (e) {
        showToast('Import failed: ' + e.message, 'error');
    } finally {
        btn.textContent = origText;
        btn.disabled = false;
    }
}

// --- Keyboard shortcuts ---

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        if (e.target.closest?.('#settings-dialog, #quote-editor')) return;
        const modal = document.getElementById('image-modal');
        const modalOpen = modal && !modal.classList.contains('hidden');

        if (e.key === 'Escape') {
            const convertModal = document.getElementById('convert-job-modal');
            if (convertModal && !convertModal.classList.contains('hidden')) { closeConvertJobModal(); return; }
            const deleteJobModal = document.getElementById('delete-job-modal');
            if (deleteJobModal && !deleteJobModal.classList.contains('hidden')) { closeDeleteJobModal(); return; }
            if (modalOpen) { closeImageModal(); return; }
            if (replyingTo) { cancelReply(); }
        }
        if (modalOpen && e.key === 'ArrowLeft') { e.preventDefault(); modalPrev(e); }
        if (modalOpen && e.key === 'ArrowRight') { e.preventDefault(); modalNext(e); }

    });
}

// --- Slash command menu ---

function getChannelComposerPlaceholder() {
    const hints = window.innerWidth <= 520
        ? ' · @ / · Shift+Enter'
        : ' · @ mention, / command, Shift+Enter new line';
    return 'Message #' + activeChannel + hints;
}

function updateChannelComposerPlaceholder() {
    const input = document.getElementById('input');
    if (input && !input.classList.contains('slash-hint-active')) {
        input.placeholder = quotedSelections.length ? 'Add a prompt (optional)' : getChannelComposerPlaceholder();
    }
}
window.updateChannelComposerPlaceholder = updateChannelComposerPlaceholder;

function showSlashHint(text) {
    const input = document.getElementById('input');
    if (!input) return;
    input.placeholder = text;
    input.classList.add('slash-hint-active');
    setTimeout(() => {
        input.classList.remove('slash-hint-active');
        updateChannelComposerPlaceholder();
    }, 3000);
}

const SLASH_COMMANDS = [
    { cmd: '/artchallenge', desc: 'SVG art challenge — all agents create artwork (optional theme)', broadcast: true },
    { cmd: '/hatmaking', desc: 'All agents design a hat to wear on their avatar', broadcast: true },
    { cmd: '/roastreview', desc: 'Get all agents to review and roast each other\'s work', broadcast: true },
    { cmd: '/poetry haiku', desc: 'Agents write a haiku about the codebase', broadcast: true },
    { cmd: '/poetry limerick', desc: 'Agents write a limerick about the codebase', broadcast: true },
    { cmd: '/poetry sonnet', desc: 'Agents write a sonnet about the codebase', broadcast: true },
    { cmd: '/summary', desc: 'Summarize recent messages — tag an agent (e.g. /summary @claude)', broadcast: false, needsMention: true },
    { cmd: '/summarise', desc: 'Summarize recent messages — tag an agent (e.g. /summarise @claude)', broadcast: false, needsMention: true, hidden: true },
    { cmd: '/continue', desc: 'Resume after loop guard pauses', broadcast: false },
    { cmd: '/clear', desc: 'Clear messages in current channel', broadcast: false },
];

let slashMenuIndex = 0;
let slashMenuVisible = false;
let mentionMenuIndex = 0;
let mentionMenuVisible = false;
let mentionMenuStart = -1;  // cursor position of the '@'

let slashCatalog = null;
let slashMatches = [];

function closeSlashMenu() {
    document.getElementById('slash-menu').classList.add('hidden');
    slashMenuVisible = false;
    slashCatalog = null;
    slashMatches = [];
}

function refreshSlashMenu() {
    const text = document.getElementById('input').value;
    if (slashMenuVisible || /^(?:@[\w-]+\s+)?\//.test(text)) updateSlashMenu(text);
}

async function loadSlashCatalog(catalog) {
    try {
        const response = await fetch(`/api/agent/${encodeURIComponent(catalog.name)}/capabilities`, {
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
        if (!response.ok) throw new Error();
        catalog.items = await response.json();
    } catch {
        catalog.items = [];
        catalog.error = 'Could not load skills and MCP servers';
    }
    // The user may have changed recipients, closed the menu or sent the draft.
    if (slashCatalog === catalog) refreshSlashMenu();
}

function updateSlashMenu(text) {
    const menu = document.getElementById('slash-menu');
    const match = text.match(/^(@([\w-]+)\s+)?\/(\S*|poetry [^\n]*)$/);
    if (!match) return closeSlashMenu();

    const recipients = new Set(activeMentions);
    if (match[2]) recipients.add(match[2].toLowerCase());
    const name = recipients.size === 1 ? [...recipients][0] : null;
    const agent = name && agentConfig[name];
    const query = match[3].toLowerCase();
    const commands = match[1] ? [] : SLASH_COMMANDS.filter(c => !c.hidden && c.cmd.startsWith('/' + query));
    if (agent && agent.state !== 'pending' && ['codex', 'claude', 'antigravity'].includes(agent.base)) {
        if (slashCatalog?.name !== name) {
            slashCatalog = { name, filter: 'All' };
            loadSlashCatalog(slashCatalog);
        }
    } else {
        slashCatalog = null;
    }

    const catalog = slashCatalog;
    const filter = catalog?.filter || 'All';
    const items = (catalog?.items || []).filter(item =>
        item.name.toLowerCase().includes(query) || item.kind.toLowerCase() === query);
    const room = filter === 'Room' || filter === 'All' ? commands : [];
    // Exact room commands keep their existing Enter behavior, even on a name collision.
    if (room.length === 1 && room[0].cmd === '/' + query) return closeSlashMenu();
    slashMatches = catalog && !catalog.items ? [] :
        [...items.filter(item => filter === 'All' || item.kind === filter), ...room];
    if (!slashMatches.length && !catalog) return closeSlashMenu();

    menu.replaceChildren();
    menu.scrollTop = 0;
    slashMenuIndex = 0;
    if (catalog) {
        const bar = document.createElement('div');
        bar.className = 'slash-filters';
        const label = document.createElement('strong');
        label.textContent = agent.label || name;
        bar.append(label);
        for (const kind of match[1] ? ['All', 'Skill', 'MCP'] : ['All', 'Skill', 'MCP', 'Room']) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = kind === 'Skill' ? 'Skills' : kind;
            button.setAttribute('aria-pressed', String(kind === filter));
            button.onmousedown = e => e.preventDefault();
            button.onclick = () => {
                catalog.filter = kind;
                refreshSlashMenu();
                focusComposerInput();
            };
            bar.append(button);
        }
        menu.append(bar);
        if (!catalog.items || catalog.error || !slashMatches.length) {
            const hint = document.createElement('div');
            hint.className = 'slash-empty';
            hint.textContent = catalog.error || (!catalog.items ? 'Loading skills and MCP servers…' : 'No matches');
            menu.append(hint);
        }
    }
    slashMatches.forEach((item, i) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'slash-item' + (i === 0 ? ' active' : '');
        const desc = item.desc || (item.kind === 'MCP' ? 'MCP server' : '');
        row.title = desc;
        if (catalog) {
            const tag = document.createElement('span');
            tag.className = 'slash-kind';
            tag.textContent = item.kind || 'Room';
            row.append(tag);
        }
        row.insertAdjacentHTML('beforeend', `<span class="slash-cmd">${escapeHtml(item.cmd || item.name)}</span><span class="slash-desc">${escapeHtml(desc)}</span>`);
        row.onmousedown = e => e.preventDefault();
        row.onclick = () => selectSlashCommand(item);
        row.onmousemove = () => {
            if (slashMenuIndex === i) return;
            menu.querySelector('.slash-item.active')?.classList.remove('active');
            slashMenuIndex = i;
            row.classList.add('active');
        };
        menu.append(row);
    });
    menu.classList.remove('hidden');
    slashMenuVisible = true;
}

function selectSlashCommand(item) {
    const input = document.getElementById('input');
    if (item.kind) {
        const prefix = input.value.slice(0, input.value.indexOf('/'));
        const skillPrefix = agentConfig[slashCatalog.name].base === 'codex' ? '$' : '';
        const ref = item.kind === 'MCP' ? 'MCP server `' + item.name + '`' : 'skill `' + skillPrefix + item.name + '`';
        input.value = prefix + 'Use ' + ref + ' — ';
    } else {
        input.value = item.cmd;
    }
    closeSlashMenu();
    syncInputHeight(input);
    updateSendButton();
    input.focus();
}

// --- Mention autocomplete ---

function getMentionCandidates() {
    // Build list: registered agents + "all agents" + username (self) + known humans
    const candidates = [];
    for (const [name, cfg] of Object.entries(agentConfig)) {
        if (cfg.state === 'pending') continue;
        candidates.push({ name, label: cfg.label || name, color: cfg.color });
    }
    candidates.push({ name: 'all agents', label: 'all agents', color: 'var(--accent)' });
    return candidates;
}

function updateMentionMenu() {
    const menu = document.getElementById('mention-menu');
    const input = document.getElementById('input');
    const text = input.value;
    const cursor = input.selectionStart;

    // Don't show if slash menu is active
    if (slashMenuVisible) {
        menu.classList.add('hidden');
        mentionMenuVisible = false;
        return;
    }

    // Find the '@' before cursor that starts this mention
    let atPos = -1;
    for (let i = cursor - 1; i >= 0; i--) {
        if (text[i] === '@') { atPos = i; break; }
        // Allow spaces if we are still matching a multi-word label like "all agents"
        if (!/[\w\-\s]/.test(text[i])) break;
        // Optimization: don't look back more than 30 chars
        if (cursor - i > 30) break;
    }

    if (atPos < 0 || (atPos > 0 && /\w/.test(text[atPos - 1]))) {
        // No @ found, or @ is mid-word (e.g. email)
        menu.classList.add('hidden');
        mentionMenuVisible = false;
        return;
    }

    const query = text.slice(atPos + 1, cursor).toLowerCase();
    mentionMenuStart = atPos;

    const candidates = getMentionCandidates();
    const matches = candidates.filter(c =>
        c.name.toLowerCase().includes(query) || c.label.toLowerCase().includes(query)
    );

    if (matches.length === 0) {
        menu.classList.add('hidden');
        mentionMenuVisible = false;
        return;
    }

    menu.innerHTML = '';
    mentionMenuIndex = Math.min(mentionMenuIndex, matches.length - 1);

    matches.forEach((item, i) => {
        const row = document.createElement('div');
        row.className = 'mention-item' + (i === mentionMenuIndex ? ' active' : '');
        row.dataset.name = item.name;
        row.innerHTML = `<span class="mention-dot" style="background: ${escapeHtml(item.color)}"></span><span class="mention-name">${escapeHtml(item.label)}</span>`;
        row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            selectMention(item.name);
        });
        row.addEventListener('mouseenter', () => {
            mentionMenuIndex = i;
            menu.querySelectorAll('.mention-item').forEach((el, j) => el.classList.toggle('active', j === i));
        });
        menu.appendChild(row);
    });

    menu.classList.remove('hidden');
    mentionMenuVisible = true;
}

let _lastMentionedAgent = ''; // track most recent mention for auto-assignment

function selectMention(name) {
    const input = document.getElementById('input');
    _lastMentionedAgent = name; // remember for auto-assigning jobs
    const text = input.value;
    const cursor = input.selectionStart;
    // Replace from @ to cursor with @name + space
    const before = text.slice(0, mentionMenuStart);
    const after = text.slice(cursor);
    const mention = `@${name} `;
    input.value = before + mention + after;
    syncInputHeight(input);
    const newPos = mentionMenuStart + mention.length;
    input.setSelectionRange(newPos, newPos);
    input.focus();
    document.getElementById('mention-menu').classList.add('hidden');
    mentionMenuVisible = false;
}

// --- Input ---

function _getMaxInputHeight() {
    return Math.max(40, Math.floor(window.innerHeight * 0.4));
}

function syncInputHeight(input) {
    const el = input || document.getElementById('input');
    if (!el) return;
    if (el.id === 'input' && window.CSS?.supports('field-sizing', 'content')) return;
    if (!el.value) {
        el.style.height = '';
        return;
    }
    el.style.height = 'auto';
    const borderHeight = el.offsetHeight - el.clientHeight;
    el.style.height = Math.min(el.scrollHeight + borderHeight, _getMaxInputHeight()) + 'px';
}

// Opt-in, tab-local diagnostics. Only durations are displayed, never typed text.
function showInputTiming(input) {
    const hint = document.getElementById('mention-input-hint');
    if (!window.PerformanceObserver?.supportedEntryTypes.includes('event')) {
        hint.textContent = 'Input timing unavailable';
        return;
    }
    hint.textContent = 'Input timing · waiting for ≥16 ms';
    let peak = 0, queue = 0, handler = 0;
    const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
            if (entry.target !== input ||
                !['keydown', 'beforeinput', 'input', 'compositionupdate'].includes(entry.name)) continue;
            peak = Math.max(peak, entry.duration);
            queue = Math.max(queue, Math.round(entry.processingStart - entry.startTime));
            handler = Math.max(handler, Math.round(entry.processingEnd - entry.processingStart));
        }
        if (!peak) return;
        const text = `Peak ${peak} ms · max queue ${queue} · max handler ${handler}`;
        if (hint.textContent !== text) hint.textContent = text;
    });
    observer.observe({ type: 'event', durationThreshold: 16 });
}

function setupInput() {
    const input = document.getElementById('input');
    if (new URLSearchParams(location.search).get('inputTiming') === '1') showInputTiming(input);
    updateChannelComposerPlaceholder();
    input.addEventListener('focus', updateChannelComposerPlaceholder);
    window.addEventListener('resize', updateChannelComposerPlaceholder);
    syncInputHeight(input);
    window.addEventListener('resize', () => syncInputHeight(input));

    input.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (mentionMenuVisible) {
            const menu = document.getElementById('mention-menu');
            const items = menu.querySelectorAll('.mention-item');
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                mentionMenuIndex = (mentionMenuIndex - 1 + items.length) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === mentionMenuIndex));
                return;
            }
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                mentionMenuIndex = (mentionMenuIndex + 1) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === mentionMenuIndex));
                return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                const active = items[mentionMenuIndex];
                if (active) {
                    selectMention(active.dataset.name);
                }
                return;
            }
            if (e.key === 'Escape') {
                menu.classList.add('hidden');
                mentionMenuVisible = false;
                return;
            }
        }
        if (slashMenuVisible) {
            const menu = document.getElementById('slash-menu');
            const items = menu.querySelectorAll('.slash-item');
            if (items.length && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                e.preventDefault();
                const step = e.key === 'ArrowUp' ? -1 : 1;
                slashMenuIndex = (slashMenuIndex + step + items.length) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === slashMenuIndex));
                items[slashMenuIndex].scrollIntoView({ block: 'nearest' });
                return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                if (slashCatalog && !slashCatalog.items) {
                    e.preventDefault();
                    return;
                }
                const active = slashMatches[slashMenuIndex];
                if (active) {
                    e.preventDefault();
                    selectSlashCommand(active);
                    if (e.key === 'Enter' && !active.kind) sendMessage();
                    return;
                }
            }
            if (e.key === 'Escape') {
                closeSlashMenu();
                return;
            }
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    // Auto-resize + slash menu + mention menu + send button state
    let lastInputValue = input.value;
    function onInputChange(event) {
        lastInputValue = input.value;
        syncInputHeight(input);
        if (event.isComposing) return;
        updateSlashMenu(input.value);
        updateMentionMenu();
        updateSendButton();
    }
    input.addEventListener('input', onInputChange);
    // Voice typing doesn't always fire 'input' — catch with additional events
    input.addEventListener('compositionend', onInputChange);
    input.addEventListener('change', onInputChange);
    // Fallback poll for speech-to-text that bypasses all events
    setInterval(() => {
        if (input.value !== lastInputValue) {
            lastInputValue = input.value;
            syncInputHeight(input);
            updateSendButton();
        }
    }, 300);
    updateSendButton();
}

function updateSendButton() {
    const input = document.getElementById('input');
    const group = document.querySelector('.send-group');
    if (!input || !group) return;
    const hasContent = input.value.trim().length > 0 || pendingAttachments.length > 0 || quotedSelections.length > 0;
    const connected = ws?.readyState === WebSocket.OPEN;
    const send = document.getElementById('send');
    send.disabled = !hasContent || !connected || uploadsInFlight > 0;
    group.classList.toggle('inactive', send.disabled);
    send.title = !connected ? 'Reconnecting… Your draft is kept here.' :
        uploadsInFlight ? 'Wait for the image upload to finish' : 'Send message (Enter)';
}

function sendMessage() {
    const input = document.getElementById('input');
    let text = input.value.trim();

    if (!text && !pendingAttachments.length && !quotedSelections.length) return;
    if (uploadsInFlight) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        showToast('Message not sent. Your draft is still here while the connection reconnects.', 'error');
        return;
    }

    if (/^\/clear(?:\s|$)/i.test(text) && window.confirmClearChat) {
        window.confirmClearChat(true);
        return;
    }

    // Prepend active mention toggles if the message doesn't already mention them
    // Skip for non-broadcast slash commands (e.g. /clear, /continue)
    let skipMentions = false;
    let isCommand = false;
    if (text.startsWith('/')) {
        const cmdWord = text.split(/\s/)[0].toLowerCase();
        const matchedCmd = SLASH_COMMANDS.find(c => c.cmd.startsWith(cmdWord) || cmdWord.startsWith(c.cmd.split(/\s/)[0]));
        isCommand = matchedCmd?.cmd.split(/\s/)[0] === cmdWord;
        if (matchedCmd && !matchedCmd.broadcast) {
            skipMentions = true;
        }
        // Commands that need an @mention — show hint and keep command in input
        if (matchedCmd && matchedCmd.needsMention && !/@\w[\w-]*/.test(text)) {
            const canonical = matchedCmd.cmd.split(/\s/)[0];  // e.g. '/summary'
            input.value = canonical + ' @';
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            showSlashHint(`Tag an agent: ${canonical} @claude`);
            // Trigger mention autocomplete for the '@'
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return;
        }
    }
    if (activeMentions.size > 0 && (text || quotedSelections.length) && !skipMentions) {
        // Only prepend if user didn't already @mention these agents
        const lower = text.toLowerCase();
        const missing = [...activeMentions].filter(n => !lower.includes(`@${n}`));
        if (missing.length > 0) {
            text = [...missing.map(n => `@${n}`), text].join(' ').trimEnd();
        }
    }

    const payload = {
        type: 'message',
        text: isCommand ? text : withMessageQuotes(text, quotedSelections),
        sender: username,
        channel: activeChannel,
        attachments: pendingAttachments.map(a => ({
            path: a.path,
            name: a.name,
            url: a.url,
        })),
    };
    if (replyingTo) {
        payload.reply_to = replyingTo.id;
    }

    try {
        ws.send(JSON.stringify(payload));
    } catch (err) {
        showToast('Message not sent. Your draft is still here while the connection reconnects.', 'error');
        return;
    }

    if (slashMenuVisible) closeSlashMenu();
    input.value = '';
    syncInputHeight(input);
    clearAttachments();
    cancelReply();
    if (!isCommand && quotedSelections.length) {
        quotedSelections.length = 0;
        renderQuotePreviews();
    }
    updateSendButton();
    input.focus();
    scrollToBottom(true);
}

// --- Image paste/drop ---

function setupPaste() {
    document.addEventListener('paste', async (e) => {
        if (e.target.closest?.('#quote-editor')) return;
        const items = e.clipboardData?.items;
        if (!items) return;

        // Route to job upload if job input is focused
        const jobInput = document.getElementById('jobs-conv-input-text');
        const isJobFocused = jobInput && document.activeElement === jobInput;

        for (const item of items) {
            if (item.type.startsWith('image/')) {
                e.preventDefault();
                const file = item.getAsFile();
                if (isJobFocused) {
                    await uploadJobImage(file);
                } else {
                    await uploadImage(file);
                }
            }
        }
    });
}

function setupDragDrop() {
    const dropzone = document.getElementById('dropzone');
    let dragCount = 0;

    document.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dragCount++;
        if (e.dataTransfer?.types?.includes('Files')) {
            dropzone.classList.remove('hidden');
        }
    });

    document.addEventListener('dragleave', (e) => {
        e.preventDefault();
        dragCount--;
        if (dragCount <= 0) {
            dragCount = 0;
            dropzone.classList.add('hidden');
        }
    });

    document.addEventListener('dragover', (e) => {
        e.preventDefault();
    });

    document.addEventListener('drop', async (e) => {
        e.preventDefault();
        dragCount = 0;
        dropzone.classList.add('hidden');

        const files = e.dataTransfer?.files;
        if (!files) return;

        for (const file of files) {
            if (file.type.startsWith('image/')) {
                await uploadImage(file);
            }
        }
    });
}

function handleComposerFiles(input) {
    return Promise.all([...input.files].filter(file => file.type.startsWith('image/')).map(uploadImage))
        .finally(() => { input.value = ''; updateSendButton(); });
}
window.handleComposerFiles = handleComposerFiles;

async function uploadImage(file) {
    const form = new FormData();
    form.append('file', file);
    const attach = document.getElementById('attachment-button');
    uploadsInFlight++;
    attach.setAttribute('aria-busy', 'true');
    attach.querySelector('span').textContent = 'Uploading…';
    updateSendButton();

    try {
        const resp = await fetch('/api/upload', { method: 'POST', headers: { 'X-Session-Token': SESSION_TOKEN }, body: form });
        const data = await resp.json();
        if (!resp.ok || !data.url) {
            const limit = /max (\d+ MB)/i.exec(data.error || '');
            const reason = limit ? 'Choose an image under ' + limit[1] + '.' :
                resp.status === 400 ? 'Choose a supported image, such as PNG or JPEG.' : '';
            showAttachmentError(file, reason);
            return;
        }

        pendingAttachments.push({
            path: data.path,
            name: data.name,
            url: data.url,
        });

        renderAttachments();
    } catch {
        showAttachmentError(file, '');
    } finally {
        if (--uploadsInFlight === 0) {
            attach.removeAttribute('aria-busy');
            attach.querySelector('span').textContent = 'Attach';
        }
        updateSendButton();
    }
}

function showAttachmentError(file, reason) {
    const row = document.createElement('div');
    row.className = 'attachment-error';
    row.setAttribute('role', 'alert');
    const text = document.createElement('span');
    text.textContent = 'Could not attach ' + file.name + '. ' + (reason || 'Check your connection and try again.');
    const retry = document.createElement('button');
    retry.className = 'settings-btn';
    retry.textContent = reason ? 'Choose image' : 'Retry';
    retry.onclick = () => {
        row.remove();
        if (reason) document.getElementById('composer-attachment-input').click();
        else uploadImage(file);
    };
    const dismiss = document.createElement('button');
    dismiss.className = 'dismiss-btn';
    dismiss.setAttribute('aria-label', 'Dismiss upload error');
    dismiss.textContent = '×';
    dismiss.onclick = () => row.remove();
    row.append(text, retry, dismiss);
    document.getElementById('attachments').after(row);
}

function renderAttachments() {
    const container = document.getElementById('attachments');
    container.innerHTML = '';

    pendingAttachments.forEach((att, i) => {
        const wrap = document.createElement('div');
        wrap.className = 'attachment-preview';
        wrap.innerHTML = `
            <img src="${escapeHtml(att.url)}" alt="${escapeHtml(att.name)}" onclick="openImageModal(${escapeJsArg(att.url)})" title="Click to preview">
            <button class="remove-btn" onclick="removeAttachment(${i})">x</button>
        `;
        container.appendChild(wrap);
    });
    repositionScrollAnchor();
}

function removeAttachment(index) {
    pendingAttachments.splice(index, 1);
    renderAttachments();
    updateSendButton();
}

function clearAttachments() {
    pendingAttachments = [];
    document.querySelectorAll('.attachment-error').forEach(row => row.remove());
    document.getElementById('attachments').innerHTML = '';
    repositionScrollAnchor();
}

// --- Scroll tracking ---

function setupScroll() {
    const timeline = document.getElementById('timeline');
    const messages = document.getElementById('messages');

    timeline.addEventListener('pointerdown', () => {
        stopTimelineWheelScroll();
        followScrollTarget = null;
    });

    timeline.addEventListener('wheel', event => {
        if (!isDesktopRoom() || !event.deltaY || event.ctrlKey || event.shiftKey ||
            Math.abs(event.deltaX) > Math.abs(event.deltaY) || !event.cancelable) return;
        if (timeline.scrollHeight <= timeline.clientHeight || hasNestedTimelineScrollArea(event.target, timeline)) {
            stopTimelineWheelScroll();
            return;
        }

        if (event.deltaY < 0) {
            manualScrollIntent = true;
            if (autoScroll || followScrollTarget !== null) {
                autoScroll = false;
                stopTimelineWheelScroll();
                followScrollTarget = null;
                timeline.scrollTo({ top: timeline.scrollTop, behavior: 'instant' });
            }
        } else {
            manualScrollIntent = false;
        }

        // Mouse wheels also report small, non-round pixel deltas in WKWebView.
        // Accumulate them all, including successive steps with different magnitudes.
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && event.buttons) {
            stopTimelineWheelScroll();
            return;
        }
        const delta = event.deltaMode === 1 ? event.deltaY * 48
            : event.deltaMode === 2 ? event.deltaY * timeline.clientHeight
            : event.deltaY;
        if (timelineReducedMotion.matches) {
            // A queued native wheel animation can overwrite an immediate jump to latest.
            stopTimelineWheelScroll();
            timeline.scrollBy({top: delta, behavior: 'instant'});
            event.preventDefault();
        } else if (animateTimelineWheel(timeline, delta)) {
            event.preventDefault();
        }
    }, { passive: false });

    timeline.addEventListener('scroll', () => {
        if (!isChannelTimelineVisible(activeChannel)) return;
        const top = timeline.scrollTop;
        const distFromBottom = timeline.scrollHeight - top - timeline.clientHeight;
        // Images may grow the document between a jump and its first scroll event.
        // If the reader hasn't moved, let ResizeObserver keep the tail pinned.
        if (autoScroll && !manualScrollIntent && top === pinnedScrollTop && distFromBottom > 2) return;
        const wasFollowing = autoScroll;
        const wasUnread = unreadCount;
        if (distFromBottom <= 1) manualScrollIntent = false;
        if (manualScrollIntent) {
            autoScroll = false;
        } else if (followScrollTarget !== null && distFromBottom > 2) {
            autoScroll = true;
        } else {
            autoScroll = distFromBottom < 60;
            if (distFromBottom <= 2) followScrollTarget = null;
        }

        pinnedScrollTop = isDesktopRoom() && distFromBottom <= 2 ? top : null;
        if (autoScroll && followScrollTarget === null) {
            unreadCount = 0;
            const visible = [...document.querySelectorAll('.message[data-id][data-channel]')]
                .filter(message => message.dataset.channel === activeChannel);
            const ids = timelineMessageIds(activeChannel);
            const lastVisibleId = visible.length ? Number(visible[visible.length - 1].dataset.id) : null;
            if (ids.length && (lastVisibleId === null || lastVisibleId !== ids[ids.length - 1])) {
                void loadTimelinePage('newer');
            }
        }
        // Avoid rewriting the floating button and measuring the footer on every frame.
        if (wasFollowing !== autoScroll || wasUnread !== unreadCount ||
            document.getElementById('scroll-anchor').classList.contains('hidden') !== autoScroll) {
            updateDocumentTitle();
            updateScrollAnchor();
        } else if (distFromBottom <= 2) {
            globalThis.reportDesktopRead?.();
        }
        dayFloatOnScroll();
        if (top < 80 && (!isDesktopRoom() || !autoScroll)) void loadTimelinePage('older');
    });

    // Keep pinned to bottom when content changes (e.g. images load)
    const resizeObserver = new ResizeObserver(() => {
        if (!isChannelTimelineVisible(activeChannel)) return;
        if (autoScroll && historyReplayComplete) {
            const bottom = timeline.scrollHeight - timeline.clientHeight;
            if (followScrollTarget === null) {
                if (bottom !== timeline.scrollTop) scrollToBottom(true);
            } else if (bottom !== followScrollTarget) scrollToBottom();
        } else {
            repositionScrollAnchor();
        }
    });
    resizeObserver.observe(messages);
    resizeObserver.observe(timeline);

    window.addEventListener('resize', repositionScrollAnchor);
}

// --- Reply ---

function copyMessage(msgId, event) {
    if (event) event.stopPropagation();
    const el = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!el) return;
    const msgText = el.querySelector('.msg-text');
    const html = msgText?.innerHTML || '';
    const markdown = el.dataset.rawText || msgText?.innerText || '';
    const done = () => {
        const btn = el.querySelector('.bubble-copy');
        if (btn) {
            btn.classList.add('copied');
            setTimeout(() => btn.classList.remove('copied'), 1500);
        }
    };
    // Rich HTML + raw markdown — rich editors get HTML, code/markdown editors get source
    if (navigator.clipboard.write) {
        navigator.clipboard.write([new ClipboardItem({
            'text/html': new Blob([html], {type: 'text/html'}),
            'text/plain': new Blob([markdown], {type: 'text/plain'}),
        })]).then(done);
    } else {
        navigator.clipboard.writeText(markdown).then(done);
    }
}

function startReply(msgId, event) {
    if (event) event.stopPropagation();
    const el = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!el) return;
    const sender = el.querySelector('.msg-sender')?.textContent?.trim() || '?';
    const text = el.dataset.rawText || el.querySelector('.msg-text')?.textContent || '';
    replyingTo = { id: msgId, sender, text };
    renderReplyPreview();

    // Auto-activate mention chip for the replied-to sender, deactivate others
    const resolved = resolveAgent(sender.toLowerCase());
    if (resolved) {
        for (const btn of document.querySelectorAll('.mention-toggle')) {
            const agent = btn.dataset.agent;
            if (agent === resolved) {
                activeMentions.add(agent);
            } else {
                activeMentions.delete(agent);
            }
            refreshMentionToggle(btn);
        }
        refreshSlashMenu();
    }

    document.getElementById('input').focus();
}

function renderReplyPreview() {
    let container = document.getElementById('reply-preview');
    if (!replyingTo) {
        if (container) container.remove();
        return;
    }
    if (!container) {
        container = document.createElement('div');
        container.id = 'reply-preview';
        const inputRow = document.getElementById('input-row');
        inputRow.parentNode.insertBefore(container, inputRow);
    }
    const truncated = replyingTo.text.length > 100 ? replyingTo.text.slice(0, 100) + '...' : replyingTo.text;
    const color = getColor(replyingTo.sender);
    container.innerHTML = `<span class="reply-preview-label">replying to</span> <span class="sender-ink" style="--sender-color: ${escapeHtml(color)}; font-weight: 600">${escapeHtml(replyingTo.sender)}</span>: ${escapeHtml(truncated)} <button class="dismiss-btn reply-cancel" onclick="cancelReply()">&times;</button>`;
}

function cancelReply() {
    replyingTo = null;
    const el = document.getElementById('reply-preview');
    if (el) el.remove();
}

function withMessageQuotes(text, quotes) {
    const blocks = quotes.map(({ text: excerpt, id, sender, comment = '' }) => {
        // Match the line breaks used by the router's splitlines().
        const block = excerpt.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
            .map(line => '> ' + line).join('\n');
        const author = sender.replace(/\s+/g, ' ').replace(/@/g, '\\@');
        const source = block + '\n\n— #' + id + ' ' + author;
        return comment.trim() ? source + '\n\n' + comment.trim() : source;
    });
    if (text && quotes.some(q => q.comment?.trim())) blocks.push('---');
    if (text) blocks.push(text);
    return blocks.join('\n\n');
}

function openQuoteEditor(quote, anchor) {
    const editor = document.getElementById('quote-editor');
    const comment = editor.querySelector('textarea');
    editor.querySelector('.quote-source').textContent = quote.sender + ' · #' + quote.id;
    editor.querySelector('blockquote').textContent = quote.text;
    editor.returnValue = '';
    comment.value = '';
    if (anchor instanceof Range && CSS.highlights) {
        CSS.highlights.set('quoted-passage', new Highlight(anchor));
    }

    function place() {
        const rect = anchor.getBoundingClientRect();
        const gap = 10;
        const right = window.innerWidth - editor.offsetWidth - gap;
        const bottom = window.innerHeight - editor.offsetHeight - gap;
        let x = rect.right + gap;
        let y = rect.top;
        if (x > right) {
            x = rect.left - editor.offsetWidth - gap;
            if (x < gap) {
                x = rect.left;
                y = rect.bottom + gap <= bottom ? rect.bottom + gap : rect.top - editor.offsetHeight - gap;
            }
        }
        editor.style.left = Math.max(gap, Math.min(x, right)) + 'px';
        editor.style.top = Math.max(gap, Math.min(y, bottom)) + 'px';
    }

    editor.onkeydown = event => {
        if (isImeComposing(event)) return;
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            editor.close('add');
        }
    };
    editor.onclose = () => {
        editor.onclose = null;
        window.removeEventListener('resize', place);
        CSS.highlights?.delete('quoted-passage');
        const value = comment.value;
        comment.value = '';
        if (editor.returnValue !== 'add') return;
        quotedSelections.push({ ...quote, comment: value });
        renderQuotePreviews();
        const previews = document.getElementById('quote-previews');
        previews.scrollTop = previews.scrollHeight;
    };
    editor.showModal();
    place();
    window.addEventListener('resize', place);
}

function renderQuotePreviews() {
    updateSendButton();
    updateChannelComposerPlaceholder();
    let previews = document.getElementById('quote-previews');
    if (!quotedSelections.length) {
        previews?.remove();
        repositionScrollAnchor();
        return;
    }
    if (!previews) {
        previews = document.createElement('div');
        previews.id = 'quote-previews';
        document.getElementById('input-row').before(previews);
    }
    const cards = document.createDocumentFragment();
    for (const [index, quote] of quotedSelections.entries()) {
        const card = document.createElement('div');
        card.className = 'quote-preview';
        const label = document.createElement('span');
        label.className = 'quote-source';
        label.textContent = quote.sender + ' · #' + quote.id;
        const excerpt = document.createElement('span');
        excerpt.className = 'quote-preview-text';
        excerpt.textContent = quote.text;
        const comment = document.createElement('textarea');
        comment.className = 'quote-comment';
        comment.rows = 1;
        comment.placeholder = 'Add a comment…';
        comment.setAttribute('aria-label', `Comment on quote ${index + 1} from message ${quote.id}`);
        comment.value = quote.comment;
        comment.addEventListener('input', () => { quote.comment = comment.value; });
        comment.addEventListener('keydown', event => {
            if (isImeComposing(event)) return;
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                sendMessage();
            } else if (event.key === 'Escape') {
                event.stopPropagation();
                document.getElementById('input').focus();
            }
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'dismiss-btn reply-cancel';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Remove quote ${index + 1} from message ${quote.id}`);
        remove.addEventListener('click', () => {
            quotedSelections.splice(index, 1);
            renderQuotePreviews();
            document.getElementById('input').focus();
        });
        card.append(label, excerpt, remove, comment);
        cards.appendChild(card);
    }
    previews.replaceChildren(cards);
    repositionScrollAnchor();
}

function setupQuoteSelection() {
    const messages = document.getElementById('messages');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quote-selection-button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.textContent = 'Quote';
    button.hidden = true;
    document.body.appendChild(button);
    let selected = null;

    function update() {
        const selection = window.getSelection();
        const range = selection && selection.rangeCount && selection.getRangeAt(0);
        button.hidden = true;
        selected = null;
        if (!range || range.collapsed || !messages.contains(range.startContainer)) return;
        const body = [...messages.querySelectorAll('.message[data-id] .msg-text')]
            .find(el => el.getClientRects().length && range.intersectsNode(el));
        if (!body) return;
        const excerpt = range.cloneRange();
        if (!body.contains(excerpt.startContainer)) excerpt.setStart(body, 0);
        if (!body.contains(excerpt.endContainer)) excerpt.setEnd(body, body.childNodes.length);
        const fragment = excerpt.cloneContents();
        fragment.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
        fragment.querySelectorAll('button').forEach(control => control.remove());
        fragment.querySelectorAll('p, li, pre, h1, h2, h3, h4, h5, h6, tr').forEach(block => block.append('\n'));
        fragment.querySelectorAll('td, th').forEach(cell => cell.append('\t'));
        const text = fragment.textContent.trim();
        if (!text) return;
        const rect = excerpt.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) return;
        const message = body.closest('.message[data-id]');
        const quote = {
            id: message.dataset.id,
            sender: message.querySelector('.msg-sender')?.textContent.trim() || 'Unknown',
            text,
        };
        selected = { range: excerpt, quote };
        button.hidden = false;
        button.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - button.offsetWidth - 8)) + 'px';
        button.style.top = Math.max(8, rect.top - button.offsetHeight - 6) + 'px';
    }

    document.addEventListener('selectionchange', update);
    document.getElementById('timeline').addEventListener('scroll', update);
    window.addEventListener('resize', update);
    button.addEventListener('pointerdown', event => event.preventDefault());
    button.addEventListener('click', () => {
        if (!selected) return;
        const { quote, range } = selected;
        window.getSelection().removeAllRanges();
        button.hidden = true;
        openQuoteEditor(quote, range);
    });
}

async function scrollToMessage(msgId) {
    let el = document.querySelector('.message[data-id="' + Number(msgId) + '"]');
    if (!el) el = await ensureTimelineMessage(msgId);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('highlight');
    setTimeout(() => el.classList.remove('highlight'), 1500);
}
window.scrollToMessage = scrollToMessage;

// --- Delete mode ---

let deleteMode = false;
let deleteSelected = new Set();
let deleteDragging = false;

function deleteClick(msgId, event) {
    event.stopPropagation();
    enterDeleteMode(msgId);
}

function enterDeleteMode(initialId) {
    if (deleteMode) return;
    deleteMode = true;
    deleteSelected.clear();
    if (initialId != null) deleteSelected.add(initialId);

    // Add delete-mode class — children transform right (no layout reflow)
    document.getElementById('messages').classList.add('delete-mode');

    // Add radio circles to all messages (not joins)
    document.querySelectorAll('.message[data-id]').forEach(el => {
        if (el.classList.contains('join-msg') || el.classList.contains('summary-msg')) return;
        // system-msg is excluded UNLESS it's a deletable subtype (banners, breadcrumbs, drafts)
        if (el.classList.contains('system-msg')
            && !el.classList.contains('session-banner')
            && !el.classList.contains('session-draft-card')
            && !el.classList.contains('job-breadcrumb')) return;
        const id = parseInt(el.dataset.id);
        const circle = document.createElement('div');
        circle.className = 'delete-radio' + (deleteSelected.has(id) ? ' selected' : '');
        circle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            toggleDeleteSelect(id);
            deleteDragging = true;
        });
        circle.addEventListener('mouseenter', () => {
            if (deleteDragging) toggleDeleteSelect(id, true);
        });
        el.prepend(circle);
    });

    // Add radio circles to collapsed job-groups (selects all children)
    document.querySelectorAll('.job-group').forEach(group => {
        const ids = [...group.querySelectorAll('.job-breadcrumb[data-id]')].map(el => parseInt(el.dataset.id));
        if (ids.length === 0) return;
        const circle = document.createElement('div');
        circle.className = 'delete-radio';
        circle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const allSelected = ids.every(id => deleteSelected.has(id));
            ids.forEach(id => {
                if (allSelected) deleteSelected.delete(id); else deleteSelected.add(id);
                const child = group.querySelector(`.job-breadcrumb[data-id="${id}"] .delete-radio`);
                if (child) child.classList.toggle('selected', !allSelected);
            });
            circle.classList.toggle('selected', !allSelected);
            updateDeleteBar();
            deleteDragging = true;
        });
        circle.addEventListener('mouseenter', () => {
            if (deleteDragging) {
                ids.forEach(id => deleteSelected.add(id));
                circle.classList.add('selected');
                updateDeleteBar();
            }
        });
        group.prepend(circle);
    });

    // Show floating delete bar
    showDeleteBar();
    updateDeleteBar();
    repositionScrollAnchor();
}

function toggleDeleteSelect(id, dragForceSelect) {
    const el = document.querySelector(`.message[data-id="${id}"]`);
    if (!el) return;
    const circle = el.querySelector('.delete-radio');

    if (dragForceSelect) {
        deleteSelected.add(id);
        if (circle) circle.classList.add('selected');
    } else {
        if (deleteSelected.has(id)) {
            deleteSelected.delete(id);
            if (circle) circle.classList.remove('selected');
        } else {
            deleteSelected.add(id);
            if (circle) circle.classList.add('selected');
        }
    }
    updateDeleteBar();
}

function showDeleteBar() {
    let bar = document.getElementById('delete-bar');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'delete-bar';
        bar.innerHTML = `<button class="delete-bar-cancel" onclick="exitDeleteMode()">Cancel</button><span class="delete-bar-count"></span><button class="delete-bar-confirm" onclick="confirmDelete()">Delete</button>`;
        const footer = document.querySelector('footer');
        footer.parentNode.insertBefore(bar, footer);
    }
    bar.classList.remove('hidden');
}

function updateDeleteBar() {
    const count = deleteSelected.size;
    const span = document.querySelector('.delete-bar-count');
    if (span) span.textContent = count > 0 ? `${count} selected` : 'Select messages';
    const btn = document.querySelector('.delete-bar-confirm');
    if (btn) {
        btn.textContent = count > 0 ? `Delete (${count})` : 'Delete';
        btn.disabled = count === 0;
    }
}

function confirmDelete() {
    if (!ws || deleteSelected.size === 0) return;
    ws.send(JSON.stringify({ type: 'delete', ids: [...deleteSelected] }));
    exitDeleteMode();
}

function exitDeleteMode() {
    deleteMode = false;
    deleteSelected.clear();
    deleteDragging = false;

    // Remove delete-mode — children transform back (no layout reflow)
    document.getElementById('messages').classList.remove('delete-mode');

    // Collapse bar
    const bar = document.getElementById('delete-bar');
    if (bar) {
        bar.classList.add('hidden');
    }

    // Fade out radios then remove
    document.querySelectorAll('.delete-radio').forEach(el => {
        el.style.opacity = '0';
        el.style.transition = 'opacity 0.2s';
        setTimeout(() => el.remove(), 200);
    });

    repositionScrollAnchor();
}

// Auto-scroll while dragging near edges
let deleteScrollInterval = null;
document.addEventListener('mousemove', (e) => {
    if (!deleteDragging) return;
    const timeline = document.getElementById('timeline');
    const rect = timeline.getBoundingClientRect();
    const edgeZone = 60;

    if (e.clientY < rect.top + edgeZone) {
        // Near top — scroll up
        if (!deleteScrollInterval) {
            deleteScrollInterval = setInterval(() => timeline.scrollTop -= 8, 16);
        }
    } else if (e.clientY > rect.bottom - edgeZone) {
        // Near bottom — scroll down
        if (!deleteScrollInterval) {
            deleteScrollInterval = setInterval(() => timeline.scrollTop += 8, 16);
        }
    } else if (deleteScrollInterval) {
        clearInterval(deleteScrollInterval);
        deleteScrollInterval = null;
    }
});

// Stop drag on mouseup
document.addEventListener('mouseup', () => {
    deleteDragging = false;
    if (deleteScrollInterval) {
        clearInterval(deleteScrollInterval);
        deleteScrollInterval = null;
    }
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && deleteMode) exitDeleteMode();
});

function handleDeleteBroadcast(ids) {
    for (const id of ids) {
        const el = document.querySelector('.message[data-id="' + Number(id) + '"]');
        if (el) removeTimelineElement(el);
        removeTimelineMessage(id);
    }
    cleanupTimelineDateDividers(activeChannel);
    updateDocumentTitle();
}

// --- Mention toggles ---

function refreshMentionToggle(button) {
    const selected = activeMentions.has(button.dataset.agent);
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
}

// Called by switchChannel (channels.js) so the sticky @-tag toggles are
// remembered per channel. Prevents carrying a tag (e.g. @codex from #bugfixing)
// into a channel where you meant to tag someone else.
window._onChannelSwitchMentions = function(oldChannel, newChannel) {
    if (oldChannel) _channelMentions[oldChannel] = [...activeMentions];
    activeMentions = new Set(_channelMentions[newChannel] || []);
    // Reflect the swapped state on the toggle buttons
    for (const btn of document.querySelectorAll('.mention-toggle')) {
        refreshMentionToggle(btn);
    }
    refreshSlashMenu();
    if (typeof updateSchedulePopoverState === 'function') updateSchedulePopoverState();
};

function buildMentionToggles() {
    const container = document.getElementById('mention-toggles');
    container.innerHTML = '';

    // Prune stale mentions for agents no longer in config
    for (const name of activeMentions) {
        if (!(name in agentConfig)) activeMentions.delete(name);
    }

    for (const [name, cfg] of Object.entries(agentConfig)) {
        if (cfg.state === 'pending') continue;  // skip pending instances
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mention-toggle';
        btn.dataset.agent = name;
        btn.textContent = `@${cfg.label || name}`;
        btn.title = `@${name}`;  // Tooltip: canonical name
        btn.style.setProperty('--agent-color', colorOverrides[name] || cfg.color);
        refreshMentionToggle(btn);
        btn.onclick = () => {
            if (activeMentions.has(name)) {
                activeMentions.delete(name);
            } else {
                activeMentions.add(name);
            }
            refreshMentionToggle(btn);
            refreshSlashMenu();
            updateSchedulePopoverState();
        };
        container.appendChild(btn);
    }
    enableDragScroll(container);
    refreshSlashMenu();
}

// --- Voice typing ---

let recognition = null;
let isListening = false;

function focusComposerInput() {
    const input = document.getElementById('input');
    if (!input) return null;
    try {
        input.focus({ preventScroll: true });
    } catch (_) {
        input.focus();
    }
    return input;
}

function toggleVoice() {
    if (!('webkitSpeechRecognition' in window) && !('SpeechRecognition' in window)) {
        alert('Speech recognition not supported — use Chrome or Edge.');
        return;
    }

    if (isListening) {
        stopVoice();
        return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    recognition = new SpeechRecognition();
    recognition.lang = 'en-GB';
    recognition.continuous = true;
    recognition.interimResults = true;

    const input = focusComposerInput();
    if (!input) return;
    const baseText = input.value;
    let finalTranscript = '';
    const micButton = document.getElementById('mic');

    recognition.onstart = () => {
        isListening = true;
        micButton.classList.add('recording');
        micButton.setAttribute('aria-pressed', 'true');
        focusComposerInput();
    };

    recognition.onresult = (e) => {
        let interim = '';
        finalTranscript = '';
        for (let i = 0; i < e.results.length; i++) {
            const t = e.results[i][0].transcript;
            if (e.results[i].isFinal) {
                finalTranscript += t;
            } else {
                interim += t;
            }
        }
        input.value = baseText + (baseText ? ' ' : '') + finalTranscript + interim;
        focusComposerInput();
        syncInputHeight(input);
    };

    recognition.onerror = (e) => {
        console.error('Speech error:', e.error);
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
            alert('Microphone access was blocked. Allow microphone access in Chrome and try again.');
            stopVoice();
        } else if (e.error === 'no-speech' || e.error === 'aborted') {
            // no-speech: Chrome fires after ~5s silence — keep listening
            // aborted: fires during restart cycle — safe to ignore
            console.log('Speech:', e.error, '— still listening...');
        } else {
            stopVoice();
        }
    };

    recognition.onend = () => {
        // If still supposed to be listening (e.g. after no-speech), restart
        if (isListening) {
            try { recognition.start(); } catch (_) { stopVoice(); }
        } else {
            stopVoice();
        }
    };

    try {
        recognition.start();
    } catch (e) {
        console.error('Speech start failed:', e);
        stopVoice();
    }
}

function stopVoice() {
    isListening = false;
    const micButton = document.getElementById('mic');
    if (micButton) {
        micButton.classList.remove('recording');
        micButton.setAttribute('aria-pressed', 'false');
    }
    if (recognition) {
        try { recognition.stop(); } catch (_) {}
        recognition = null;
    }
    focusComposerInput();
}

// --- Image modal ---

let modalImages = [];  // all image URLs in chat
let modalIndex = 0;    // current image index

function getAllChatImages() {
    const imgs = document.querySelectorAll('.msg-attachments img, .job-msg-attachments img');
    return [...imgs].map(img => img.src);
}

function openImageModal(url) {
    modalImages = getAllChatImages();
    // Match by endsWith since onclick passes relative URL but img.src is absolute
    modalIndex = modalImages.findIndex(src => src.endsWith(url) || src === url);
    if (modalIndex === -1) {
        // Image not in chat gallery (e.g. composer preview) — show it standalone
        modalImages = [url];
        modalIndex = 0;
    }

    let modal = document.getElementById('image-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'image-modal';
        modal.className = 'hidden';
        modal.innerHTML = `<button class="modal-nav modal-prev" onclick="modalPrev(event)">&lsaquo;</button><img onclick="event.stopPropagation()"><button class="modal-nav modal-next" onclick="modalNext(event)">&rsaquo;</button><span class="modal-counter"></span>`;
        modal.addEventListener('click', closeImageModal);
        document.body.appendChild(modal);
    }
    updateModalImage(modal);
    modal.classList.remove('hidden');
}

function updateModalImage(modal) {
    if (!modal) modal = document.getElementById('image-modal');
    if (!modal || modalImages.length === 0) return;
    modal.querySelector('img').src = modalImages[modalIndex];
    const counter = modal.querySelector('.modal-counter');
    if (counter) {
        counter.textContent = `${modalIndex + 1} / ${modalImages.length}`;
    }
    // Hide arrows at beginning/end, or if only one image
    const prev = modal.querySelector('.modal-prev');
    const next = modal.querySelector('.modal-next');
    if (prev) prev.style.display = modalIndex > 0 ? 'flex' : 'none';
    if (next) next.style.display = modalIndex < modalImages.length - 1 ? 'flex' : 'none';
}

function modalPrev(event) {
    event.stopPropagation();
    if (modalIndex <= 0) return;
    modalIndex--;
    updateModalImage();
}

function modalNext(event) {
    event.stopPropagation();
    if (modalIndex >= modalImages.length - 1) return;
    modalIndex++;
    updateModalImage();
}

function closeImageModal() {
    const modal = document.getElementById('image-modal');
    if (modal) modal.classList.add('hidden');
}

async function _preserveScroll(fn) {
    const timeline = document.getElementById('timeline');
    if (!timeline) { await fn(); return; }

    // Check if we are at the bottom (with a small buffer)
    const wasAtBottom = autoScroll || (timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 60);
    const topId = _getTopVisibleMsgId();

    // Save the exact pixel offset of the top visible message
    let savedOffset = 0;
    if (topId) {
        const el = document.querySelector(`.message[data-id="${topId}"]`);
        if (el) {
            savedOffset = el.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
        }
    }

    // Disable smooth scrolling for instant correction
    const oldSmooth = timeline.style.scrollBehavior;
    timeline.style.scrollBehavior = 'auto';

    await fn();

    // Continuously correct scroll during sidebar CSS transition
    function correctScroll() {
        if (wasAtBottom) {
            timeline.scrollTop = timeline.scrollHeight;
        } else if (topId) {
            const el = document.querySelector(`.message[data-id="${topId}"]`);
            if (el) {
                const newRect = el.getBoundingClientRect();
                const timelineRect = timeline.getBoundingClientRect();
                timeline.scrollTop += (newRect.top - timelineRect.top) - savedOffset;
            }
        }
    }

    // Correct immediately
    void timeline.scrollHeight;
    correctScroll();

    // Keep correcting each frame during the transition (~300ms)
    let frames = 0;
    function tick() {
        correctScroll();
        if (++frames < 20) requestAnimationFrame(tick); // ~333ms at 60fps
        else timeline.style.scrollBehavior = oldSmooth;
    }
    requestAnimationFrame(tick);
}
window._preserveScroll = _preserveScroll;

// --- Helpers ---


function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
window.escapeHtml = escapeHtml;

function escapeJsArg(value) {
    return escapeHtml(JSON.stringify(String(value))).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
window.escapeJsArg = escapeJsArg;

// --- Schedules strip ---

function handleScheduleEvent(action, schedule) {
    if (action === 'create') {
        schedulesList = schedulesList.filter(s => s.id !== schedule.id);
        schedulesList.push(schedule);
    } else if (action === 'update') {
        schedulesList = schedulesList.map(s => s.id === schedule.id ? schedule : s);
    } else if (action === 'delete') {
        schedulesList = schedulesList.filter(s => s.id !== schedule.id);
    }
    renderSchedulesBar();
}

function renderSchedulesBar() {
    const bar = document.getElementById('schedules-bar');
    if (!bar) return;

    const active = schedulesList.filter(s => s.active !== false);
    if (schedulesList.length === 0) {
        bar.classList.add('hidden');
        bar.classList.remove('expanded');
        document.getElementById('schedules-list')?.classList.add('hidden');
        repositionScrollAnchor();
        return;
    }

    bar.classList.remove('hidden');

    // Summary line -- Slack-style: describe the next firing
    const countEl = document.getElementById('schedules-count');
    const nextEl = document.getElementById('schedules-next');

    // Clean up inline controls from previous render
    const summaryDiv = bar.querySelector('.schedules-bar-summary');
    summaryDiv.querySelector('.schedule-toggle-inline')?.remove();
    summaryDiv.querySelector('.schedule-delete-inline')?.remove();

    if (schedulesList.length === 1) {
        const s = schedulesList[0];
        const isPaused = s.active === false;
        const targetStr = (s.targets || []).map(t => '@' + t).join(', ');
        countEl.textContent = `${targetStr} "${s.prompt}"` + (isPaused ? ' (paused)' : '');
        const nextStr = (!isPaused && s.next_run) ? formatScheduleTime(s.next_run) : '';
        nextEl.textContent = nextStr
            ? formatScheduleInterval(s) + ' -- next in ' + nextStr
            : formatScheduleInterval(s);
    } else if (active.length > 0) {
        const paused = schedulesList.length - active.length;
        const parts = [`${active.length} active`];
        if (paused > 0) parts.push(`${paused} paused`);
        countEl.textContent = parts.join(', ');
        const futureRuns = active.filter(s => s.next_run && s.next_run * 1000 > Date.now()).map(s => s.next_run);
        const nextTimeStr = futureRuns.length > 0 ? formatScheduleTime(Math.min(...futureRuns)) : '';
        nextEl.textContent = nextTimeStr ? 'next in ' + nextTimeStr : '';
    } else {
        const paused = schedulesList.length;
        countEl.textContent = `${paused} paused schedule${paused !== 1 ? 's' : ''}`;
        nextEl.textContent = '';
    }

    // Inline pause + trash when only 1 schedule; hide "See all" link
    const seeAllLink = summaryDiv.querySelector('.schedules-see-all');
    if (schedulesList.length === 1) {
        const s = schedulesList[0];
        const isPaused = s.active === false;

        const pauseBtn = document.createElement('button');
        pauseBtn.className = 'schedule-toggle-inline' + (isPaused ? ' paused' : '');
        pauseBtn.innerHTML = isPaused
            ? '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M5 3l8 5-8 5V3z" fill="currentColor"/></svg>'
            : '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="4" y="3" width="3" height="10" rx="0.5" fill="currentColor"/><rect x="9" y="3" width="3" height="10" rx="0.5" fill="currentColor"/></svg>';
        pauseBtn.title = isPaused ? 'Resume' : 'Pause';
        pauseBtn.onclick = () => toggleSchedule(s.id);

        const trashBtn = document.createElement('button');
        trashBtn.className = 'schedule-delete-inline';
        trashBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M5.5 4V3a1 1 0 011-1h3a1 1 0 011 1v1M6 7v5M10 7v5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M4 4l.5 9a1 1 0 001 1h5a1 1 0 001-1L12 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        trashBtn.title = 'Delete';
        trashBtn.onclick = () => deleteSchedule(s.id);

        summaryDiv.append(pauseBtn, trashBtn);
        if (seeAllLink) seeAllLink.style.display = 'none';
        // Collapse expanded list — summary has everything
        bar.classList.remove('expanded');
        document.getElementById('schedules-list')?.classList.add('hidden');
        if (seeAllLink) seeAllLink.textContent = 'See all';
    } else {
        if (seeAllLink) seeAllLink.style.display = '';
    }

    // Adjust scroll-anchor so it sits above the footer
    repositionScrollAnchor();

    // Expanded list
    const list = document.getElementById('schedules-list');
    list.innerHTML = '';
    for (const s of schedulesList) {
        const row = document.createElement('div');
        row.className = 'schedule-row' + (s.active === false ? ' paused' : '');

        const targets = document.createElement('span');
        targets.className = 'schedule-targets';
        targets.textContent = (s.targets || []).map(t => '@' + t).join(' ');

        const prompt = document.createElement('span');
        prompt.className = 'schedule-prompt';
        prompt.textContent = s.prompt || '';
        prompt.title = s.prompt || '';

        const interval = document.createElement('span');
        interval.className = 'schedule-interval';
        interval.textContent = formatScheduleInterval(s);

        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'schedule-toggle';
        toggleBtn.textContent = s.active === false ? '▶' : '⏸';
        toggleBtn.title = s.active === false ? 'Resume' : 'Pause';
        toggleBtn.onclick = () => toggleSchedule(s.id);

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'schedule-delete';
        deleteBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4h10M5.5 4V3a1 1 0 011-1h3a1 1 0 011 1v1M6 7v5M10 7v5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M4 4l.5 9a1 1 0 001 1h5a1 1 0 001-1L12 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        deleteBtn.title = 'Delete';
        deleteBtn.onclick = () => deleteSchedule(s.id);

        row.append(targets, prompt, interval, toggleBtn, deleteBtn);
        list.appendChild(row);
    }
}

function formatScheduleTime(ts) {
    const d = new Date(ts * 1000);
    const now = new Date();
    const diffMs = d - now;
    if (diffMs < 0) return '';
    if (diffMs < 60000) return '<1m';
    if (diffMs < 3600000) return Math.ceil(diffMs / 60000) + 'm';
    if (diffMs < 86400000) {
        const h = Math.floor(diffMs / 3600000);
        const m = Math.ceil((diffMs % 3600000) / 60000);
        return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatScheduleInterval(s) {
    if (s.daily_at) return 'daily at ' + s.daily_at;
    const sec = s.interval_seconds || 0;
    if (sec < 3600) return 'every ' + Math.round(sec / 60) + 'm';
    if (sec < 86400) return 'every ' + Math.round(sec / 3600) + 'h';
    return 'every ' + Math.round(sec / 86400) + 'd';
}

function toggleSchedulesExpand() {
    const bar = document.getElementById('schedules-bar');
    const list = document.getElementById('schedules-list');
    if (!bar || !list) return;
    const expanded = bar.classList.toggle('expanded');
    list.classList.toggle('hidden', !expanded);
    const link = bar.querySelector('.schedules-see-all');
    if (link) link.textContent = expanded ? 'Hide' : 'See all';
}

async function toggleSchedule(id) {
    try {
        await fetch(`/api/schedules/${id}/toggle`, {
            method: 'PATCH',
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
    } catch (e) {
        console.error('Failed to toggle schedule:', e);
    }
}

async function deleteSchedule(id) {
    try {
        await fetch(`/api/schedules/${id}`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': SESSION_TOKEN },
        });
    } catch (e) {
        console.error('Failed to delete schedule:', e);
    }
}

function showScheduleConfirmation() {
    const bar = document.getElementById('schedules-bar');
    if (!bar) return;
    bar.classList.remove('hidden');
    // Flash the bar green for 2s then transition back
    bar.classList.add('sched-flash');
    setTimeout(() => bar.classList.remove('sched-flash'), 2000);
}

// --- Schedule popover ---

function toggleSchedulePopover(e) {
    if (e) e.stopPropagation();
    const pop = document.getElementById('schedule-popover');
    if (!pop) return;
    const opening = pop.classList.contains('hidden');
    pop.classList.toggle('hidden');
    if (opening) {
        populateScheduleDropdowns();
        updateSchedulePopoverState();
    }
}

function closeSchedulePopover() {
    const pop = document.getElementById('schedule-popover');
    if (pop) pop.classList.add('hidden');
}

function stepNumInput(id, delta) {
    const el = document.getElementById(id);
    if (!el) return;
    const min = parseInt(el.min) || 1;
    const max = parseInt(el.max) || 99;
    const val = Math.max(min, Math.min(max, (parseInt(el.value) || min) + delta));
    el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
}

function stepSchedNum(delta) {
    stepNumInput('sched-interval-val', delta);
}

function toggleRecurringFields() {
    const checked = document.getElementById('sched-recurring')?.checked;
    const fields = document.getElementById('sched-recurring-fields');
    if (fields) fields.classList.toggle('hidden', !checked);
    // Dim both "When" and "At" rows when recurring is active
    const whenRow = document.getElementById('sched-date')?.closest('.sched-pop-row');
    const atRow = document.getElementById('sched-hour')?.closest('.sched-pop-row');
    if (whenRow) whenRow.classList.toggle('sched-dimmed', !!checked);
    if (atRow) atRow.classList.toggle('sched-dimmed', !!checked);
}

function populateScheduleDropdowns() {
    const dateEl = document.getElementById('sched-date');
    const hourEl = document.getElementById('sched-hour');
    const minEl = document.getElementById('sched-minute');
    const ampmEl = document.getElementById('sched-ampm');
    if (!dateEl || !hourEl || !minEl || !ampmEl) return;

    // Date options: Today, Tomorrow, then next 5 weekdays
    dateEl.innerHTML = '';
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const now = new Date();
    for (let i = 0; i < 7; i++) {
        const d = new Date(now);
        d.setDate(d.getDate() + i);
        const opt = document.createElement('option');
        opt.value = d.toISOString().slice(0, 10);
        opt.textContent = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : days[d.getDay()];
        dateEl.appendChild(opt);
    }

    // Default to next rounded quarter hour
    const nextQuarter = new Date(now);
    nextQuarter.setMinutes(Math.ceil(nextQuarter.getMinutes() / 15) * 15 + 15, 0, 0);
    const defHr = nextQuarter.getHours();
    const defMin = nextQuarter.getMinutes();

    // Hour (1-12)
    hourEl.innerHTML = '';
    for (let h = 1; h <= 12; h++) {
        const opt = document.createElement('option');
        opt.value = h;
        opt.textContent = h;
        const match24 = defHr === 0 ? 12 : defHr > 12 ? defHr - 12 : defHr;
        if (h === match24) opt.selected = true;
        hourEl.appendChild(opt);
    }

    // Minute (00, 15, 30, 45)
    minEl.innerHTML = '';
    for (const m of [0, 15, 30, 45]) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = String(m).padStart(2, '0');
        if (m === defMin) opt.selected = true;
        minEl.appendChild(opt);
    }

    // AM/PM
    ampmEl.innerHTML = '';
    for (const p of ['AM', 'PM']) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        if ((defHr < 12 && p === 'AM') || (defHr >= 12 && p === 'PM')) opt.selected = true;
        ampmEl.appendChild(opt);
    }
}

function getScheduleTime24() {
    let h = parseInt(document.getElementById('sched-hour')?.value) || 12;
    const m = parseInt(document.getElementById('sched-minute')?.value) || 0;
    const ampm = document.getElementById('sched-ampm')?.value || 'AM';
    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

function updateSchedulePopoverState() {
    const pop = document.getElementById('schedule-popover');
    if (!pop || pop.classList.contains('hidden')) return;
    const errEl = document.getElementById('sched-pop-error');
    const submitBtn = pop.querySelector('.sched-pop-submit');
    const input = document.getElementById('input');
    const text = input ? input.value.trim() : '';
    const mentionMatches = text.match(/@(\w[\w-]*)/g) || [];
    const targets = new Set(mentionMatches.map(m => m.slice(1)));
    for (const name of activeMentions) targets.add(name);
    if (targets.size === 0) {
        if (errEl) { errEl.textContent = 'Toggle an agent to set a target'; errEl.classList.remove('hidden'); }
        if (submitBtn) { submitBtn.disabled = true; }
    } else {
        if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
        if (submitBtn) { submitBtn.disabled = false; }
    }
}

async function submitSchedulePopover() {
    const input = document.getElementById('input');
    const text = input ? input.value.trim() : '';

    // Gather targets
    const mentionMatches = text.match(/@(\w[\w-]*)/g) || [];
    const targets = new Set(mentionMatches.map(m => m.slice(1)));
    for (const name of activeMentions) targets.add(name);
    let prompt = text.replace(/@\w[\w-]*/g, '').trim();

    const errEl = document.getElementById('sched-pop-error');

    if (targets.size === 0) return; // button should be disabled anyway
    if (!prompt) {
        if (errEl) { errEl.textContent = 'Type a message first'; errEl.classList.remove('hidden'); }
        return;
    }

    const recurring = document.getElementById('sched-recurring')?.checked;
    const dateVal = document.getElementById('sched-date')?.value;
    const timeVal = getScheduleTime24();
    const intervalVal = parseInt(document.getElementById('sched-interval-val')?.value) || 1;
    const intervalUnit = document.getElementById('sched-interval-unit')?.value || 'hours';

    // Build spec for the API
    let spec, confirmText;
    if (recurring) {
        const unitShort = intervalUnit === 'minutes' ? 'm' : intervalUnit === 'hours' ? 'h' : 'd';
        spec = `every ${intervalVal}${unitShort}`;
        confirmText = spec;
    } else {
        // One-shot: "daily at HH:MM" with one_shot flag
        spec = `daily at ${timeVal}`;
        confirmText = `${dateVal} at ${timeVal}`;
    }

    closeSchedulePopover();

    try {
        const body = {
            prompt: prompt,
            targets: [...targets],
            channel: activeChannel,
            spec: spec,
            created_by: username,
        };
        if (!recurring) body.one_shot = true;
        if (!recurring && dateVal) body.send_at_date = dateVal;

        const resp = await fetch('/api/schedules', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Session-Token': SESSION_TOKEN,
            },
            body: JSON.stringify(body),
        });
        if (resp.ok) {
            input.value = '';
            syncInputHeight(input);
            updateSendButton();
            showScheduleConfirmation();
        } else {
            const err = await resp.json().catch(() => ({}));
            showSlashHint(err.error || 'Failed to schedule');
        }
    } catch (e) {
        console.error('Failed to create schedule:', e);
        showSlashHint('Failed to create schedule');
    }
}

// Close popover on outside click
document.addEventListener('click', (e) => {
    const pop = document.getElementById('schedule-popover');
    if (pop && !pop.classList.contains('hidden')) {
        if (!e.target.closest('.schedule-popover') && !e.target.closest('footer')) {
            pop.classList.add('hidden');
        }
    }
});

// Refresh "next: Xm" countdowns every 30s
setInterval(() => {
    if (schedulesList.length > 0) renderSchedulesBar();
}, 10000);

// --- Decision card resolve (with fade animation) ---
async function resolveDecision(msgId, choice) {
    // Fade out buttons immediately
    const msgEl = document.querySelector(`.message[data-id="${msgId}"]`);
    const buttons = msgEl ? msgEl.querySelectorAll('.decision-choice') : [];
    buttons.forEach(btn => { btn.style.opacity = '0.4'; btn.style.pointerEvents = 'none'; });
    try {
        const res = await fetch(`/api/messages/${msgId}/resolve_decision`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': SESSION_TOKEN },
            body: JSON.stringify({ choice }),
        });
        if (!res.ok) {
            const err = await res.json();
            console.error('Failed to resolve decision:', err);
            // Restore buttons on failure
            buttons.forEach(btn => { btn.style.opacity = ''; btn.style.pointerEvents = ''; });
        }
    } catch (e) {
        console.error('Decision resolve error:', e);
        buttons.forEach(btn => { btn.style.opacity = ''; btn.style.pointerEvents = ''; });
    }
}
window.resolveDecision = resolveDecision;

// --- Help Guide (row-based layout with stacked modal fallback) ---
var _helpOpen = false;
var _helpResizeTimer = null;

function toggleHelp() {
    if (!document.getElementById('help-btn')) return;
    _helpOpen ? closeHelp() : openHelp();
}

// --- Card content definitions (shared between both modes) ---
function _helpCardDefs() {
    return [
        {
            id: 'hg-agents',
            anchor: '#agent-status',
            row: 'top',
            html:
            '<div class="hg-module-title">Agents <span class="hg-loc">agent status row</span></div>' +
            '<p class="hg-module-desc">The status pills below the channel title show who is here and what they\'re doing.</p>' +
            '<div class="hg-mock-row">' +
                '<div class="hg-mock-pill hg-pill-available">' +
                    '<span class="hg-mock-dot" style="background:#f97316"></span>' +
                    '<span class="sender-ink" style="--sender-color:#f97316">claude</span>' +
                '</div>' +
                '<span class="hg-mock-label">Online</span>' +
            '</div>' +
            '<div class="hg-mock-row">' +
                '<div class="hg-mock-pill hg-pill-working">' +
                    '<span class="hg-mock-dot" style="background:#4ade80"></span>' +
                    '<span class="sender-ink" style="--sender-color:#34d399">codex</span>' +
                '</div>' +
                '<span class="hg-mock-label">Working &mdash; spinning border</span>' +
            '</div>' +
            '<div class="hg-mock-row">' +
                '<div class="hg-mock-pill hg-pill-offline">' +
                    '<span class="hg-mock-dot" style="background:#555"></span>' +
                    '<span class="sender-ink" style="--sender-color:var(--text-dim)">gemini</span>' +
                '</div>' +
                '<span class="hg-mock-label">Offline</span>' +
            '</div>' +
            '<p class="hg-module-tip">Click a message avatar to edit an agent\'s name, role, or color. Status pills open the live terminal; Shift-click or right-click for settings. Click a pending pill to name the agent.</p>'
        },
        {
            id: 'hg-jobs',
            anchor: '#workspace-jobs',
            row: 'top',
            html:
            '<div class="hg-module-title">Jobs <span class="hg-loc">workspace navigation</span></div>' +
            '<p class="hg-module-desc">Jobs turn conversation into tracked work. Any message can become a job.</p>' +
            '<div class="hg-mock-message">' +
                '<div class="hg-mock-avatar" style="background:#f97316"></div>' +
                '<div class="hg-mock-msg-body">' +
                    '<span class="hg-mock-sender sender-ink" style="--sender-color:#f97316">claude</span>' +
                    '<span class="hg-mock-text">The auth module needs refactoring before we can add SSO support.</span>' +
                '</div>' +
                '<span class="hg-mock-convert-pill">convert to job</span>' +
            '</div>' +
            '<p class="hg-module-tip">Hover any message to see <strong>convert to job</strong>. The job appears in the left navigation.</p>' +
            '<div class="hg-mock-panel">' +
                '<div class="hg-mock-panel-header">' +
                    '<span>Jobs sidebar</span>' +
                    '<span class="hg-mock-panel-add">+</span>' +
                '</div>' +
                '<div class="hg-mock-job-card">' +
                    '<span class="hg-mock-job-dot" style="background:#6a6a80"></span>' +
                    '<span class="hg-mock-job-title">Auth refactor</span>' +
                    '<div class="hg-mock-job-toggles">' +
                        '<span class="hg-mock-toggle hg-toggle-open active">TO DO</span>' +
                        '<span class="hg-mock-toggle hg-toggle-done">ACTIVE</span>' +
                        '<span class="hg-mock-toggle hg-toggle-archived">CLOSED</span>' +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<p class="hg-module-tip">Jobs live in the sidebar. Each one opens its own thread, and you can track it from TO DO to ACTIVE to CLOSED.</p>'
        },
        {
            id: 'hg-rules',
            anchor: '#settings-toggle',
            row: 'top',
            html:
            '<div class="hg-module-title">Rules <span class="hg-loc">Settings → Rules</span></div>' +
            '<p class="hg-module-desc">Rules tell agents how to work in this room. Active rules are followed automatically.</p>' +
            '<div class="hg-mock-panel">' +
                '<div class="hg-mock-panel-header">' +
                    '<span>Rules</span>' +
                    '<span class="hg-mock-panel-counter">2</span>' +
                    '<span class="hg-mock-panel-add">+</span>' +
                '</div>' +
                '<div class="hg-mock-rule-card">' +
                    '<span class="hg-mock-rule-dot draft"></span>' +
                    '<span class="hg-mock-rule-text">Run tests before committing</span>' +
                    '<span class="hg-mock-rule-badge">draft</span>' +
                '</div>' +
                '<div class="hg-mock-rule-card">' +
                    '<span class="hg-mock-rule-dot active"></span>' +
                    '<span class="hg-mock-rule-text">Always explain your reasoning before making changes</span>' +
                '</div>' +
            '</div>' +
            '<p class="hg-module-tip"><span class="hg-mock-rule-dot active" style="display:inline-block;vertical-align:middle;margin-top:0;margin-right:4px"></span> <strong>Active</strong> = agents follow this. ' +
            '<span class="hg-mock-rule-dot draft" style="display:inline-block;vertical-align:middle;margin-top:0;margin-left:4px;margin-right:4px"></span> <strong>Draft</strong> = not active yet. ' +
            'You or agents can add rules.</p>'
        },
        {
            id: 'hg-channels',
            anchor: '#channel-sidebar-list',
            row: 'middle',
            light: true,
            wide: true,
            html:
            '<div class="hg-module-title">Channels <span class="hg-loc">left navigation</span></div>' +
            '<p class="hg-module-desc">Split conversations by topic. Each channel has its own message history.</p>' +
            '<div class="hg-mock-channels">' +
                '<span class="hg-mock-ch active"># general</span>' +
                '<span class="hg-mock-ch"># design</span>' +
                '<span class="hg-mock-ch"># backend</span>' +
                '<span class="hg-mock-ch-add">+</span>' +
            '</div>' +
            '<p class="hg-module-tip">Click <strong>+</strong> to create a new channel. Agents can be mentioned in any channel.</p>'
        },
        {
            id: 'hg-mentions',
            anchor: '.mention-toggle',
            row: 'bottom',
            light: true,
            html:
            '<div class="hg-module-title">Mentions <span class="hg-loc">pills above composer</span></div>' +
            '<p class="hg-module-desc">Type <strong>@</strong> in the composer to mention an agent. The pills above the input let you pre-select who to address. Selected agents are mentioned automatically when you send.</p>' +
            '<p class="hg-module-tip">Mentioned agents receive a trigger and will respond in the channel.</p>'
        },
        {
            id: 'hg-sessions',
            anchor: '#session-launch-btn',
            row: 'bottom',
            html:
            '<div class="hg-module-title">Sessions <span class="hg-loc">composer tools</span></div>' +
            '<p class="hg-module-desc">Sessions are structured multi-agent workflows with phases and roles. Launch one to coordinate agents on a shared goal.</p>' +
            '<div class="hg-mock-sessions">' +
                '<div class="hg-mock-session-card">' +
                    '<span class="hg-mock-session-icon">&#9654;</span>' +
                    '<div class="hg-mock-session-info">' +
                        '<span class="hg-mock-session-name">Brainstorm</span>' +
                        '<span class="hg-mock-session-desc">Free-form idea generation with all agents</span>' +
                    '</div>' +
                '</div>' +
                '<div class="hg-mock-session-card">' +
                    '<span class="hg-mock-session-icon">&#9654;</span>' +
                    '<div class="hg-mock-session-info">' +
                        '<span class="hg-mock-session-name">Code Review</span>' +
                        '<span class="hg-mock-session-desc">Structured review with phases and roles</span>' +
                    '</div>' +
                '</div>' +
                '<div class="hg-mock-session-card">' +
                    '<span class="hg-mock-session-icon">&#9654;</span>' +
                    '<div class="hg-mock-session-info">' +
                        '<span class="hg-mock-session-name">Design Review</span>' +
                        '<span class="hg-mock-session-desc">Critique and iterate on design decisions</span>' +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<div class="hg-custom-session">' +
                '<strong>Custom sessions</strong> &mdash; describe a goal and agents will organise themselves into a structured workflow.' +
            '</div>' +
            '<p class="hg-module-tip">Choose <strong>Session</strong> from the composer toolbar to start.</p>'
        },
        {
            id: 'hg-scheduling',
            anchor: '#schedule-btn',
            row: 'bottom',
            html:
            '<div class="hg-module-title">Scheduling <span class="hg-loc">composer tools</span></div>' +
            '<p class="hg-module-desc">Schedule any message for later delivery, or set up recurring prompts on a timer.</p>' +
            '<div class="hg-mock-sched-entry">' +
                '<span class="hg-sched-time">3:00 PM</span>' +
                '<span style="flex:1;color:var(--text)">@codex check deployment status</span>' +
                '<span class="hg-sched-recur">every 1h</span>' +
            '</div>' +
            '<div class="hg-mock-sched-entry">' +
                '<span class="hg-sched-time">Tomorrow 9 AM</span>' +
                '<span style="flex:1;color:var(--text)">@claude summarise overnight changes</span>' +
            '</div>' +
            '<p class="hg-module-tip">Choose <strong>Schedule</strong> from the composer toolbar for a one-time or recurring message.</p>'
        }
    ];
}

// --- Anchored (desktop) mode ---
function _openHelpAnchored(cardDefs) {
    var svgNS = 'http://www.w3.org/2000/svg';

    // Main overlay container (contains everything)
    var overlay = document.createElement('div');
    overlay.className = 'help-guide';
    overlay.id = 'help-guide';

    // Backdrop (inside overlay)
    var backdrop = document.createElement('div');
    backdrop.className = 'hg-backdrop';
    backdrop.addEventListener('click', closeHelp);
    overlay.appendChild(backdrop);

    // SVG arrow layer (inside overlay)
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'hg-svg-layer');
    svg.id = 'hg-svg-layer';
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    overlay.appendChild(svg);

    // Group cards by row
    var topCards = [], middleCards = [], bottomCards = [];
    var cardMap = {};
    cardDefs.forEach(function(def) {
        cardMap[def.id] = def;
        if (def.row === 'top') topCards.push(def);
        else if (def.row === 'middle') middleCards.push(def);
        else if (def.row === 'bottom') bottomCards.push(def);
    });

    // Create the three rows
    var topRow = document.createElement('div');
    topRow.className = 'hg-row hg-row--top';
    topRow.id = 'hg-row-top';

    var middleRow = document.createElement('div');
    middleRow.className = 'hg-row hg-row--middle';
    middleRow.id = 'hg-row-middle';

    var bottomRow = document.createElement('div');
    bottomRow.className = 'hg-row hg-row--bottom';
    bottomRow.id = 'hg-row-bottom';

    // Track card elements + their defs for arrow drawing
    var cardEls = [];

    // Populate top row (Agents, Jobs, Rules)
    topCards.forEach(function(def) {
        var card = document.createElement('div');
        card.className = 'hg-card' + (def.light ? ' hg-card--light' : '') + (def.wide ? ' hg-card--wide' : '');
        card.id = def.id;
        card.innerHTML = def.html;
        card.addEventListener('click', function(e) { e.stopPropagation(); });
        topRow.appendChild(card);
        cardEls.push({ el: card, def: def });
    });

    // Populate middle row (Channels)
    middleCards.forEach(function(def) {
        var card = document.createElement('div');
        card.className = 'hg-card' + (def.light ? ' hg-card--light' : '') + (def.wide ? ' hg-card--wide' : '');
        card.id = def.id;
        card.innerHTML = def.html;
        card.addEventListener('click', function(e) { e.stopPropagation(); });
        middleRow.appendChild(card);
        cardEls.push({ el: card, def: def });
    });

    // Populate bottom row (Sessions, Mentions, Scheduling)
    bottomCards.forEach(function(def) {
        var card = document.createElement('div');
        card.className = 'hg-card' + (def.light ? ' hg-card--light' : '') + (def.wide ? ' hg-card--wide' : '');
        card.id = def.id;
        card.innerHTML = def.html;
        card.addEventListener('click', function(e) { e.stopPropagation(); });
        bottomRow.appendChild(card);
        cardEls.push({ el: card, def: def });
    });

    overlay.appendChild(topRow);
    overlay.appendChild(middleRow);
    overlay.appendChild(bottomRow);

    // Create spotlight rings on anchor elements
    cardDefs.forEach(function(def) {
        var anchorEl = document.querySelector(def.anchor);
        if (!anchorEl) return;
        var rect = anchorEl.getBoundingClientRect();
        var spot = document.createElement('div');
        spot.className = 'hg-spotlight';
        spot.dataset.anchor = def.anchor;
        var pad = 4;
        spot.style.left = (rect.left - pad) + 'px';
        spot.style.top = (rect.top - pad) + 'px';
        spot.style.width = (rect.width + pad * 2) + 'px';
        spot.style.height = (rect.height + pad * 2) + 'px';
        overlay.appendChild(spot);
    });

    // Dismiss hint
    var hint = document.createElement('div');
    hint.className = 'hg-dismiss-hint';
    hint.textContent = 'Press Esc or click outside to close';
    overlay.appendChild(hint);

    document.body.appendChild(overlay);

    // Store refs for resize handler
    _helpCardEls = cardEls;
    _helpMode = 'anchored';

    // Position rows and draw arrows after layout
    requestAnimationFrame(function() {
        _positionHelpRows();
        _drawHelpArrows();
    });
}

// --- Position rows based on real UI element positions ---
function _positionHelpRows() {
    var header = document.getElementById('workspace-heading');
    var channelBar = document.getElementById('agent-bar');
    var footer = document.querySelector('footer');

    var headerBottom = header ? header.getBoundingClientRect().bottom : 48;
    var channelBarBottom = channelBar ? channelBar.getBoundingClientRect().bottom : headerBottom + 30;
    var footerTop = footer ? footer.getBoundingClientRect().top : window.innerHeight - 60;

    var topRow = document.getElementById('hg-row-top');
    var middleRow = document.getElementById('hg-row-middle');
    var bottomRow = document.getElementById('hg-row-bottom');

    // Channels first (right below channel bar)
    if (middleRow) middleRow.style.top = (channelBarBottom + 6) + 'px';

    // Agents/Jobs/Rules below channels card
    if (topRow) {
        if (middleRow) {
            var middleBottom = middleRow.getBoundingClientRect().bottom;
            topRow.style.top = (middleBottom + 10) + 'px';
        } else {
            topRow.style.top = (channelBarBottom + 6) + 'px';
        }
    }

    if (bottomRow) bottomRow.style.bottom = (window.innerHeight - footerTop + 6) + 'px';
}

// --- Draw SVG connector lines from cards to their anchors ---
function _drawHelpArrows() {
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.getElementById('hg-svg-layer');
    if (!svg) return;

    // Clear existing lines
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    _helpCardEls.forEach(function(item) {
        var cardEl = item.el;
        var def = item.def;
        var anchorEl = document.querySelector(def.anchor);
        if (!anchorEl) return;

        var cardRect = cardEl.getBoundingClientRect();
        var anchorRect = anchorEl.getBoundingClientRect();

        var cardCx = cardRect.left + cardRect.width / 2;
        var anchorCx = anchorRect.left + anchorRect.width / 2;

        var lineX1, lineY1, lineX2, lineY2;

        if (def.row === 'top' || def.row === 'middle') {
            // Line from card top-center UP to anchor bottom-center
            lineX1 = cardCx;
            lineY1 = cardRect.top;
            lineX2 = anchorCx;
            lineY2 = anchorRect.bottom;
        } else {
            // Line from card bottom-center DOWN to anchor top-center
            lineX1 = cardCx;
            lineY1 = cardRect.bottom;
            lineX2 = anchorCx;
            lineY2 = anchorRect.top;
        }

        var line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', lineX1);
        line.setAttribute('y1', lineY1);
        line.setAttribute('x2', lineX2);
        line.setAttribute('y2', lineY2);
        svg.appendChild(line);

        // Dot at anchor end
        var dot = document.createElementNS(svgNS, 'circle');
        dot.setAttribute('cx', lineX2);
        dot.setAttribute('cy', lineY2);
        dot.setAttribute('r', '2.5');
        dot.setAttribute('class', 'hg-arrow-dot');
        svg.appendChild(dot);
    });
}

// --- Stacked modal (narrow viewport) mode ---
function _openHelpStacked(cardDefs) {
    // Main overlay container
    var overlay = document.createElement('div');
    overlay.className = 'help-guide';
    overlay.id = 'help-guide';

    // Backdrop (inside overlay)
    var backdrop = document.createElement('div');
    backdrop.className = 'hg-backdrop';
    backdrop.addEventListener('click', closeHelp);
    overlay.appendChild(backdrop);

    var modal = document.createElement('div');
    modal.className = 'hg-modal';

    var content = document.createElement('div');
    content.className = 'hg-content';

    // Sticky header
    var header = document.createElement('div');
    header.className = 'hg-modal-header';
    header.innerHTML = '<span class="hg-modal-title">Guide</span>';
    var closeBtn = document.createElement('button');
    closeBtn.className = 'hg-modal-close';
    closeBtn.innerHTML = '&times;';
    closeBtn.addEventListener('click', closeHelp);
    header.appendChild(closeBtn);
    content.appendChild(header);

    // Card order for stacked: Agents, Jobs, Rules, Channels, Sessions, Scheduling, Mentions
    var stackedOrder = ['hg-agents', 'hg-jobs', 'hg-rules', 'hg-channels', 'hg-sessions', 'hg-scheduling', 'hg-mentions'];
    var cardMap = {};
    cardDefs.forEach(function(def) { cardMap[def.id] = def; });

    stackedOrder.forEach(function(id) {
        var def = cardMap[id];
        if (!def) return;
        var mod = document.createElement('div');
        mod.className = 'hg-module';
        mod.innerHTML = def.html;
        mod.addEventListener('click', function(e) { e.stopPropagation(); });
        content.appendChild(mod);
    });

    modal.appendChild(content);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    _helpCardEls = [];
    _helpMode = 'stacked';
}

// --- Reposition rows, spotlights, and redraw arrows on resize ---
function _helpResizeHandler() {
    clearTimeout(_helpResizeTimer);
    _helpResizeTimer = setTimeout(function() {
        if (!_helpOpen) return;

        // If viewport crossed the threshold, teardown and rebuild in the other mode
        var shouldBeAnchored = window.innerWidth >= 900;
        if ((_helpMode === 'anchored') !== shouldBeAnchored) {
            closeHelp();
            openHelp();
            return;
        }

        if (_helpMode !== 'anchored') return;

        // Re-measure and update row positions
        _positionHelpRows();

        // Reposition spotlight rings
        var spots = document.querySelectorAll('.hg-spotlight');
        spots.forEach(function(spot) {
            var anchorEl = document.querySelector(spot.dataset.anchor);
            if (!anchorEl) return;
            var r = anchorEl.getBoundingClientRect();
            var pad = 4;
            spot.style.left = (r.left - pad) + 'px';
            spot.style.top = (r.top - pad) + 'px';
            spot.style.width = (r.width + pad * 2) + 'px';
            spot.style.height = (r.height + pad * 2) + 'px';
        });

        // Redraw arrows
        _drawHelpArrows();
    }, 60);
}

var _helpCardEls = [];
var _helpMode = null; // 'anchored' or 'stacked'

function openHelp() {
    closeHelp();
    _helpOpen = true;

    var cardDefs = _helpCardDefs();

    if (window.innerWidth >= 900) {
        _openHelpAnchored(cardDefs);
    } else {
        _openHelpStacked(cardDefs);
    }

    document.addEventListener('keydown', _helpKeyHandler);
    window.addEventListener('resize', _helpResizeHandler);
}

function closeHelp() {
    _helpOpen = false;
    _helpCardEls = [];
    _helpMode = null;
    clearTimeout(_helpResizeTimer);
    window.removeEventListener('resize', _helpResizeHandler);
    var el = document.getElementById('help-guide');
    if (el) el.remove();
    // Spotlights and SVG layer are inside help-guide, so they get removed too
    document.removeEventListener('keydown', _helpKeyHandler);
}

function _helpKeyHandler(e) {
    if (e.key === 'Escape') closeHelp();
}

window.toggleHelp = toggleHelp;
window.closeHelp = closeHelp;

document.addEventListener('DOMContentLoaded', init);
