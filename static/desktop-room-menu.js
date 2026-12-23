(() => {
    const click = button => () => button.click();
    const action = (label, run, key) => ({ label, run, key });
    const remove = (label, button) => ({ label, run: click(button), danger: true });
    const failed = msg => showToast(msg, 'error');

    async function copy(text) {
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            failed('Copy unavailable. Select the text and press ⌘C.');
        }
    }

    async function copyImage(img) {
        try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
            const png = new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject()));
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        } catch {
            failed('Could not copy this image. Open the preview and try again.');
        }
    }

    function editMenu(field) {
        const start = field.selectionStart, end = field.selectionEnd;
        const selected = field.value.slice(start, end);
        const canWrite = !field.readOnly && !field.disabled;
        const restore = () => {
            field.focus({ preventScroll: true });
            if (start !== null) field.setSelectionRange(start, end);
        };
        return [
            { label:'Cut', key:'⌘X', disabled:!selected || !canWrite, run() {
                restore();
                if (!document.execCommand('cut')) failed('Press ⌘X to cut the selected text.');
            }},
            { label:'Copy', key:'⌘C', disabled:!selected, run:()=>copy(selected) },
            { label:'Paste', key:'⌘V', disabled:!canWrite, async run() {
                restore();
                const before = field.value;
                try {
                    const acceptsImages = field.id === 'input' || field.id === 'jobs-conv-input-text';
                    let text;
                    if (acceptsImages && navigator.clipboard.read) {
                        const items = await navigator.clipboard.read();
                        const image = items.find(item => item.types.includes('image/png'));
                        if (image) {
                            const file = new File([await image.getType('image/png')], 'clipboard.png', {type:'image/png'});
                            return field.id === 'input' ? uploadImage(file) : window.uploadJobImage(file);
                        }
                        const item = items.find(entry => entry.types.includes('text/plain'));
                        if (item) text = await (await item.getType('text/plain')).text();
                    } else {
                        text = await navigator.clipboard.readText();
                    }
                    if (!text || !field.isConnected || field.value !== before) return;
                    restore();
                    if (!document.execCommand('insertText', false, text)) {
                        field.setRangeText(text, start, end, 'end');
                        field.dispatchEvent(new Event('input', {bubbles:true}));
                    }
                } catch { failed('Press ⌘V to paste into the field.'); }
            }},
            null,
            action('Select all', () => { field.focus(); field.select(); }, '⌘A'),
        ];
    }

    function options(event) {
        const target = event.target;
        const field = target.closest('textarea, input:not([type=file]):not([type=range]):not([type=color]):not([type=checkbox])');
        if (field && field.id !== 'terminal-ime') return editMenu(field);

        const img = target.closest('.attachment-preview, .msg-attachments, .job-msg-attachments, #image-modal, .msg-text') &&
            (target.closest('img') || target.closest('.attachment-preview')?.querySelector('img'));
        if (img) {
            const button = img.closest('.attachment-preview')?.querySelector('.remove-btn');
            const entries = [
                img.closest('#image-modal') ? action('Close preview', closeImageModal, 'Esc') :
                    action('Preview image', () => openImageModal(img.src)),
                action('Copy image', () => copyImage(img)),
            ];
            if (button) entries.push(null, remove('Remove attachment', button));
            return entries;
        }

        const selection = window.getSelection();
        const selected = target.closest('.msg-text, .job-msg-text, #terminal-output') &&
            !selection.isCollapsed && selection.containsNode(target, true) ? selection.toString() : '';
        const entries = selected ? [action('Copy selection', () => copy(selected), '⌘C')] : [];
        const link = target.closest('a[href]');
        if (link) {
            const path = link.dataset.filePath;
            entries.push(action(path ? 'Open file' : 'Open link', path
                ? click(link)
                : () => (window.openDesktopExternalUrl ? window.openDesktopExternalUrl(link.href) : link.click())),
                action(path ? 'Copy file path' : 'Copy link', () => copy(path || link.href)));
        }

        const message = target.closest('.message[data-id]');
        if (message) {
            const quote = document.querySelector('.quote-selection-button:not([hidden])');
            if (selected && quote) entries.push(action('Quote selection…', click(quote)));
            const code = target.closest('pre')?.querySelector('code');
            if (code) entries.push(action('Copy code', () => copy(code.textContent)));
            const buttons = message.querySelectorAll(':scope > .msg-actions button');
            if (buttons.length && entries.length) entries.push(null);
            for (const button of buttons) {
                if (button.matches('.delete-btn')) entries.push(null, remove('Delete…', button));
                else if (button.matches('.bubble-copy')) entries.push(action('Copy message', () => copy(message.dataset.rawText)));
                else entries.push(action(button.title, click(button)));
            }
        }
        if (entries.length) return entries;

        const pill = target.closest('.status-pill');
        if (pill) return [
            {label:'Open terminal', disabled:pill.matches('.pending, .offline'),
                run:()=>window.openTerminalPanel(pill.id.slice(7), {focus:true})},
            action('Agent settings…', () => pill.dispatchEvent(new MouseEvent('click', {shiftKey:true}))),
        ];
        const channel = target.closest('.channel-sidebar-row');
        if (channel) {
            const name = channel.dataset.channel;
            const unread = !(window.desktopChannelUnread[name] > 0);
            const items = [
                action(unread ? 'Mark as unread' : 'Mark as read', () => {
                    window.parent.postMessage({type:'mark-channel', channel:name, unread}, '*');
                }),
                action('Open #' + name, click(channel.querySelector('.channel-sidebar-row-select'))),
                null, action('New channel…', window.showChannelCreateDialog),
            ];
            if (channel.querySelector('.ch-edit-btn')) items.push(null,
                action('Rename channel…', click(channel.querySelector('.ch-edit-btn'))),
                remove('Delete channel…', channel.querySelector('.ch-delete-btn')));
            return items;
        }

        if (target.closest('#terminal-panel')) return [
            action('Copy terminal output', () => copy(document.getElementById('terminal-output').innerText)),
            action('Scroll to bottom', window.terminalFollowBottom),
            action('Close terminal', window.closeTerminalPanel),
        ];
        if (target.closest('#jobs-list, #jobs-heading, #jobs-conversation-view, .jobs-create-btn')) {
            const card = target.closest('.job-card');
            const jobText = target.closest('.job-msg')?.querySelector('.job-msg-text');
            const items = [action('New job…', () => { window.setNavigationOpen(true); window.showCreateJob(); })];
            if (card) items.unshift(action('Open job', click(card)));
            if (jobText) items.unshift(action('Copy message', () => copy(jobText.innerText)));
            return items;
        }
        const dialog = target.closest('dialog[open]');
        if (dialog) return [action('Cancel', () => dialog.close('cancel'), 'Esc')];
        return [
            action('Search messages', window.openMessageSearch, '⌘F'),
            action('Jump to latest', () => window.scrollToBottom()),
            null,
            action('New channel…', () => { window.setNavigationOpen(true); window.showChannelCreateDialog(); }),
            action('New job…', () => { window.setNavigationOpen(true); window.showCreateJob(); }),
            null,
            action('Settings…', () => window.openSettings(), '⌘,'),
        ];
    }

    window.bindDesktopMenu(options);
})();
