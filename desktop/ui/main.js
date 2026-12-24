'use strict';
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = id => document.getElementById(id);
const frames = new Map();
let unread = {};
const totalUnread = counts => Object.values(counts || {}).reduce((sum, count) => sum + count, 0);
const countLabel = count => count > 99 ? '99+' : String(count);

// Keep a manual mark on the visible channel through focus and incoming-message events.
let heldUnread = null;
function workspaceChannel(id) {
    return localStorage.getItem('workspace-channel:' + id) || 'general';
}

async function markChannel(id, channel, markUnread) {
    const visible = id === current && channel === workspaceChannel(id);
    if (visible) heldUnread = markUnread ? channel : null;
    try {
        await invoke('mark_channel', {id, channel, unread:markUnread});
    } catch {
        if (id === current && heldUnread === channel) heldUnread = null;
        toast('Couldn’t update #' + channel + '. Try again.', false, 'error');
    }
}

function sendQuotas(id) {
    const agents = room(id)?.agents || [];
    const quotas = Object.fromEntries(agents.filter(a => a.quota).map(a => [a.name, a.quota]));
    post(frames.get(id), {type:'quotas', quotas});
}

function sendUnread(id) {
    post(frames.get(id), {type:'unread', counts:unread[id] || {}});
}

function updateUnread(counts) {
    const previous = unread;
    unread = counts;
    for (const id of frames.keys()) {
        if (previous[id] || unread[id]) sendUnread(id);
    }
    render(snapshot);
}
const closedTabs = new Set(JSON.parse(localStorage.getItem('closed-workspace-tabs') || '[]'));
let tabOrder = JSON.parse(localStorage.getItem('workspace-tab-order') || '[]');
let tabDrag = null;
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let preference = localStorage.getItem('theme') || 'system';
let chatWidth = localStorage.getItem('chat-width') || '1440';
let current = '';
let snapshot = { projects: [], providers: [] };
let busy = false;
let restartingId = '';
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

function orderedProjects() {
    const rank = new Map(tabOrder.map((id, index) => [id, index]));
    const priority = p => rank.get(p.id) ?? rank.size;
    return [...snapshot.projects].sort((a, b) => priority(a) - priority(b));
}

function tabActivity(project) {
    if (!project.running) return '';
    if (project.agents.some(a => a.state === 'working')) return 'working';
    return project.agents.some(a => a.state === 'background') ? 'background' : '';
}

function visibleProjects() {
    return orderedProjects().filter(p => p.id === current ||
        ((p.running || p.id === restartingId) && !closedTabs.has(p.id)));
}

function moveTab(id, target) {
    const projects = visibleProjects();
    if (!projects[target] || !projects.some(p => p.id === id)) return;
    const order = orderedProjects().map(p => p.id);
    const dest = order.indexOf(projects[target].id);
    order.splice(order.indexOf(id), 1);
    order.splice(dest, 0, id);
    tabOrder = order;
    localStorage.setItem('workspace-tab-order', JSON.stringify(order));
    renderTabs();
}

function saveTabs() {
    localStorage.setItem('closed-workspace-tabs', JSON.stringify([...closedTabs]));
}

function closeTab(id) {
    const tabs = visibleProjects();
    const index = tabs.findIndex(p => p.id === id);
    if (index < 0) return;
    closedTabs.add(id);
    saveTabs();
    // Keep the in-memory draft and UI available from All workspaces.
    if (id !== current) return renderTabs();
    const next = tabs[index + 1] || tabs[index - 1];
    if (next) return activate(next);
    hideFrame(frames.get(id));
    current = '';
    localStorage.removeItem('lastProject');
    invoke('select_room', {id: ''});
    render(snapshot);
    $('workspace-toggle').focus();
}

function switchTab(index) {
    const project = visibleProjects()[index];
    if (!project || $('confirm-agent').open) return;
    activate(project);
    $('workspace-tabs').querySelector('[aria-selected="true"]')?.focus({preventScroll:true});
}

