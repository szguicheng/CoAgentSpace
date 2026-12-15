'use strict';
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const frames = new Map();
const unread = new Set();
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let preference = localStorage.getItem('theme') || 'system';
let chatWidth = localStorage.getItem('chat-width') || '1440';
let current = '';
let snapshot = { projects: [], providers: [] };
let busy = false;
let alertsBusy = false;
let toastTimer;

function toast(message, persistent = false, kind = 'info', recovery = null) {
    clearTimeout(toastTimer);
    const status = $('toast');
    status.textContent = message;
    status.dataset.kind = kind;
    status.hidden = !message;
    if (recovery) {
        const action = make('button', 'recover', recovery.label);
        action.onclick = () => { toast(''); recovery.run(); };
        status.append(action);
    }
    if (message && !persistent) {
        const duration = kind === 'error' ? 9000 : 4200;
        toastTimer = setTimeout(() => status.hidden = true, duration);
    }
}

function operationError(action, name = '') {
    if (action === 'folder') return 'Couldn\'t open this workspace. Make sure the folder is still accessible.';
    if (action === 'workspace') return `Couldn\'t open ${name ? `“${name}”` : 'that workspace'}. Check that its folder is available, then try again.`;
    if (action === 'start') return `Couldn\'t start ${name}. Check the provider setup and any running instances.`;
    if (action === 'restart') return `Couldn\'t restart ${name}. Check that its CLI is available, then try again.`;
    if (action === 'stop') return `Couldn\'t stop ${name}. Check that the workspace is running, then try again.`;
    return 'That action didn\'t work. Try again.';
}

function room(id = current) {
    return snapshot.projects.find(p => p.id === id);
}

function state(project) {
    if (!project?.running) return 'offline';
    return ['error', 'waiting', 'working', 'background'].find(s => project.agents.some(a => a.state === s)) || 'ready';
}

function post(frame, data) {
    frame?.contentWindow?.postMessage(data, new URL(frame.src).origin);
}

function theme(value) {
    preference = value;
    localStorage.setItem('theme', preference);
    const effective = value === 'system' ? (systemTheme.matches ? 'dark' : 'light') : value;
    document.documentElement.dataset.theme = effective;
    $('theme-toggle').title = 'Appearance: ' + value + ' · switch to ' + (effective === 'dark' ? 'light' : 'dark');
    for (const frame of frames.values()) post(frame, { type: 'theme', value });
}

systemTheme.addEventListener('change', () => theme(preference));
$('theme-toggle').onclick = () => theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
theme(preference);

function closePanels() {
    for (const panel of document.querySelectorAll('.panel')) panel.hidden = true;
    for (const trigger of document.querySelectorAll('[aria-controls]')) trigger.setAttribute('aria-expanded', 'false');
}

function toggle(id) {
    if (busy) return;
    const panel = $(id);
    const show = panel.hidden;
    closePanels();
    if (show) {
        drawLists();
        panel.hidden = false;
        document.querySelector('[aria-controls="' + id + '"]').setAttribute('aria-expanded', 'true');
    }
}

for (const button of document.querySelectorAll('[aria-controls]')) button.onclick = () => toggle(button.getAttribute('aria-controls'));
document.addEventListener('pointerdown', e => { if (!e.target.closest('.panel, [aria-controls]')) closePanels(); });
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
        if (!$('confirm-agent').open) closePanels();
        return;
    }
    if ($('confirm-agent').open) return;
    if (e.metaKey && e.key === 'k') { e.preventDefault(); toggle('workspaces'); }
    if (e.metaKey && e.key === 'o') { e.preventDefault(); openWorkspace(null); }
    if (e.metaKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        post(frames.get(current), { type: 'search' });
    }
});

function make(tag, cls, text = '') {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    return el;
}

function row(title, subtitle, status, handler) {
    const el = make(handler ? 'button' : 'div', 'row');
    const dot = make('span', 'dot');
    dot.dataset.state = status;
    const details = make('span', 'details');
    details.append(make('strong', '', title), make('small', '', subtitle));
    el.append(dot, details);
    if (handler) {
        el.onclick = handler;
        el.disabled = busy;
    }
    return el;
}

