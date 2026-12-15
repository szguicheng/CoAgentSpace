/**
 * jobs.js -- Jobs panel UI module
 *
 * Extracted from chat.js (PR 3 of monolith breakup).
 * Depends on core.js (Hub) and store.js (Store) loaded first.
 *
 * Owns all job state, rendering, and interaction logic.
 * Subscribes to Hub for WS events.
 *
 * Reads from window: activeChannel, username, SESSION_TOKEN, ws,
 *                    agentConfig, escapeHtml, getColor, renderMarkdown,
 *                    getMentionCandidates, openImageModal,
 *                    _lastMentionedAgent, _preserveScroll, startReply,
 *                    soundEnabled, playNotificationSound
 */

// ---------------------------------------------------------------------------
// Job state (moved from chat.js globals)
// ---------------------------------------------------------------------------

let jobsData = []; // all jobs from server
let activeJobId = null; // currently viewing job in conversation view
let jobConversationRequest = 0;
let jobUnread = {}; // { job_id: unread_message_count }
let jobReplyTargets = {}; // { job_id: default agent recipient }
let pendingDeleteJobId = null;
let jobPendingAttachments = [];
let jobMentionVisible = false;
let jobMentionIndex = 0;
let jobMentionStart = -1;
let closedJobsExpanded = false;

// ---------------------------------------------------------------------------
// Message Renderers
// ---------------------------------------------------------------------------
// Register job message renderers so appendMessage in chat.js can
// delegate to us via window._messageRenderers[msg.type](el, msg).

if (!window._messageRenderers) window._messageRenderers = {};

window._messageRenderers['job_created'] = function (el, msg) {
    el.classList.add('system-msg', 'job-breadcrumb');
    const actId = msg.metadata?.job_id;
    if (actId && !jobsData.some(a => a.id === actId)) {
        el.style.display = 'none';
        el.dataset.hiddenReason = 'no-job-data';
    }
    if (actId) {
        el.innerHTML = `<span class="job-breadcrumb-link" onclick="openJobFromBreadcrumb(${window.escapeJsArg(actId)})" title="Open job">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style="vertical-align:-2px;margin-right:4px;opacity:0.6"><rect x="2" y="1" width="5" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="9" y="8" width="5" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>
            New job: <em>${window.escapeHtml(msg.text.replace('Job created: ', ''))}</em></span>`;
    } else {
        el.innerHTML = `<span class="msg-text">${window.escapeHtml(msg.text)}</span>`;
    }
};

// ---------------------------------------------------------------------------
// Job breadcrumb helpers
// ---------------------------------------------------------------------------

function _unhideResolvedBreadcrumbs() {
    // After jobsData is populated (e.g. from WS 'jobs' event), unhide any
    // breadcrumbs that were hidden during history replay because jobsData
    // was still empty when the job_created message was rendered.
    // Only targets elements with data-hidden-reason="no-job-data" to avoid
    // unhiding off-channel breadcrumbs hidden by the channel filter.
    const validIds = new Set(jobsData.map(a => a.id));
    document.querySelectorAll('.job-breadcrumb[data-hidden-reason="no-job-data"]').forEach(el => {
        const link = el.querySelector('.job-breadcrumb-link');
        if (!link) return;
        const jobId = _getBreadcrumbJobId(link);
        if (jobId !== null && validIds.has(jobId)) {
            el.style.display = '';
            delete el.dataset.hiddenReason;
        }
    });
}

function _getBreadcrumbJobId(link) {
    const onclick = link.getAttribute('onclick') || '';
    const match = onclick.match(/openJobFromBreadcrumb\((?:"(\d+)"|(\d+))\)/);
    return match ? Number(match[1] || match[2]) : null;
}