function buildTab(id) {
    const tab = make('div', 'workspace-tab');
    tab.dataset.project = id;
    tab.setAttribute('role', 'presentation');
    const button = make('button','tab-title');
    button.setAttribute('role','tab');
    button.append(make('span','dot'), make('span','tab-label'), make('span','tab-badge'));
    button.onclick = () => activate(room(id));
    button.onkeydown = event => {
        const count = visibleProjects().length;
        const index = [...tab.parentElement.children].indexOf(tab);
        const targets = { ArrowLeft:(index+count-1)%count, ArrowRight:(index+1)%count, Home:0, End:count-1 };
        if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            moveTab(id, index + (event.key === 'ArrowLeft' ? -1 : 1));
            button.focus({preventScroll:true});
            tab.scrollIntoView({block:'nearest',inline:'nearest'});
        } else if (event.key in targets) {
            event.preventDefault();
            switchTab(targets[event.key]);
        } else if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            closeTab(id);
            $('workspace-tabs').querySelector('[aria-selected="true"]')?.focus();
        }
    };
    const close = make('button','tab-close','×');
    close.tabIndex = -1;
    close.title = 'Close tab · Agents keep running';
    close.onclick = () => closeTab(id);
    tab.append(button,close);
    return tab;
}

function renderTabs() {
    if (tabDrag?.moving) return;
    const bar = $('workspace-tabs');
    const projects = visibleProjects();
    // Keep existing nodes during status updates so focus and hover survive polling.
    const existing = new Map([...bar.children].map(el => [el.dataset.project, el]));
    projects.forEach((project, index) => {
        const tab = existing.get(project.id) || buildTab(project.id);
        existing.delete(project.id);
        if (bar.children[index] !== tab) bar.insertBefore(tab, bar.children[index] || null);
        const active = project.id === current;
        const activity = tabActivity(project);
        const status = activity === 'working' ? 'Agent working' : activity === 'background' ? 'Agent active in background' : '';
        const button = tab.firstElementChild;
        const label = button.querySelector('.tab-label');
        if (label.textContent !== project.title) label.textContent = project.title;
        button.firstElementChild.dataset.state = activity;
        button.tabIndex = active || (!current && index === 0) ? 0 : -1;
        button.setAttribute('aria-selected', String(active));
        button.title = [project.path, status, index < 9 ? '⌘' + (index+1) : '', 'Drag to reorder'].filter(Boolean).join(' · ');
        const count = totalUnread(unread[project.id]);
        const badge = button.lastElementChild;
        badge.hidden = !count;
        badge.textContent = count ? countLabel(count) : '';
        button.setAttribute('aria-label', project.title + (status ? ' · ' + status : '') + (count ? ' · ' + count + ' unread' : ''));
        tab.classList.toggle('active', active);
        tab.classList.toggle('unread', count > 0);
        tab.lastElementChild.setAttribute('aria-label', 'Close ' + project.title + ' tab');
    });
    for (const stale of existing.values()) stale.remove();
}