function drawLists() {
    const workspaces = $('workspaces').querySelector('.list');
    workspaces.replaceChildren();
    for (const p of snapshot.projects) {
        const item = row((unread.has(p.id) ? '• ' : '') + p.title, p.path, state(p),
            () => p.running ? activate(p) : openWorkspace(p.id));
        item.title = p.path;
        item.classList.toggle('active', p.id === current);
        item.setAttribute('aria-current', String(p.id === current));
        workspaces.append(item);
    }
    workspaces.append(row('Open folder…', '⌘O', 'offline', () => openWorkspace(null)));
    const agents = $('agents').querySelector('.list');
    agents.replaceChildren();
    for (const agent of room()?.agents || []) {
        const item = row(agent.label || agent.name, agent.name + ' · ' + agent.state, agent.state);
        const api = snapshot.providers.some(p => p.name === agent.base && p.type === 'api');
        for (const action of (api ? ['Restart', 'Stop'] : ['Terminal', 'Restart', 'Stop'])) {
            const button = make('button', 'action', action);
            button.disabled = busy;
            button.onclick = () => {
                if (action === 'Terminal') {
                    closePanels();
                    post(frames.get(current), { type:'terminal', name:agent.name });
                } else {
                    const dialog = $('confirm-agent');
                    const id = current;
                    const trigger = button;
                    dialog.querySelector('p').textContent = action + ' ' + agent.name + ' in ' + room().title + '?';
                    dialog.querySelector('button.primary').textContent = action;
                    dialog.returnValue = '';
                    dialog.onclose = () => {
                        if (dialog.returnValue === 'confirm' && id === current) {
                            runAgent(action.toLowerCase(), agent.name);
                        } else if (trigger.isConnected && !trigger.disabled && !trigger.closest('[hidden]')) {
                            trigger.focus();
                        } else if (!$('agents-toggle').disabled) {
                            $('agents-toggle').focus();
                        } else {
                            $('workspace-toggle').focus();
                        }
                    };
                    dialog.showModal();
                }
            };
            item.append(button);
        }
        agents.append(item);
    }
    if (!agents.childElementCount) agents.append(row('Start an agent', 'Select a provider', 'ready', () => toggle('providers')));
    const providers = $('providers').querySelector('.list');
    providers.replaceChildren();
    for (const model of snapshot.providers) {
        const item = row(model.label || model.name, model.available ? model.name : 'Not configured or missing CLI', model.available ? 'ready' : 'offline', () => runAgent('start', model.name));
        const alreadyRunning = model.name === 'antigravity' && room()?.agents.some(a => a.base === model.name);
        item.disabled = busy || !model.available || alreadyRunning;
        if (alreadyRunning) item.querySelector('small').textContent = 'Already running';
        providers.append(item);
    }
}

function render(data) {
    snapshot = data;
    const selected = room();
    $('workspace-title').textContent = selected?.title || 'Workspaces';
    $('workspace-toggle').querySelector('.dot').dataset.state = state(selected);
    $('workspace-toggle').title = selected ? selected.path + ' · Switch workspace (⌘K)' : 'Switch workspace (⌘K)';
    $('agents-toggle').textContent = 'Agents' + (selected?.agents.length ? ' · ' + selected.agents.length : '');
    $('workspace-toggle').disabled = busy;
    $('add-project').disabled = busy;
    $('choose').disabled = busy;
    $('alerts').disabled = busy || alertsBusy;
    $('agents-toggle').disabled = $('new-agent').disabled = !selected?.running || busy;
    document.body.setAttribute('aria-busy', String(busy));
    $('stage').setAttribute('aria-busy', String(busy));
    $('muted').style.display = data.alerts ? 'none' : '';
    $('alerts').setAttribute('aria-pressed', String(!!data.alerts));
    $('alerts').title = data.alerts ? 'Mute desktop notifications' : 'Enable desktop notifications';
    document.title = (unread.size ? '(' + unread.size + ') ' : '') + (selected ? selected.title + ' — ' : '') + 'CoAgentSpace';
    if (selected && !selected.running) {
        $('empty').hidden = false;
        $('empty').querySelector('p').textContent = 'The workspace service has stopped.';
        $('choose').textContent = 'Reopen workspace';
        if (frames.has(current)) frames.get(current).hidden = true;
    } else if (selected && frames.has(current)) {
        $('empty').hidden = true;
        frames.get(current).hidden = false;
    }
    if (document.querySelector('.panel:not([hidden])')) drawLists();
}