function _collapseJobBreadcrumbs(container, newEl) {
    // Collect consecutive job-breadcrumb elements ending with newEl
    const crumbs = [newEl];
    let prev = newEl.previousElementSibling;
    let existingGroup = null;
    while (prev) {
        if (prev.classList.contains('job-breadcrumb')) {
            crumbs.unshift(prev);
            prev = prev.previousElementSibling;
        } else if (prev.classList.contains('job-group')) {
            // Already a collapsed group — absorb its children
            existingGroup = prev;
            const inner = [...prev.querySelectorAll('.job-breadcrumb')];
            inner.forEach(c => crumbs.unshift(c));
            prev = prev.previousElementSibling;
            existingGroup.remove();
            break;
        } else {
            break;
        }
    }

    if (crumbs.length < 2) return; // nothing to collapse

    // Remember insertion point (the element after the last crumb = newEl)
    const insertBefore = newEl.nextSibling;

    // Build the group wrapper
    const group = document.createElement('div');
    group.className = 'job-group';
    const summary = document.createElement('div');
    summary.className = 'job-group-summary';
    summary.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style="vertical-align:-2px;margin-right:4px;opacity:0.6"><rect x="2" y="1" width="5" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="9" y="8" width="5" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>${crumbs.length} jobs were started`;
    summary.onclick = () => {
        group.classList.toggle('expanded');
    };
    group.appendChild(summary);

    const list = document.createElement('div');
    list.className = 'job-group-list';
    for (const c of crumbs) {
        list.appendChild(c); // moves from container into list
    }
    group.appendChild(list);

    // Insert group at the position where the crumbs were
    container.insertBefore(group, insertBefore);
}

function _repairJobGroup(group) {
    if (!group || !group.classList.contains('job-group')) return;
    const listEl = group.querySelector('.job-group-list');
    const remaining = listEl ? listEl.querySelectorAll('.job-breadcrumb') : [];
    if (remaining.length === 0) {
        group.remove();
    } else if (remaining.length === 1) {
        // Unwrap single breadcrumb out of the group
        group.replaceWith(remaining[0]);
    } else {
        // Update the count text
        const summary = group.querySelector('.job-group-summary');
        if (summary) {
            summary.innerHTML = summary.innerHTML.replace(/\d+ jobs were started/, `${remaining.length} jobs were started`);
        }
    }
}

// ---------------------------------------------------------------------------
// Jobs input setup
// ---------------------------------------------------------------------------

function setupJobsInput() {
    const input = document.getElementById('jobs-conv-input-text');
    if (!input) return;
    input.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter' && !e.shiftKey && !jobMentionVisible) {
            e.preventDefault();
            sendJobMessage();
            return;
        }
        if (e.key === 'Tab' && !jobMentionVisible && activeJobId) {
            e.preventDefault();
            cycleJobReplyTarget(e.shiftKey ? -1 : 1);
        }
    });
    input.addEventListener('input', () => window.syncInputHeight(input));
    window.addEventListener('resize', () => {
        if (activeJobId) window.syncInputHeight(input);
    });
}

// ---------------------------------------------------------------------------
// Job reply target helpers
// ---------------------------------------------------------------------------

function getJobRecipientOptions() {
    const opts = [];
    for (const [name, cfg] of Object.entries(window.agentConfig)) {
        if (cfg.state === 'pending') continue;
        opts.push({
            name,
            label: cfg.label || name,
            color: cfg.color || 'var(--accent)',
        });
    }
    return opts;
}

function _normalizeJobRecipient(name, options = null) {
    if (!name) return '';
    const opts = options || getJobRecipientOptions();
    const wanted = String(name).toLowerCase();
    const hit = opts.find(o => o.name.toLowerCase() === wanted);
    return hit ? hit.name : '';
}

function _extractJobMentionTargets(text) {
    if (!text) return [];
    const opts = getJobRecipientOptions();
    if (opts.length === 0) return [];
    const byLower = {};
    for (const o of opts) byLower[o.name.toLowerCase()] = o.name;
    const hits = [];
    const re = /@([a-zA-Z][\w-]*)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const key = m[1].toLowerCase();
        const canonical = byLower[key];
        if (canonical && !hits.includes(canonical)) hits.push(canonical);
    }
    return hits;
}

function resolveJobDefaultRecipient(job, messages = []) {
    const opts = getJobRecipientOptions();
    if (opts.length === 0) return '';
    const hasStored = job && Object.prototype.hasOwnProperty.call(jobReplyTargets, job.id);
    if (hasStored) {
        const stored = jobReplyTargets[job.id];
        if (stored === null) return '';
        const normalized = _normalizeJobRecipient(stored, opts);
        if (normalized) return normalized;
    }

    // New/empty jobs should start un-targeted.
    if (!messages || messages.length === 0) return '';

    // For active threads with history, infer from last non-self agent sender.
    for (let i = messages.length - 1; i >= 0; i--) {
        const sender = String(messages[i]?.sender || '');
        if (!sender || sender.toLowerCase() === window.username.toLowerCase()) continue;
        const normalized = _normalizeJobRecipient(sender, opts);
        if (normalized) return normalized;
    }

    // Fallback to assignee if present and valid.
    const assignee = _normalizeJobRecipient(job?.assignee || '', opts);
    if (assignee) return assignee;
    return '';
}

function updateJobReplyTargetUI() {
    const row = document.getElementById('job-reply-target-row');
    const btn = document.getElementById('job-reply-target-btn');
    const dot = document.getElementById('job-reply-target-dot');
    const nameEl = document.getElementById('job-reply-target-name');
    const clearBtn = document.getElementById('job-reply-target-clear');
    if (!row || !btn || !dot || !nameEl || !clearBtn) return;
    if (!activeJobId) {
        row.classList.add('hidden');
        return;
    }
    const opts = getJobRecipientOptions();
    if (opts.length === 0) {
        row.classList.add('hidden');
        return;
    }
    const hasStored = Object.prototype.hasOwnProperty.call(jobReplyTargets, activeJobId);
    let selected = null;
    if (hasStored) {
        const stored = jobReplyTargets[activeJobId];
        if (stored !== null) {
            const normalized = _normalizeJobRecipient(stored, opts);
            selected = opts.find(o => o.name === normalized) || null;
        }
    }
    if (!selected && hasStored && jobReplyTargets[activeJobId] !== null) {
        jobReplyTargets[activeJobId] = null;
    }
    if (selected) {
        dot.style.background = selected.color || 'var(--accent)';
        nameEl.textContent = selected.label || selected.name;
        btn.title = `Reply target: ${selected.label || selected.name} (Tab to cycle)`;
    } else {
        nameEl.textContent = 'none';
        btn.title = 'Reply target: none (Tab to choose)';
    }
    btn.classList.toggle('no-target', !selected);
    clearBtn.classList.toggle('hidden', !selected);
    row.classList.remove('hidden');
}

function cycleJobReplyTarget(step = 1) {
    if (!activeJobId) return;
    const opts = getJobRecipientOptions();
    if (opts.length === 0) return;
    const current = _normalizeJobRecipient(jobReplyTargets[activeJobId], opts);
    let idx = opts.findIndex(o => o.name === current);
    if (idx < 0) {
        idx = step < 0 ? opts.length - 1 : 0;
    } else {
        idx = (idx + step + opts.length) % opts.length;
    }
    jobReplyTargets[activeJobId] = opts[idx].name;
    updateJobReplyTargetUI();
    document.getElementById('jobs-conv-input-text')?.focus();
}

function clearJobReplyTarget(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    if (!activeJobId) return;
    jobReplyTargets[activeJobId] = null;
    updateJobReplyTargetUI();
    document.getElementById('jobs-conv-input-text')?.focus();
}

// ---------------------------------------------------------------------------
// Job conversation navigation
// ---------------------------------------------------------------------------

function leaveJobConversation(restoreChannelScroll = true) {
    if (!activeJobId) return false;
    activeJobId = null;
    jobConversationRequest++;
    updateJobReplyTargetUI();
    renderJobsList();
    document.getElementById('jobs-conversation-view')?.classList.add('hidden');
    window.showWorkspaceView?.('channel', restoreChannelScroll);
    return true;
}

// ---------------------------------------------------------------------------
function _compareJobsForList(a, b) {
    const byOrder = (Number(b.sort_order) || 0) - (Number(a.sort_order) || 0);
    return byOrder || (b.updated_at || 0) - (a.updated_at || 0);
}

function _jobCardMarkup(job, closed = false) {
    const id = Number(job.id);
    const status = job.status;
    const statusLabel = { open: 'To Do', done: 'Active', archived: 'Closed' }[status];
    const messageCount = (job.messages || []).filter(message => !message?.deleted).length;
    const unread = jobUnread[id] || 0;
    const selected = Number(activeJobId) === id ? ' active' : '';
    const unreadBadge = unread
        ? '<span class="job-unread-dot" title="Unread messages">' + (unread > 99 ? '99+' : unread) + '</span>'
        : '';
    const deleteAction = closed
        ? '<button class="job-delete-action" type="button" onclick="event.stopPropagation(); deleteJobPermanent(' + id + ')">Delete</button>'
        : '';
    return '<div class="jobs-list-row">' +
        '<button class="job-card' + selected + '" type="button" data-id="' + id + '" onclick="openJobConversation(' + id + ')">' +
            '<span class="job-status-dot ' + window.escapeHtml(status) + '"></span>' +
            '<span class="job-title">' + window.escapeHtml(job.title) + '</span>' +
            '<span class="job-status-label ' + window.escapeHtml(status) + '">' + statusLabel + '</span>' +
            (messageCount ? '<span class="job-msg-count">' + messageCount + '</span>' : '') +
            unreadBadge +
        '</button>' +
        deleteAction +
    '</div>';
}

function renderJobsList() {
    const list = document.getElementById('jobs-list');
    if (!list) return;
    const form = list.querySelector('.job-create-form');
    const focused = form && form.contains(document.activeElement) ? document.activeElement : null;
    const selector = focused
        ? focused.tagName.toLowerCase() + (focused.className ? '.' + focused.className.split(' ')[0] : '')
        : '';
    const selection = focused ? [focused.selectionStart || 0, focused.selectionEnd || 0] : [0, 0];
    const jobs = jobsData.slice().sort(_compareJobsForList);
    const open = jobs.filter(job => job.status === 'open');
    const active = jobs.filter(job => job.status === 'done');
    const closed = jobs.filter(job => job.status === 'archived');

    if (jobs.length === 0) {
        list.innerHTML = form ? '' :
            '<button class="sb-ghost-card" type="button" onclick="showCreateJob()"><span class="sb-ghost-title">New job</span></button>';
    } else {
        list.innerHTML = (open.length
            ? '<section class="jobs-section"><h3 class="jobs-section-label">To Do <span>' + open.length + '</span></h3>' +
                open.map(job => _jobCardMarkup(job)).join('') + '</section>'
            : '') +
            (active.length
                ? '<section class="jobs-section"><h3 class="jobs-section-label">Active <span>' + active.length + '</span></h3>' +
                    active.map(job => _jobCardMarkup(job)).join('') + '</section>'
                : '') +
            (closed.length
                ? '<button class="jobs-closed-toggle" type="button" aria-expanded="' + closedJobsExpanded + '" onclick="toggleClosedJobs()">View ' +
                    closed.length + ' closed ' + (closed.length === 1 ? 'task' : 'tasks') + '</button>' +
                    (closedJobsExpanded
                        ? '<section class="jobs-section jobs-closed-list">' + closed.map(job => _jobCardMarkup(job, true)).join('') + '</section>'
                        : '')
                : '');
    }

    if (form) {
        list.prepend(form);
        if (selector) {
            const restored = form.querySelector(selector);
            if (restored) {
                restored.focus();
                try { restored.setSelectionRange(selection[0], selection[1]); } catch {}
            }
        }
    }
}

function toggleClosedJobs() {
    closedJobsExpanded = !closedJobsExpanded;
    renderJobsList();
}

// ---------------------------------------------------------------------------
// Job conversation view
// ---------------------------------------------------------------------------

async function openJobConversation(jobId) {
    const job = jobsData.find(a => a.id === jobId);
    if (!job) return;
    const requestId = ++jobConversationRequest;
    const jobInput = document.getElementById('jobs-conv-input-text');
    if (activeJobId !== jobId) {
        jobInput.value = '';
        clearJobAttachments();
    }
    activeJobId = jobId;
    markJobRead(jobId);
    renderJobsList();

    const convView = document.getElementById('jobs-conversation-view');

    // Prepare content while conv view is still hidden
    // Set header — click to edit title inline
    const titleEl = document.getElementById('jobs-conv-title');
    titleEl.textContent = job.title;
    titleEl.onclick = () => startEditJobTitle(job, titleEl);
    updateJobToggles(job.status);

    // Render unified brief card header
    let briefEl = convView.querySelector('.job-brief-card');
    if (briefEl) briefEl.remove();
    let legacyBody = convView.querySelector('.job-body-brief');
    if (legacyBody) legacyBody.remove();
    let legacyPinned = convView.querySelector('.job-pinned-msg');
    if (legacyPinned) legacyPinned.remove();

    if (job.body) {
        briefEl = document.createElement('div');
        briefEl.className = 'job-brief-card';
        briefEl.innerHTML = `<div class="job-brief-text">${window.renderMarkdown(job.body)}</div>`;
        const messagesContainer = document.getElementById('jobs-conv-messages');
        messagesContainer.parentNode.insertBefore(briefEl, messagesContainer);
    }

    // Load messages before showing the view
    const messages = await loadJobMessages(jobId, requestId);
    if (requestId !== jobConversationRequest || activeJobId !== jobId) return;
    const target = resolveJobDefaultRecipient(job, messages);
    if (target) jobReplyTargets[jobId] = target;
    updateJobReplyTargetUI();

    // Switch views — instant swap (animation deferred to future Motion Guard impl)
    window.showWorkspaceView?.('job');

    // Pre-fill starter text for empty jobs
    const placeholder = 'Reply to task: ' + job.title;
    const msgCount = (job.messages || []).filter(m => !m?.deleted).length;
    if (msgCount === 0 && target) {
        const starterText = `@${target} start this job`;
        jobInput.value = starterText;
        jobInput.placeholder = 'Send to assign · click to edit';
        jobInput.classList.add('job-starter-prefill');
        const clearStarter = () => {
            if (jobInput.classList.contains('job-starter-prefill')) {
                jobInput.value = '';
                jobInput.placeholder = placeholder;
                jobInput.classList.remove('job-starter-prefill');
                window.syncInputHeight?.(jobInput);
            }
            jobInput.removeEventListener('focus', clearStarter);
            jobInput.removeEventListener('click', clearStarter);
        };
        jobInput.addEventListener('focus', clearStarter);
        jobInput.addEventListener('click', clearStarter);
    } else {
        jobInput.placeholder = placeholder;
        jobInput.classList.remove('job-starter-prefill');
        jobInput.focus();
    }
    window.syncInputHeight?.(jobInput);
}

async function loadJobMessages(jobId, requestId = jobConversationRequest) {
    try {
        const resp = await fetch(`/api/jobs/${jobId}/messages`, {
            headers: { 'X-Session-Token': window.SESSION_TOKEN }
        });
        if (!resp.ok) return [];
        const msgs = await resp.json();
        if (requestId !== jobConversationRequest || activeJobId !== jobId) return msgs;
        const container = document.getElementById('jobs-conv-messages');
        container.innerHTML = '';
        const visibleMsgs = msgs.filter(msg => !msg?.deleted);

        if (visibleMsgs.length === 0) {
            // Only show empty state if there's no brief card either
            const convView = document.getElementById('jobs-conversation-view');
            const hasBrief = !!convView.querySelector('.job-brief-card');
            if (!hasBrief) {
                container.innerHTML = '<div class="jobs-empty" style="font-size:12px; padding:16px">No messages yet. Start the conversation!</div>';
            }
            return msgs;
        }

        // Render all messages in the scrollable area
        for (const msg of visibleMsgs) {
            appendJobMessage(msg);
        }

        container.scrollTop = container.scrollHeight;
        return msgs;
    } catch (e) {
        container.innerHTML = '<div class="jobs-empty">Failed to load messages.</div>';
        return [];
    }
}

// ---------------------------------------------------------------------------
// Job message delete
// ---------------------------------------------------------------------------

const _jobMsgDeleteTimers = new Map();
function _clearJobMsgDeleteTimer(jobId, msgId) {
    const key = `${jobId}:${msgId}`;
    const timer = _jobMsgDeleteTimers.get(key);
    if (timer) clearTimeout(timer);
    _jobMsgDeleteTimers.delete(key);
}

function _animateRemoveJobMessage(msgEl) {
    if (!msgEl || msgEl.dataset.removing === '1') {
        if (msgEl) msgEl?.remove?.();
        return;
    }
    msgEl.dataset.removing = '1';
    const h = msgEl.offsetHeight || 0;
    msgEl.style.maxHeight = `${h}px`;
    msgEl.style.overflow = 'hidden';
    msgEl.style.willChange = 'max-height, opacity, transform, margin, padding';
    requestAnimationFrame(() => {
        msgEl.classList.add('job-msg-removing');
        msgEl.style.maxHeight = '0px';
    });
    const cleanup = () => {
        msgEl.removeEventListener('transitionend', cleanup);
        msgEl.remove();
    };
    msgEl.addEventListener('transitionend', cleanup);
    setTimeout(cleanup, 240);
}

function _renderJobMsgDeleteDefault(actions, jobId, msgId) {
    if (!actions) return;
    actions.classList.remove('confirming');
    actions.innerHTML = `<button class="job-msg-del-btn" onclick="startDeleteJobMessage(${jobId}, ${msgId})">DEL</button>`;
}

function startDeleteJobMessage(jobId, msgId, event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const selector = `.job-msg[data-msg-id="${msgId}"]`;
    const msgEl = document.querySelector(selector);
    const actions = msgEl?.querySelector('.job-msg-actions');
    if (!actions) return;

    document.querySelectorAll('.job-msg-actions.confirming').forEach((el) => {
        const parent = el.closest('.job-msg');
        const priorId = Number(parent?.dataset.msgId || NaN);
        if (Number.isFinite(priorId) && priorId !== Number(msgId)) {
            _clearJobMsgDeleteTimer(jobId, priorId);
            _renderJobMsgDeleteDefault(el, jobId, priorId);
        }
    });

    actions.classList.add('confirming');
    actions.innerHTML = `
        <span class="job-msg-delete-label">Delete?</span>
        <button class="job-msg-confirm-yes" onclick="confirmDeleteJobMessage(${jobId}, ${msgId})">Yes</button>
        <button class="job-msg-confirm-no" onclick="cancelDeleteJobMessage(${jobId}, ${msgId})">No</button>
    `;
    _clearJobMsgDeleteTimer(jobId, msgId);
    const key = `${jobId}:${msgId}`;
    _jobMsgDeleteTimers.set(key, setTimeout(() => {
        cancelDeleteJobMessage(jobId, msgId);
    }, 4000));
}

async function confirmDeleteJobMessage(jobId, msgId, event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    _clearJobMsgDeleteTimer(jobId, msgId);
    try {
        const resp = await fetch(`/api/jobs/${jobId}/messages/${msgId}`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': window.SESSION_TOKEN },
        });
        if (!resp.ok) {
            cancelDeleteJobMessage(jobId, msgId);
            return;
        }
        const msgEl = document.querySelector(`.job-msg[data-msg-id="${msgId}"]`);
        _animateRemoveJobMessage(msgEl);
    } catch (err) {
        console.error('Failed to delete job message:', err);
        cancelDeleteJobMessage(jobId, msgId);
    }
}

function cancelDeleteJobMessage(jobId, msgId, event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    _clearJobMsgDeleteTimer(jobId, msgId);
    const msgEl = document.querySelector(`.job-msg[data-msg-id="${msgId}"]`);
    const actions = msgEl?.querySelector('.job-msg-actions');
    _renderJobMsgDeleteDefault(actions, jobId, msgId);
}

// ---------------------------------------------------------------------------
// Append job message to conversation
// ---------------------------------------------------------------------------

function appendJobMessage(msg) {
    const container = document.getElementById('jobs-conv-messages');
    if (!container || msg?.deleted) return;

    const div = document.createElement('div');
    div.className = 'job-msg' + (msg.type === 'suggestion' ? ' job-suggestion' : '');
    div.dataset.msgId = String(msg.id ?? '');
    const senderColor = window.getColor(msg.sender);
    const msgId = Number(msg.id);
    const canDelete = Number.isFinite(msgId);
    const deleteActionHtml = canDelete
        ? `<div class="job-msg-actions"><button class="job-msg-del-btn" onclick="startDeleteJobMessage(${activeJobId}, ${msgId})">DEL</button></div>`
        : '';

    if (msg.type === 'suggestion') {
        const resolved = msg.resolved;
        div.innerHTML = `
            <div class="job-msg-header">
                <span class="suggestion-pill">Suggestion</span>
                <span class="job-msg-sender sender-ink" style="--sender-color: ${window.escapeHtml(senderColor)}">${window.escapeHtml(msg.sender)}</span>
                <span class="job-msg-time">${window.escapeHtml(msg.time || '')}</span>
                ${deleteActionHtml}
            </div>
            <div class="job-msg-text">${window.renderMarkdown(msg.text)}</div>
            <div class="suggestion-actions">${resolved
                ? `<span class="suggestion-resolved">${window.escapeHtml(resolved)}</span>`
                : `<button class="suggestion-accept" onclick="acceptSuggestion(${activeJobId}, ${msg.id})">Accept</button><button class="suggestion-dismiss" onclick="dismissSuggestion(${activeJobId}, ${msg.id})">Dismiss</button>`
            }</div>
        `;
    } else {
        let attHtml = '';
        if (msg.attachments && msg.attachments.length > 0) {
            attHtml = '<div class="job-msg-attachments">';
            for (const att of msg.attachments) {
                attHtml += `<img src="${window.escapeHtml(att.url)}" alt="${window.escapeHtml(att.name || '')}" onclick="openImageModal(${window.escapeJsArg(att.url)})">`;
            }
            attHtml += '</div>';
        }
        div.innerHTML = `
            <div class="job-msg-header">
                <span class="job-msg-sender sender-ink" style="--sender-color: ${window.escapeHtml(senderColor)}">${window.escapeHtml(msg.sender)}</span>
                <span class="job-msg-time">${window.escapeHtml(msg.time || '')}</span>
                ${deleteActionHtml}
            </div>
            ${msg.text ? `<div class="job-msg-text">${window.renderMarkdown(msg.text)}</div>` : ''}
            ${attHtml}
        `;
    }
    window.renderMentionReceipt?.(div, msgId, activeJobId);
    container.appendChild(div);
}

// ---------------------------------------------------------------------------
// Job attachments
// ---------------------------------------------------------------------------

async function sendJobMessage() {
    if (!activeJobId) return;
    const jobId = activeJobId;
    const input = document.getElementById('jobs-conv-input-text');
    const draft = input.value;
    const text = draft.trim();
    const attachments = jobPendingAttachments.slice();
    if (!text && attachments.length === 0) return;
    const explicitTargets = _extractJobMentionTargets(text);
    const hasBroadcastMention = /@(?:all|both)\b/i.test(text);
    let outboundText = text;
    if (explicitTargets.length > 0) {
        jobReplyTargets[jobId] = explicitTargets[0];
    } else if (!hasBroadcastMention) {
        const target = _normalizeJobRecipient(jobReplyTargets[jobId]);
        if (target) {
            outboundText = text ? `@${target} ${text}` : `@${target}`;
        }
    }

    try {
        const resp = await fetch(`/api/jobs/${jobId}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
            body: JSON.stringify({
                text: outboundText,
                sender: window.username,
                attachments: attachments.map(a => ({
                    path: a.path, name: a.name, url: a.url,
                })),
            }),
        });
        if (resp.ok && activeJobId === jobId) {
            if (input.value === draft) {
                input.value = '';
                window.syncInputHeight?.(input);
            }
            jobPendingAttachments = jobPendingAttachments.filter(item => !attachments.includes(item));
            renderJobAttachments();
            updateJobReplyTargetUI();
        }
    } catch (e) {
        console.error('Failed to send job message:', e);
    }
}