// Only move the tab strip during a drag. Room iframes keep their focus, drafts and sockets.
function bindTabDrag(bar) {
    let suppressClick = false;
    bar.addEventListener('pointerdown', event => {
        suppressClick = false;
        const button = event.target.closest('.tab-title');
        if (!button || !event.isPrimary || event.button !== 0) return;
        const tab = button.parentElement;
        const tabs = [...bar.children];
        const index = tabs.indexOf(tab);
        tabDrag = { tab, tabs, index, target:index, pointer:event.pointerId, start:event.clientX,
            x:event.clientX, scroll:bar.scrollLeft, moving:false };
        button.setPointerCapture(event.pointerId);
    });

    function preview() {
        const drag = tabDrag;
        const bounds = bar.getBoundingClientRect();
        const edge = drag.x < bounds.left + 26 ? -1 : drag.x > bounds.right - 26 ? 1 : 0;
        const prior = bar.scrollLeft;
        if (edge) bar.scrollLeft += edge * 9;
        const first = drag.tabs[0], last = drag.tabs.at(-1);
        const travel = drag.x - drag.start + bar.scrollLeft - drag.scroll;
        const dx = Math.max(first.offsetLeft - drag.tab.offsetLeft,
            Math.min(travel,
                last.offsetLeft + last.offsetWidth - drag.tab.offsetLeft - drag.tab.offsetWidth));
        // Only clamp the visual offset. A wide tab must still cross a shorter end tab.
        const center = drag.tab.offsetLeft + drag.tab.offsetWidth / 2 + travel;
        const step = drag.tab.offsetWidth + parseFloat(getComputedStyle(bar).columnGap);
        drag.target = drag.tabs.filter(tab => tab !== drag.tab && center > tab.offsetLeft + tab.offsetWidth / 2).length;
        drag.tabs.forEach((tab, i) => {
            const shift = i === drag.index ? dx :
                i > drag.index && i <= drag.target ? -step :
                i < drag.index && i >= drag.target ? step : 0;
            tab.style.transform = 'translateX(' + shift + 'px)';
        });
        if (bar.scrollLeft !== prior) drag.frame = requestAnimationFrame(preview);
    }

    bar.addEventListener('pointermove', event => {
        if (event.pointerId !== tabDrag?.pointer) return;
        tabDrag.x = event.clientX;
        if (!tabDrag.moving) {
            if (Math.abs(tabDrag.x - tabDrag.start) < 5) return;
            tabDrag.moving = true;
            tabDrag.tab.classList.add('dragging');
            bar.classList.add('reordering');
        }
        cancelAnimationFrame(tabDrag.frame);
        preview();
    });

    function finish(commit) {
        const drag = tabDrag;
        tabDrag = null;
        if (!drag?.moving) return;
        suppressClick = true;
        cancelAnimationFrame(drag.frame);
        bar.classList.remove('reordering');
        drag.tab.classList.remove('dragging');
        for (const tab of drag.tabs) tab.style.transform = '';
        if (commit && drag.target !== drag.index) moveTab(drag.tab.dataset.project, drag.target);
        else renderTabs();
        drag.tab.scrollIntoView({block:'nearest',inline:'nearest'});
    }
    bar.addEventListener('pointerup', e => { if (e.pointerId === tabDrag?.pointer) finish(true); });
    for (const type of ['pointercancel','lostpointercapture']) {
        bar.addEventListener(type, e => { if (e.pointerId === tabDrag?.pointer) finish(false); });
    }
    window.addEventListener('blur', () => finish(false));
    document.addEventListener('keydown', e => { if (e.key === 'Escape') finish(false); });
    bar.addEventListener('click', e => {
        if (suppressClick && e.detail) {
            e.preventDefault();
            e.stopPropagation();
        }
        suppressClick = false;
    }, true);
}
bindTabDrag($('workspace-tabs'));

