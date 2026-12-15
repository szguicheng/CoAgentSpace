'use strict';
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const frames = new Map();
const unread = new Set();
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let preference = localStorage.getItem('theme') || 'system';
let current = '';
let snapshot = { projects: [], providers: [] };
let busy = false;
let toastTimer;

function toast(message, persistent = false) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    $('toast').hidden = !message;
    if (!persistent) toastTimer = setTimeout(() => $('toast').hidden = true, 4200);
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
    if (e.key === 'Escape') closePanels();
    if (e.metaKey && e.key === 'k') { e.preventDefault(); toggle('workspaces'); }
    if (e.metaKey && e.key === 'o') { e.preventDefault(); openWorkspace(null); }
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
    if (handler) el.onclick = handler;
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
            button.onclick = () => {
                closePanels();
                if (action === 'Terminal') {
                    post(frames.get(current), { type:'terminal', name:agent.name });
                } else {
                    const dialog = $('confirm-agent');
                    const id = current;
                    dialog.querySelector('p').textContent = action + ' ' + agent.name + ' in ' + room().title + '?';
                    dialog.querySelector('button.primary').textContent = action;
                    dialog.returnValue = '';
                    dialog.onclose = () => {
                        if (dialog.returnValue === 'confirm' && id === current) runAgent(action.toLowerCase(), agent.name);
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
        item.disabled = !model.available || (model.name === 'antigravity' && room()?.agents.some(a => a.base === model.name));
        if (model.available && item.disabled) item.querySelector('small').textContent = 'Already running';
        providers.append(item);
    }
}

function render(data) {
    snapshot = data;
    const selected = room();
    $('workspace-title').textContent = selected?.title || 'Workspaces';
    $('workspace-toggle').querySelector('.dot').dataset.state = state(selected);
    $('workspace-toggle').title = selected?.path || 'Switch workspace (⌘K)';
    $('agents-toggle').textContent = 'Agents' + (selected?.agents.length ? ' · ' + selected.agents.length : '');
    $('agents-toggle').disabled = $('new-agent').disabled = !selected?.running || busy;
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
    invoke('select_room', { id:current }).catch(e => toast(String(e)));
    for (const [id, frame] of frames) frame.hidden = id !== current;
    let frame = frames.get(current);
    const origin = 'http://127.0.0.1:' + Number(project.port);
    if (!frame || new URL(frame.src).origin !== origin) {
        frame?.remove();
        frame = make('iframe','room');
        frame.title = project.title;
        frame.setAttribute('allow', 'clipboard-write; microphone');
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups');
        frame.src = origin + '/?desktop=1&appearance=' + preference;
        frame.onload = () => post(frame,{type:'theme',value:preference});
        frames.set(current,frame);
        $('stage').append(frame);
    }
    $('empty').hidden = true;
    render(snapshot);
    post(frame,{type:'visible'});
}

async function perform(message, fn) {
    if (busy) return;
    busy = true;
    closePanels();
    render(snapshot);
    toast(message,true);
    try { await fn(); toast(''); }
    catch (e) { toast(String(e)); }
    finally { busy=false; render(snapshot); }
}

function openWorkspace(id) {
    return perform(id ? 'Opening workspace…' : 'Choose a folder…',async () => {
        const project = await invoke('workspace',{id});
        if (!project) return;
        if (frames.has(project.id)) {
            frames.get(project.id).remove();
            frames.delete(project.id);
        }
        snapshot = await invoke('inventory');
        activate(project);
    });
}

function runAgent(action,agent) {
    const id = current;
    const progress = { start:'Starting', stop:'Stopping', restart:'Restarting' };
    return perform(progress[action] + ' ' + agent + '…',async () => {
        render(await invoke('agent_action',{id,agent,action}));
    });
}

$('add-project').onclick = () => openWorkspace(null);
$('choose').onclick = () => openWorkspace(room()?.id || null);
$('alerts').onclick = async () => {
    const enabled = !snapshot.alerts;
    try {
        await invoke('set_alerts',{enabled});
        render({...snapshot,alerts:enabled});
        toast(enabled ? 'Desktop notifications on' : 'Desktop notifications off');
    } catch (e) { toast(String(e)); }
};

window.addEventListener('message',event => {
    const frame = frames.get(current);
    if (!frame || frame.contentWindow !== event.source || event.origin !== new URL(frame.src).origin) return;
    const msg = event.data;
    if (msg?.type === 'dismiss') closePanels();
    if (msg?.type === 'workspaces') toggle('workspaces');
    if (msg?.type === 'ready') post(frame,{type:'theme',value:preference});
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
init().catch(e=>toast(String(e),true));