async function uploadJobImage(file) {
    const jobId = activeJobId;
    const requestId = jobConversationRequest;
    const form = new FormData();
    form.append('file', file);
    try {
        const resp = await fetch('/api/upload', { method: 'POST', headers: { 'X-Session-Token': window.SESSION_TOKEN }, body: form });
        if (!resp.ok) throw new Error('Job upload failed');
        const data = await resp.json();
        if (activeJobId !== jobId || jobConversationRequest !== requestId) return;
        jobPendingAttachments.push({ path: data.path, name: data.name, url: data.url });
        renderJobAttachments();
    } catch (err) {
        console.error('Job upload failed:', err);
    }
}

function renderJobAttachments() {
    const container = document.getElementById('job-attachments');
    if (!container) return;
    container.innerHTML = '';
    jobPendingAttachments.forEach((att, i) => {
        const wrap = document.createElement('div');
        wrap.className = 'attachment-preview';
        wrap.innerHTML = `<img src="${window.escapeHtml(att.url)}" alt="${window.escapeHtml(att.name)}"><button class="remove-btn" onclick="removeJobAttachment(${i})">x</button>`;
        container.appendChild(wrap);
    });
}

function removeJobAttachment(index) {
    jobPendingAttachments.splice(index, 1);
    renderJobAttachments();
}