function revealTab() {
    $('workspace-tabs').querySelector('.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
}

function hideFrame(frame) {
    if (!frame || frame.hidden) return;
    post(frame, {type:'hidden'});
    frame.hidden = true;
}

window.addEventListener('resize', revealTab);
$('workspace-tabs').addEventListener('wheel', e => {
    const bar = e.currentTarget;
    if (bar.scrollWidth > bar.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        bar.scrollLeft += e.deltaY;
    }
}, {passive:false});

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
    for (const trigger of document.querySelectorAll('#toolbar > [aria-controls]')) trigger.setAttribute('aria-expanded', 'false');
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

window.bindDesktopMenu(event => {
    if ($('confirm-agent').open) return [{label:'Cancel', key:'Esc', run:()=>$('confirm-agent').close('cancel')}];
    const tab = event.target.closest('.workspace-tab');
    const workspace = tab || event.target.closest('#workspaces [data-project]');
    if (workspace) {
        const id = workspace.dataset.project;
        const channel = workspaceChannel(id);
        const markUnread = !(unread[id]?.[channel] > 0);
        const mark = {
            label: 'Mark #' + channel + (markUnread ? ' as unread' : ' as read'),
            run: () => markChannel(id, channel, markUnread),
        };
        if (!tab) return [mark];
        const tabs = visibleProjects();
        const index = tabs.findIndex(p => p.id === id);
        const move = step => {
            moveTab(id, index + step);
            tab.scrollIntoView({block:'nearest',inline:'nearest'});
        };
        return [
            mark, null,
            {label:'Restart workspace server…', disabled:busy || !room(id)?.running, run:()=>restartWorkspace(id)},
            null,
            {label:'Move tab left', key:'⌥←', disabled:index <= 0, run:()=>move(-1)},
            {label:'Move tab right', key:'⌥→', disabled:index === tabs.length-1, run:()=>move(1)},
            {label:'Copy workspace path', async run() {
                try { await navigator.clipboard.writeText(room(id).path); }
                catch { toast('Could not copy this workspace path.', false, 'error'); }
            }},
            null,
            {label:'Close tab', run:()=>closeTab(id)},
        ];
    }
    return [
        {label:'All workspaces', key:'⌘K', run:()=>toggle('workspaces')},
        {label:'Open folder…', key:'⌘O', disabled:busy, run:()=>openWorkspace(null)},
        {label:'New agent…', disabled:$('new-agent').disabled, run:()=>toggle('providers')},
        null,
        {label:'Switch to ' + (document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark') + ' mode',
            run:()=>$('theme-toggle').click()},
    ];
});

for (const button of document.querySelectorAll('[aria-controls]')) button.onclick = () => toggle(button.getAttribute('aria-controls'));
document.addEventListener('pointerdown', e => {
    post(frames.get(current), {type:'dismiss-menu'});
    if (!e.target.closest('.panel, [aria-controls]')) closePanels();
});
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
        if (!$('confirm-agent').open) closePanels();
        return;
    }
    if (document.querySelector('dialog[open]')) return;
    if (e.metaKey && /^[1-9]$/.test(e.key)) { e.preventDefault(); switchTab(Number(e.key)-1); }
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
    for (const p of orderedProjects()) {
        const count = totalUnread(unread[p.id]);
        const item = row(p.title + (count ? ' (' + countLabel(count) + ')' : ''), p.path, state(p),
            () => p.running ? activate(p) : openWorkspace(p.id));
        item.title = p.path;
        item.dataset.project = p.id;
        item.disabled = !p.running && busy;
        item.classList.toggle('active', p.id === current);
        item.setAttribute('aria-current', String(p.id === current));
        workspaces.append(item);
    }
    workspaces.append(row('Open folder…', '⌘O', 'offline', () => openWorkspace(null)));
    const selected = room();
    $('agents').querySelector('h2').textContent = selected ? `Agents in ${selected.title} workspace` : 'Agents';
    const agents = $('agents').querySelector('.list');
    agents.replaceChildren();
    for (const agent of selected?.agents || []) {
        const item = row(agent.label || agent.name, agent.name + ' · ' + agent.state, agent.state);
        const api = snapshot.providers.some(p => p.name === agent.base && p.type === 'api');
        for (const action of (api ? ['Restart', 'Stop'] : ['Terminal', 'Restart', 'Stop'])) {
            const button = make('button', 'action', action);
            button.disabled = action !== 'Terminal' && busy;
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
        const alreadyRunning = model.name === 'antigravity' && selected?.agents.some(a => a.base === model.name);
        item.disabled = busy || !model.available || alreadyRunning;
        if (alreadyRunning) item.querySelector('small').textContent = 'Already running';
        providers.append(item);
    }
}

function render(data) {
    snapshot = data;
    const selected = room();
    renderTabs();
    $('agents-toggle').textContent = 'Agents' + (selected?.agents.length ? ' · ' + selected.agents.length : '');
    $('add-project').disabled = busy;
    $('choose').disabled = busy;
    $('alerts').disabled = alertsBusy;
    $('agents-toggle').disabled = !selected?.running;
    $('new-agent').disabled = !selected?.running || busy;
    document.body.setAttribute('aria-busy', String(busy));
    $('muted').style.display = data.alerts ? 'none' : '';
    $('alerts').setAttribute('aria-pressed', String(!!data.alerts));
    $('alerts').title = data.alerts ? 'Mute desktop notifications' : 'Enable desktop notifications';
    const total = Object.values(unread).reduce((sum, counts) => sum + totalUnread(counts), 0);
    $('alerts-count').hidden = !total;
    $('alerts-count').textContent = total ? countLabel(total) : '';
    $('alerts').setAttribute('aria-label', $('alerts').title + (total ? ' · ' + total + ' unread' : ''));
    document.title = (total ? '(' + total + ') ' : '') + (selected ? selected.title + ' — ' : '') + 'CoAgentSpace';
    if (!selected) {
        hideFrame(frames.get(current));
        $('empty').hidden = false;
        $('empty').querySelector('p').textContent = data.projects.length ? 'Choose a workspace or open a folder.' : 'Open a project folder to start a workspace.';
        $('choose').textContent = data.projects.length ? 'Choose workspace…' : 'Open folder…';
    } else if (!selected.running && current !== restartingId) {
        $('empty').hidden = false;
        $('empty').querySelector('p').textContent = 'The workspace service has stopped.';
        $('choose').textContent = 'Reopen workspace';
        hideFrame(frames.get(current));
    } else if (selected && frames.has(current)) {
        $('empty').hidden = true;
        const frame = frames.get(current);
        sendQuotas(current);
        if (frame.hidden) {
            frame.hidden = false;
            post(frame,{type:'visible'});
        }
    }
    if (document.querySelector('.panel:not([hidden])')) drawLists();
}

function roomUrl(project) {
    return 'http://127.0.0.1:' + Number(project.port) + '/?desktop=1&appearance=' + preference +
        '&chatWidth=' + encodeURIComponent(chatWidth);
}

function activate(project) {
    closePanels();
    heldUnread = null;
    current = project.id;
    if (closedTabs.delete(current)) saveTabs();
    localStorage.setItem('lastProject', current);
    invoke('select_room', { id:current }).then(() => {
        if (current === project.id) {
            sendUnread(current);
            post(frames.get(current), {type:'visible'});
        }
    }).catch(() => toast('Couldn\'t select that workspace. Try opening it again.', false, 'error'));
    for (const [id, frame] of frames) {
        if (id !== current) hideFrame(frame);
    }
    let frame = frames.get(current);
    const url = roomUrl(project);
    if (!frame || new URL(frame.src).origin !== new URL(url).origin) {
        frame?.remove();
        frame = make('iframe','room');
        frame.title = project.title;
        frame.setAttribute('allow', 'clipboard-write; microphone');
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups');
        frame.src = url;
        frame.onload = () => post(frame,{type:'theme',value:preference});
        frames.set(current,frame);
        $('stage').append(frame);
    }
    $('empty').hidden = true;
    render(snapshot);
    revealTab();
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

function restartWorkspace(id) {
    const project = room(id);
    if (busy || !project?.running) return;
    const dialog = $('confirm-agent');
    dialog.querySelector('p').textContent = `Restart the workspace server for “${project.title}”?`;
    dialog.querySelector('button.primary').textContent = 'Restart';
    const note = $('restart-note');
    note.hidden = false;
    dialog.setAttribute('aria-describedby', note.id);
    dialog.returnValue = '';
    dialog.onclose = () => {
        note.hidden = true;
        dialog.removeAttribute('aria-describedby');
        if (dialog.returnValue !== 'confirm') return;
        return perform(`Restarting ${project.title}…`, async () => {
            restartingId = id;
            const frame = frames.get(id);
            if (frame) frame.inert = true;
            try {
                const updated = await invoke('workspace', {id, restart:true});
                Object.assign(room(id), updated);
                // A restart rotates the room token even if the port stays the same.
                const target = frames.get(id);
                if (target) target.src = roomUrl(updated);
            } finally {
                if (frame) frame.inert = false;
                restartingId = '';
            }
        }, `Couldn’t restart ${project.title}. Check the workspace server log and try again.`);
    };
    dialog.showModal();
}

function runAgent(action,agent) {
    const id = current;
    const progress = { start:'Starting', stop:'Stopping', restart:'Restarting' };
    return perform(progress[action] + ' ' + agent + '…', async () => {
        render(await invoke('agent_action',{id,agent,action}));
    }, operationError(action, agent), {label:'Review agents', run:()=>toggle('agents')});
}

$('add-project').onclick = () => openWorkspace(null);
$('choose').onclick = () => !room() && snapshot.projects.length ? toggle('workspaces') : openWorkspace(room()?.id || null);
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

// Only play a fresh sound for a loaded workspace. The room chooses the
// configured agent sound. Never replay a background queue when returning.
let lastChime = -Infinity;
function playRoomSound(frame, {sender, channel, time}) {
    const now = Date.now();
    if (!frame || !snapshot.alerts || !Number.isFinite(time) ||
        now - time > 3000 || now - lastChime < 10000) return;
    lastChime = now;
    post(frame, {type:'sound', sender, channel, time});
}

window.addEventListener('message',event => {
    const msg = event.data;
    let frame = frames.get(current);
    if (frame?.contentWindow !== event.source &&
        (msg?.type === 'job-sound' || msg?.type === 'active-channel' || msg?.type === 'ready' || msg?.type === 'scroll-frame')) {
        frame = [...frames.values()].find(item => item.contentWindow === event.source);
    }
    if (!frame || frame.contentWindow !== event.source || event.origin !== new URL(frame.src).origin) return;
    // WebKit throttles animation callbacks in a cross-origin room before the first click.
    if (msg?.type === 'scroll-frame' && Number.isSafeInteger(msg.id)) {
        requestAnimationFrame(time => post(frame, {type:'scroll-frame', id:msg.id, time}));
        return;
    }
    if (msg?.type === 'job-sound') return playRoomSound(frame, msg);
    if (msg?.type === 'dismiss') {
        closePanels();
        window.closeDesktopMenu();
    }
    if (msg?.type === 'workspaces') toggle('workspaces');
    if (msg?.type === 'workspace-tab' && Number.isInteger(msg.index)) switchTab(msg.index);
    if (msg?.type === 'active-channel' && typeof msg.channel === 'string' && /^[a-z0-9][a-z0-9-]{0,19}$/.test(msg.channel)) {
        const id = [...frames.keys()].find(id => frames.get(id) === frame);
        if (id === current && msg.channel !== heldUnread) heldUnread = null;
        localStorage.setItem('workspace-channel:' + id, msg.channel);
        return;
    }
    if (msg?.type === 'open-url' && !frame.hidden && typeof msg.url === 'string') {
        try {
            const parsed = new URL(msg.url);
            if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
                invoke('open_url', { url: parsed.href })
                    .catch(() => toast('Couldn’t open that link.', false, 'error'));
            }
        } catch {}
        return;
    }
    if (msg?.type === 'mark-channel' && !frame.hidden && typeof msg.channel === 'string' && typeof msg.unread === 'boolean') {
        return markChannel(current, msg.channel, msg.unread);
    }
    if (msg?.type === 'read-channel' && msg.channel === workspaceChannel(current) && msg.channel !== heldUnread &&
        Number.isSafeInteger(msg.through) && msg.through >= 0 && !frame.hidden) {
        invoke('read_channel', {id:current, channel:msg.channel, through:msg.through})
            .catch(() => toast('Couldn’t update unread messages. Reopen this workspace.', false, 'error'));
    }
    if (msg?.type === 'ready') {
        const id = [...frames.keys()].find(id => frames.get(id) === frame);
        sendUnread(id);
        sendQuotas(id);
        post(frame,{type:'scroll-clock'});
        post(frame,{type:'theme',value:preference});
        post(frame,{type:'chat-width',value:chatWidth});
    }
    if (msg?.type === 'chat-width' && (msg.value === 'full' || /^\d{3,4}$/.test(msg.value))) {
        chatWidth = msg.value;
        localStorage.setItem('chat-width', chatWidth);
    }
    if (msg?.type === 'appearance' && ['light','dark','system'].includes(msg.value)) theme(msg.value);
});

function resumeRoom() {
    post(frames.get(current),{type:'visible'});
}
window.addEventListener('focus', resumeRoom);

const updateInterval = 24 * 60 * 60 * 1000;
let checkingUpdate = false;
let updateTimer;

function scheduleUpdate(delay = updateInterval) {
    clearTimeout(updateTimer);
    updateTimer = setTimeout(() => checkUpdate(), delay);
}

async function checkUpdate(manual = false) {
    const dialog = $('update');
    if (checkingUpdate || dialog.open) return;
    checkingUpdate = true;
    scheduleUpdate();
    try {
        const release = await invoke('check_update');
        if (!release) {
            if (manual) toast('CoAgentSpace is up to date.');
            return;
        }
        const remaining = Number(localStorage.getItem('update-later-' + release.tag)) - Date.now();
        if (!manual && remaining > 0) {
            scheduleUpdate(Math.min(remaining, updateInterval));
            return;
        }
        if ($('confirm-agent').open) {
            $('confirm-agent').addEventListener('close', () => checkUpdate(manual), {once:true});
            return;
        }
        $('update-title').textContent = 'CoAgentSpace ' + release.version + ' is available';
        $('update-version').textContent = 'You’re running ' + release.current + '. Would you like to update?';
        $('update-notes').textContent = release.notes.trim().replace(/^#{1,6} +/gm, '').replace(/\*\*(.+?)\*\*/g, '$1')
            || 'No release notes were provided.';
        dialog.returnValue = '';
        dialog.onclose = async () => {
            if (dialog.returnValue === 'download') {
                try { await invoke('download_update', {tag:release.tag}); }
                catch { toast('Couldn’t open the download. Check for updates again from the menu bar.', false, 'error'); }
            } else {
                localStorage.setItem('update-later-' + release.tag, Date.now() + updateInterval);
                scheduleUpdate();
            }
        };
        dialog.showModal();
        $('update-notes').scrollTop = 0;
    } catch {
        if (manual) toast('Couldn’t check GitHub for updates. Try again later.', false, 'error');
    } finally {
        checkingUpdate = false;
    }
}

async function init() {
    await listen('check-update', () => checkUpdate(true));
    checkUpdate();
    await listen('inventory-changed',({payload})=>render(payload));
    await listen('room-focus', resumeRoom);
    await listen('room-unread',({payload})=>updateUnread(payload));
    await listen('room-sound',({payload})=>playRoomSound(frames.get(payload.project), payload));
    await listen('alerts-error',({payload})=>toast(payload, true, 'error', {label:'Dismiss',run(){}}));
    await listen('show-project',({payload})=>{if(room(payload)?.running)activate(room(payload))});
    await listen('open-folder',()=>openWorkspace(null));
    const initialData = await invoke('inventory');
    unread = initialData.unread || {};
    render(initialData);
    const last=room(localStorage.getItem('lastProject'));
    const initial=last?.running && !closedTabs.has(last.id) ? last : visibleProjects()[0];
    if (initial) activate(initial);
    else if (snapshot.projects.length) toggle('workspaces');
}
init().catch(() => toast('Couldn\'t load workspaces. Reopen the app and try again.', false, 'error'));