function activate(project) {
    closePanels();
    current = project.id;
    unread.delete(current);
    localStorage.setItem('lastProject', current);
    invoke('select_room', { id:current }).catch(() => toast('Couldn\'t select that workspace. Try opening it again.', false, 'error'));
    for (const [id, frame] of frames) frame.hidden = id !== current;
    let frame = frames.get(current);
    const origin = 'http://127.0.0.1:' + Number(project.port);
    if (!frame || new URL(frame.src).origin !== origin) {
        frame?.remove();
        frame = make('iframe','room');
        frame.title = project.title;
        frame.setAttribute('allow', 'clipboard-write; microphone');
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups');
        frame.src = origin + '/?desktop=1&appearance=' + preference + '&chatWidth=' + encodeURIComponent(chatWidth);
        frame.onload = () => post(frame,{type:'theme',value:preference});
        frames.set(current,frame);
        $('stage').append(frame);
    }
    $('empty').hidden = true;
    render(snapshot);
    post(frame,{type:'visible'});
    post(frame,{type:'chat-width',value:chatWidth});
}

async function perform(message, fn, failure, recovery) {
    if (busy) return;
    busy = true;
    closePanels();
    render(snapshot);
    toast(message, true, 'progress');
    try { await fn(); toast(''); }
    catch { toast(failure || operationError(), false, 'error', recovery); }
    finally { busy=false; render(snapshot); }
}

function openWorkspace(id) {
    const title = id ? room(id)?.title : '';
    return perform(id ? `Opening ${title || 'workspace'}…` : 'Opening folder picker…', async () => {
        const project = await invoke('workspace',{id});
        if (!project) return;
        toast('Opening workspace…', true, 'progress');
        if (frames.has(project.id) && !room(project.id)?.running) {
            frames.get(project.id).remove();
            frames.delete(project.id);
        }
        snapshot = await invoke('inventory');
        activate(project);
    }, operationError(id ? 'workspace' : 'folder', title), {label:'Open folder…', run:()=>openWorkspace(null)});
}

function runAgent(action,agent) {
    const id = current;
    const progress = { start:'Starting', stop:'Stopping', restart:'Restarting' };
    return perform(progress[action] + ' ' + agent + '…', async () => {
        render(await invoke('agent_action',{id,agent,action}));
    }, operationError(action, agent), {label:'Review agents', run:()=>toggle('agents')});
}

$('add-project').onclick = () => openWorkspace(null);
$('choose').onclick = () => openWorkspace(room()?.id || null);
$('alerts').onclick = async () => {
    if (busy || alertsBusy) return;
    alertsBusy = true;
    const enabled = !snapshot.alerts;
    render(snapshot);
    try {
        await invoke('set_alerts',{enabled});
        render({...snapshot,alerts:enabled});
        toast(enabled ? 'Desktop notifications on' : 'Desktop notifications off');
    } catch { toast('Couldn\'t update desktop notifications. Try again.', false, 'error'); }
    finally { alertsBusy = false; render(snapshot); }
};

window.addEventListener('message',event => {
    const frame = frames.get(current);
    if (!frame || frame.contentWindow !== event.source || event.origin !== new URL(frame.src).origin) return;
    const msg = event.data;
    if (msg?.type === 'dismiss') closePanels();
    if (msg?.type === 'workspaces') toggle('workspaces');
    if (msg?.type === 'ready') {
        post(frame,{type:'theme',value:preference});
        post(frame,{type:'chat-width',value:chatWidth});
    }
    if (msg?.type === 'chat-width' && (msg.value === 'full' || /^\d{3,4}$/.test(msg.value))) {
        chatWidth = msg.value;
        localStorage.setItem('chat-width', chatWidth);
    }
    if (msg?.type === 'appearance' && ['light','dark','system'].includes(msg.value)) theme(msg.value);
});

window.addEventListener('focus',()=>{
    // A click from the room into the toolbar focuses the parent before mouseup.
    // Replacing the clicked label here would swallow that click in WebKit.
    if (unread.delete(current)) document.title = room()?.title + ' — CoAgentSpace';
    post(frames.get(current),{type:'visible'});
});

async function init() {
    await listen('inventory-changed',({payload})=>render(payload));
    await listen('room-activity',({payload})=>{unread.add(payload);render(snapshot)});
    await listen('show-project',({payload})=>{if(room(payload)?.running)activate(room(payload))});
    await listen('open-folder',()=>openWorkspace(null));
    render(await invoke('inventory'));
    const last=room(localStorage.getItem('lastProject'));
    const initial=last?.running ? last : snapshot.projects.find(p=>p.running);
    if (initial) activate(initial);
    else if (snapshot.projects.length) toggle('workspaces');
}
init().catch(() => toast('Couldn\'t load workspaces. Reopen the app and try again.', false, 'error'));