function clearJobAttachments() {
    jobPendingAttachments = [];
    const container = document.getElementById('job-attachments');
    if (container) container.innerHTML = '';
}

// ---------------------------------------------------------------------------
// Job title editing and status toggles
// ---------------------------------------------------------------------------

function startEditJobTitle(job, titleEl) {
    if (titleEl.querySelector('input')) return; // already editing
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'job-title-input';
    input.value = job.title;
    input.maxLength = 120;
    titleEl.textContent = '';
    titleEl.appendChild(input);
    input.focus();
    input.select();

    const commit = async () => {
        const newTitle = input.value.trim();
        if (newTitle && newTitle !== job.title) {
            try {
                await fetch(`/api/jobs/${job.id}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
                    body: JSON.stringify({ title: newTitle }),
                });
                job.title = newTitle;
            } catch (e) { console.error('Failed to update title:', e); }
        }
        titleEl.textContent = job.title;
        titleEl.onclick = () => startEditJobTitle(job, titleEl);
    };

    input.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
        if (e.key === 'Escape') { input.value = job.title; input.blur(); }
    });
    input.addEventListener('blur', commit, { once: true });
}

async function toggleJobStatus(status) {
    if (!activeJobId) return;
    const job = jobsData.find(a => a.id === activeJobId);
    if (!job) return;

    try {
        await _saveJobStatus(activeJobId, status);
        // Update local data
        job.status = status;
        if (status === 'archived') closedJobsExpanded = true;
        updateJobToggles(status);
        renderJobsList();
    } catch (e) {
        console.error('Failed to update job status:', e);
        updateJobToggles(job.status);
        window.showToast?.('Failed to update job status.', 'error');
    }
}

async function _saveJobStatus(jobId, status) {
    const resp = await fetch(`/api/jobs/${jobId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
        body: JSON.stringify({ status }),
    });
    if (!resp.ok) throw new Error(`Failed to save job status: ${resp.status}`);
}

function updateJobToggles(activeStatus) {
    const select = document.getElementById('jobs-status-select');
    if (select) select.value = activeStatus;
}

// ---------------------------------------------------------------------------
// Create job
// ---------------------------------------------------------------------------

function showCreateJob() {
    const list = document.getElementById('jobs-list');
    if (!list) return;
    // Remove existing form if any
    const existing = list.querySelector('.job-create-form');
    if (existing) { existing.remove(); return; }

    const form = document.createElement('div');
    form.className = 'job-create-form';
    form.innerHTML = `
        <input type="text" placeholder="Job title" class="job-create-title" maxlength="120" autofocus>
        <textarea placeholder="Description (optional)" class="job-create-body" maxlength="1000" rows="2"></textarea>
        <div class="job-create-actions">
            <button class="cancel-btn" onclick="this.closest('.job-create-form').remove()">Cancel</button>
            <button class="create-btn" onclick="submitCreateJob(this)">Create</button>
        </div>
    `;
    list.prepend(form);
    const titleInput = form.querySelector('.job-create-title');
    titleInput.focus();
    // Enter on title moves to body, Enter on empty body submits
    titleInput.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            form.querySelector('.job-create-body').focus();
        } else if (e.key === 'Escape') {
            form.remove();
        }
    });
    const bodyTA = form.querySelector('.job-create-body');
    bodyTA.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') form.remove();
    });
    bodyTA.addEventListener('input', () => {
        bodyTA.style.height = 'auto';
        bodyTA.style.height = bodyTA.scrollHeight + 'px';
    });
}

async function submitCreateJob(btn) {
    const form = btn.closest('.job-create-form');
    const titleInput = form.querySelector('.job-create-title');
    const title = titleInput.value.trim();
    if (!title) { titleInput.focus(); return; }
    const bodyInput = form.querySelector('.job-create-body');
    const jobBody = bodyInput ? bodyInput.value.trim() : '';

    try {
        const resp = await fetch('/api/jobs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
            body: JSON.stringify({
                title,
                body: jobBody,
                type: 'job',
                channel: window.activeChannel,
                created_by: window.username,
                assignee: window._lastMentionedAgent || '',
            }),
        });
        if (!resp.ok) throw new Error(`Job creation failed: ${resp.status}`);
        form.remove();
    } catch (e) {
        console.error('Failed to create job:', e);
        window.showToast?.('Failed to create job. Your draft is still here.', 'error');
    }
}

// ---------------------------------------------------------------------------
// Job WS event handler
// ---------------------------------------------------------------------------

function handleJobEvent(action, data) {
    if (action === 'create') {
        if (!jobsData.some(a => a.id === data.id)) jobsData.push(data);
        if (!Object.prototype.hasOwnProperty.call(jobUnread, data.id)) {
            jobUnread[data.id] = 0;
        }
    } else if (action === 'update') {
        const idx = jobsData.findIndex(a => a.id === data.id);
        if (idx >= 0) jobsData[idx] = data;
        if (activeJobId === data.id) {
            if (data.status === 'archived') closedJobsExpanded = true;
            const titleEl = document.getElementById('jobs-conv-title');
            if (titleEl) {
                titleEl.textContent = data.title;
                titleEl.onclick = () => startEditJobTitle(data, titleEl);
            }
            updateJobToggles(data.status);
        }
        if (!Object.prototype.hasOwnProperty.call(jobUnread, data.id)) {
            jobUnread[data.id] = 0;
        }
    } else if (action === 'message') {
        // data = { job_id, message }
        const job = jobsData.find(a => a.id === data.job_id);
        if (job) {
            if (!job.messages) job.messages = [];
            job.messages.push(data.message);
        }
        const convView = document.getElementById('jobs-conversation-view');
        const isViewingThis = Boolean(
            convView &&
            !convView.classList.contains('hidden') &&
            activeJobId === data.job_id
        );
        const sender = (data.message && data.message.sender) ? String(data.message.sender) : '';
        const isSelfMessage = sender.toLowerCase() === window.username.toLowerCase();
        const msgType = data.message.type || 'chat';
        if (!isSelfMessage) {
            const normalized = _normalizeJobRecipient(sender);
            const hasStoredTarget = Object.prototype.hasOwnProperty.call(jobReplyTargets, data.job_id);
            if (normalized && hasStoredTarget && jobReplyTargets[data.job_id] !== null) {
                jobReplyTargets[data.job_id] = normalized;
                if (isViewingThis) updateJobReplyTargetUI();
            }
        }

        // Play notification sound for new job messages from others (matching channel behavior)
        if (window.soundEnabled && !document.hasFocus() && msgType === 'chat' && !isSelfMessage && sender) {
            if (window.reportJobSound) window.reportJobSound(sender);
            else window.playNotificationSound(sender);
        }

        // If we're viewing this job, append the message. Otherwise count unread.
        if (isViewingThis) {
            appendJobMessage(data.message);
            const container = document.getElementById('jobs-conv-messages');
            if (container && document.documentElement?.classList.contains('desktop-app') &&
                !matchMedia('(prefers-reduced-motion: reduce)').matches) {
                container.scrollTo({top: container.scrollHeight, behavior: 'smooth'});
            } else if (container) {
                container.scrollTop = container.scrollHeight;
            }
            markJobRead(data.job_id);
        } else if (!isSelfMessage) {
            jobUnread[data.job_id] = (jobUnread[data.job_id] || 0) + 1;
            // Play soft pluck for chat messages in other job threads
            if (window.soundEnabled && document.hasFocus() && msgType === 'chat' && window.playCrossChannelSound) {
                if (window.reportJobSound) window.reportJobSound(null);
                else window.playCrossChannelSound();
            }
        }
    } else if (action === 'message_delete') {
        // data = { job_id, message_id }
        const job = jobsData.find(a => a.id === data.job_id);
        if (job && Array.isArray(job.messages)) {
            const hit = job.messages.find(m => Number(m.id) === Number(data.message_id));
            if (hit) {
                hit.deleted = true;
                hit.text = '';
                hit.attachments = [];
            }
        }
        const convView = document.getElementById('jobs-conversation-view');
        const isViewingThis = Boolean(
            convView &&
            !convView.classList.contains('hidden') &&
            activeJobId === data.job_id
        );
        if (isViewingThis) {
            const msgEl = document.querySelector(`.job-msg[data-msg-id="${data.message_id}"]`);
            _animateRemoveJobMessage(msgEl);
            markJobRead(data.job_id);
        }
    } else if (action === 'delete') {
        jobsData = jobsData.filter(a => a.id !== data.id);
        delete jobUnread[data.id];
        // Remove breadcrumb from timeline and fix stale group wrappers
        document.querySelectorAll('.job-breadcrumb').forEach(el => {
            const link = el.querySelector('.job-breadcrumb-link');
            if (link) {
                if (_getBreadcrumbJobId(link) === Number(data.id)) {
                    const group = el.closest('.job-group');
                    el.remove();
                    if (group) _repairJobGroup(group);
                }
            }
        });
        if (activeJobId === data.id) {
            leaveJobConversation();
        }
    }
    updateJobsBadge();
    renderJobsList();
}

// ---------------------------------------------------------------------------
// Convert-to-Job Lightbox
// ---------------------------------------------------------------------------

function showConvertToJobModal(msgId) {
    const msgEl = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!msgEl) return;
    const rawText = msgEl.dataset.rawText || '';
    const msgSender = msgEl.querySelector('.msg-sender')?.textContent || window.username;

    let modal = document.getElementById('convert-job-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'convert-job-modal';
        modal.className = 'convert-job-modal hidden';
        modal.innerHTML = `
            <div class="convert-job-dialog">
                <h3 class="convert-job-title">Convert to Job</h3>
                <p class="convert-job-subtitle">An agent will write a job proposal for you to accept</p>
                <div class="convert-job-preview"></div>
                <label class="convert-job-label">Ask agent to write proposal</label>
                <select class="convert-job-agent"></select>
                <div class="convert-job-actions">
                    <button class="convert-job-cancel">Cancel</button>
                    <button class="convert-job-confirm">Convert</button>
                </div>
            </div>`;
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeConvertJobModal();
        });
        document.body.appendChild(modal);
    }

    // Store raw text on modal for the confirm handler
    modal.dataset.rawText = rawText;
    modal.dataset.sourceMsgId = String(msgId);

    // Populate message preview
    const previewEl = modal.querySelector('.convert-job-preview');
    previewEl.innerHTML = window.renderMarkdown(rawText.substring(0, 500));

    // Populate agent picker — only agents, not humans
    const selectEl = modal.querySelector('.convert-job-agent');
    selectEl.innerHTML = '';
    const agents = Object.keys(window.agentConfig);
    const defaultAgent = agents.includes(msgSender) ? msgSender : agents[0];
    for (const name of agents) {
        const opt = document.createElement('option');
        opt.value = name;
        const cfg = window.agentConfig[name];
        opt.textContent = cfg?.label || name;
        if (name === defaultAgent) opt.selected = true;
        selectEl.appendChild(opt);
    }

    // Wire buttons (clone to remove old listeners)
    const cancelBtn = modal.querySelector('.convert-job-cancel');
    const confirmBtn = modal.querySelector('.convert-job-confirm');
    const newCancel = cancelBtn.cloneNode(true);
    cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
    const newConfirm = confirmBtn.cloneNode(true);
    confirmBtn.parentNode.replaceChild(newConfirm, confirmBtn);

    newCancel.addEventListener('click', closeConvertJobModal);
    newConfirm.addEventListener('click', _doConvertToJob);

    modal.classList.remove('hidden');
    requestAnimationFrame(() => selectEl.focus());
}

async function _doConvertToJob() {
    const modal = document.getElementById('convert-job-modal');
    if (!modal) return;
    const agent = modal.querySelector('.convert-job-agent').value;
    const rawText = modal.dataset.rawText || '';
    const sourceMsgId = parseInt(modal.dataset.sourceMsgId || '0', 10) || 0;
    if (!agent) return;

    const channel = window.activeChannel;
    const instruction = `${window.username}: Please read the following message and use chat_propose_job to propose it as a job. Write a concise title (max 80 chars) and a clear body (max 500 chars) summarizing the task:\n\n---\n${rawText.substring(0, 800)}\n---`;

    try {
        const resp = await fetch('/api/trigger-agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
            body: JSON.stringify({
                agent,
                message: instruction,
                channel,
                source_msg_id: sourceMsgId,
            }),
        });
        if (!resp.ok) throw new Error(`Agent trigger failed: ${resp.status}`);
        closeConvertJobModal();
        if (window.appendMessage) {
            window.appendMessage({
                id: Date.now(),
                sender: 'system',
                type: 'system',
                text: `Asking @${agent} to create a job card\u2026`,
                channel,
                time: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
            });
        }
    } catch (e) {
        console.error('Failed to trigger agent for job conversion:', e);
        window.showToast?.('Failed to ask agent. Your request is still here.', 'error');
    }
}

function closeConvertJobModal() {
    const modal = document.getElementById('convert-job-modal');
    if (modal) modal.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Delete-Job Lightbox
// ---------------------------------------------------------------------------

function showDeleteJobModal(jobId) {
    let modal = document.getElementById('delete-job-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'delete-job-modal';
        modal.className = 'convert-job-modal hidden';
        modal.innerHTML = `
            <div class="convert-job-dialog delete-job-dialog">
                <h3 class="convert-job-title">Delete Job Permanently?</h3>
                <p class="convert-job-subtitle">This removes the job and its messages permanently. This cannot be undone.</p>
                <div class="delete-job-target"></div>
                <div class="convert-job-actions">
                    <button class="convert-job-cancel">Cancel</button>
                    <button class="delete-job-confirm">Delete</button>
                </div>
            </div>`;
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeDeleteJobModal();
        });
        document.body.appendChild(modal);
    }

    pendingDeleteJobId = jobId;
    const job = jobsData.find(a => a.id === jobId);
    const target = modal.querySelector('.delete-job-target');
    if (target) {
        const title = job?.title || `Job #${jobId}`;
        target.textContent = title;
    }

    const cancelBtn = modal.querySelector('.convert-job-cancel');
    const confirmBtn = modal.querySelector('.delete-job-confirm');
    const newCancel = cancelBtn.cloneNode(true);
    cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
    const newConfirm = confirmBtn.cloneNode(true);
    confirmBtn.parentNode.replaceChild(newConfirm, confirmBtn);
    newCancel.addEventListener('click', closeDeleteJobModal);
    newConfirm.addEventListener('click', confirmDeleteJobPermanent);

    modal.classList.remove('hidden');
    requestAnimationFrame(() => newConfirm.focus());
}

function closeDeleteJobModal() {
    const modal = document.getElementById('delete-job-modal');
    if (modal) modal.classList.add('hidden');
    pendingDeleteJobId = null;
}

function startJobFromMessage(msgId) {
    showConvertToJobModal(msgId);
}

// ---------------------------------------------------------------------------
// Proposal accept/dismiss/request-changes
// ---------------------------------------------------------------------------

async function acceptProposal(msgId) {
    const msgEl = document.querySelector(`.message[data-id="${msgId}"]`);
    if (!msgEl) return;
    const title = msgEl.dataset.proposalTitle;
    const body = msgEl.dataset.proposalBody;
    const proposalSender = msgEl.dataset.proposalSender;
    if (!title) return;

    try {
        const resp = await fetch('/api/jobs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
            body: JSON.stringify({
                title,
                body: body || '',
                type: 'job',
                channel: window.activeChannel,
                created_by: proposalSender,
                anchor_msg_id: msgId,
            }),
        });
        const job = await resp.json();
        if (job && job.id) {
            // Update the proposal card to show "Accepted"
            const card = msgEl.querySelector('.proposal-card');
            if (card) {
                card.classList.add('proposal-resolved');
                const actions = card.querySelector('.proposal-actions');
                if (actions) actions.innerHTML = '<div class="proposal-status-resolved">Accepted</div>';
            }
            // Open the job (don't push to jobsData — WS 'create' event handles that)
            // Small delay to let WS event populate jobsData
            setTimeout(() => {
                openJobConversation(job.id);
                // Set reply target to the proposing agent
                if (proposalSender) {
                    jobReplyTargets[job.id] = proposalSender;
                    updateJobReplyTargetUI();
                }
            }, 200);
        }
    } catch (e) {
        console.error('Failed to accept proposal:', e);
    }
}

async function dismissProposal(msgId) {
    // Demote on server — converts proposal to regular chat message
    try {
        await fetch(`/api/messages/${msgId}/demote`, {
            method: 'POST',
            headers: { 'X-Session-Token': window.SESSION_TOKEN },
        });
    } catch (e) {
        console.error('Failed to demote proposal:', e);
    }
}

async function requestChangesProposal(msgId) {
    // Demote proposal to chat message, then open a reply to it
    try {
        await fetch(`/api/messages/${msgId}/demote`, {
            method: 'POST',
            headers: { 'X-Session-Token': window.SESSION_TOKEN },
        });
        // Wait briefly for WS edit event to re-render the message as chat
        setTimeout(() => window.startReply(msgId), 200);
    } catch (e) {
        console.error('Failed to request changes on proposal:', e);
    }
}

// ---------------------------------------------------------------------------
// Breadcrumb navigation
// ---------------------------------------------------------------------------

async function openJobFromBreadcrumb(jobId) {
    jobId = Number(jobId);
    const job = jobsData.find(a => a.id === jobId);
    if (!job) return;
    await openJobConversation(jobId);
}

// ---------------------------------------------------------------------------
// Suggestion accept/dismiss in jobs
// ---------------------------------------------------------------------------

async function acceptSuggestion(jobId, msgIndex) {
    try {
        await fetch(`/api/jobs/${jobId}/messages/${msgIndex}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
            body: JSON.stringify({ resolution: 'accepted' }),
        });
        // Reload conversation to reflect change
        await loadJobMessages(jobId);
    } catch (e) {
        console.error('Failed to accept suggestion:', e);
    }
}

async function dismissSuggestion(jobId, msgIndex) {
    try {
        await fetch(`/api/jobs/${jobId}/messages/${msgIndex}/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': window.SESSION_TOKEN },
            body: JSON.stringify({ resolution: 'dismissed' }),
        });
        await loadJobMessages(jobId);
    } catch (e) {
        console.error('Failed to dismiss suggestion:', e);
    }
}

// ---------------------------------------------------------------------------
// Permanent delete for archived jobs
// ---------------------------------------------------------------------------

async function deleteJobPermanent(jobId) {
    showDeleteJobModal(jobId);
}

async function confirmDeleteJobPermanent() {
    const jobId = pendingDeleteJobId;
    if (!jobId) return;
    closeDeleteJobModal();
    try {
        await fetch(`/api/jobs/${jobId}?permanent=true`, {
            method: 'DELETE',
            headers: { 'X-Session-Token': window.SESSION_TOKEN },
        });
        jobsData = jobsData.filter(a => a.id !== jobId);
        renderJobsList();
    } catch (e) {
        console.error('Failed to delete job:', e);
    }
}

// ---------------------------------------------------------------------------
// Unread badge helpers
// ---------------------------------------------------------------------------

function syncJobUnreadCache() {
    const validIds = new Set((jobsData || []).map(a => Number(a.id)));
    for (const id of validIds) {
        if (!Object.prototype.hasOwnProperty.call(jobUnread, id)) {
            jobUnread[id] = 0;
        }
    }
    for (const key of Object.keys(jobUnread)) {
        const id = Number(key);
        if (!validIds.has(id)) {
            delete jobUnread[key];
        }
    }
}

function updateJobsBadge() {
    const badge = document.getElementById('jobs-badge');
    if (!badge) return;
    let total = 0;
    for (const count of Object.values(jobUnread)) {
        total += Number(count || 0);
    }
    badge.textContent = total > 99 ? '99+' : String(total);
    badge.classList.toggle('hidden', total === 0);
}

function markJobRead(jobId) {
    if (jobId == null) return;
    jobUnread[jobId] = 0;
    updateJobsBadge();
}

// ---------------------------------------------------------------------------
// Job @mention autocomplete
// ---------------------------------------------------------------------------

function setupJobMentions() {
    const input = document.getElementById('jobs-conv-input-text');
    if (!input) return;

    input.addEventListener('input', updateJobMentionMenu);
    input.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (jobMentionVisible) {
            const menu = document.getElementById('job-mention-menu');
            const items = menu.querySelectorAll('.mention-item');
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                jobMentionIndex = (jobMentionIndex - 1 + items.length) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === jobMentionIndex));
                return;
            }
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                jobMentionIndex = (jobMentionIndex + 1) % items.length;
                items.forEach((el, i) => el.classList.toggle('active', i === jobMentionIndex));
                return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                const active = items[jobMentionIndex];
                if (active) selectJobMention(active.dataset.name);
                return;
            }
            if (e.key === 'Escape') {
                menu.classList.add('hidden');
                jobMentionVisible = false;
                return;
            }
        }
        // Note: Enter-to-send is handled by setupJobsInput() — don't duplicate here
    });
}

function updateJobMentionMenu() {
    const menu = document.getElementById('job-mention-menu');
    const input = document.getElementById('jobs-conv-input-text');
    const text = input.value;
    const cursor = input.selectionStart;

    let atPos = -1;
    for (let i = cursor - 1; i >= 0; i--) {
        if (text[i] === '@') { atPos = i; break; }
        if (!/[\w\-\s]/.test(text[i])) break;
        if (cursor - i > 30) break;
    }

    if (atPos < 0 || (atPos > 0 && /\w/.test(text[atPos - 1]))) {
        menu.classList.add('hidden');
        jobMentionVisible = false;
        return;
    }

    const query = text.slice(atPos + 1, cursor).toLowerCase();
    jobMentionStart = atPos;

    const candidates = window.getMentionCandidates();
    const matches = candidates.filter(c =>
        c.name.toLowerCase().includes(query) || c.label.toLowerCase().includes(query)
    );

    if (matches.length === 0) {
        menu.classList.add('hidden');
        jobMentionVisible = false;
        return;
    }

    menu.innerHTML = '';
    jobMentionIndex = Math.min(jobMentionIndex, matches.length - 1);

    matches.forEach((item, i) => {
        const row = document.createElement('div');
        row.className = 'mention-item' + (i === jobMentionIndex ? ' active' : '');
        row.dataset.name = item.name;
        row.innerHTML = `<span class="mention-dot" style="background: ${window.escapeHtml(item.color)}"></span><span class="mention-name">${window.escapeHtml(item.label)}</span>`;
        row.addEventListener('mousedown', (e) => {
            e.preventDefault();
            selectJobMention(item.name);
        });
        row.addEventListener('mouseenter', () => {
            jobMentionIndex = i;
            menu.querySelectorAll('.mention-item').forEach((el, j) => el.classList.toggle('active', j === i));
        });
        menu.appendChild(row);
    });

    menu.classList.remove('hidden');
    jobMentionVisible = true;
}

function selectJobMention(name) {
    const input = document.getElementById('jobs-conv-input-text');
    window._lastMentionedAgent = name; // track for future job creation
    const text = input.value;
    const cursor = input.selectionStart;
    const before = text.slice(0, jobMentionStart);
    const after = text.slice(cursor);
    const mention = `@${name} `;
    input.value = before + mention + after;
    const newPos = jobMentionStart + mention.length;
    input.setSelectionRange(newPos, newPos);
    input.focus();
    document.getElementById('job-mention-menu').classList.add('hidden');
    jobMentionVisible = false;
}

// ---------------------------------------------------------------------------
// Hub subscriptions -- handle job WebSocket events
// ---------------------------------------------------------------------------

Hub.on('jobs', function (event) {
    jobsData = event.data || [];
    syncJobUnreadCache();
    updateJobsBadge();
    renderJobsList();
    // Unhide breadcrumbs that were hidden because jobsData was empty during replay
    _unhideResolvedBreadcrumbs();
});

Hub.on('job', function (event) {
    handleJobEvent(event.action, event.data);
});

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function _jobsInit() {
    setupJobsInput();
    setupJobMentions();
    document.getElementById('job-attach-file').addEventListener('change', event => {
        const picker = event.currentTarget;
        const file = picker.files[0];
        if (file) void uploadJobImage(file);
        picker.value = '';
    });
    document.getElementById('jobs-status-select')?.addEventListener('change', event => {
        toggleJobStatus(event.target.value);
    });
}

// ---------------------------------------------------------------------------
// Window exports (for inline onclick handlers in generated HTML)
// ---------------------------------------------------------------------------

window.showCreateJob = showCreateJob;
window.leaveJobConversation = leaveJobConversation;
window.toggleJobStatus = toggleJobStatus;
window.openJobConversation = openJobConversation;
window.openJobFromBreadcrumb = openJobFromBreadcrumb;
window.sendJobMessage = sendJobMessage;
window.cycleJobReplyTarget = cycleJobReplyTarget;
window.clearJobReplyTarget = clearJobReplyTarget;
window.startDeleteJobMessage = startDeleteJobMessage;
window.confirmDeleteJobMessage = confirmDeleteJobMessage;
window.cancelDeleteJobMessage = cancelDeleteJobMessage;
window.startJobFromMessage = startJobFromMessage;
window.acceptProposal = acceptProposal;
window.dismissProposal = dismissProposal;
window.requestChangesProposal = requestChangesProposal;
window.acceptSuggestion = acceptSuggestion;
window.dismissSuggestion = dismissSuggestion;
window.deleteJobPermanent = deleteJobPermanent;
window.showDeleteJobModal = showDeleteJobModal;
window.closeDeleteJobModal = closeDeleteJobModal;
window.submitCreateJob = submitCreateJob;
window.uploadJobImage = uploadJobImage;
window.removeJobAttachment = removeJobAttachment;
window._collapseJobBreadcrumbs = _collapseJobBreadcrumbs;
window.syncJobUnreadCache = syncJobUnreadCache;
window.updateJobsBadge = updateJobsBadge;
window.renderJobsList = renderJobsList;
window.toggleClosedJobs = toggleClosedJobs;
window.markJobRead = markJobRead;
window.handleJobEvent = handleJobEvent;

window.Jobs = { init: _jobsInit };
