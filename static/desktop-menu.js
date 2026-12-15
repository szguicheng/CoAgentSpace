// Shared by the Tauri toolbar and each isolated room. Menu callbacks stay in their own document.
(() => {
    let active = null;

    function close() {
        if (!active) return;
        active.remove();
        active = null;
    }

    function show(event, entries) {
        close();
        if (!entries.length) return;

        const menu = document.createElement('div');
        menu.className = 'desktop-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', 'Actions');
        for (const entry of entries) {
            if (!entry) {
                menu.append(document.createElement('hr'));
                continue;
            }
            const item = document.createElement('button');
            item.type = 'button';
            item.tabIndex = -1;
            item.setAttribute('role', 'menuitem');
            item.textContent = entry.label;
            item.disabled = !!entry.disabled;
            if (entry.danger) item.classList.add('danger');
            if (entry.key) {
                const key = document.createElement('kbd');
                key.textContent = entry.key;
                item.append(key);
            }
            item.onclick = e => {
                e.stopPropagation();
                close();
                entry.run();
            };
            menu.append(item);
        }
        // Preserve the selection/caret until the chosen operation has consumed it.
        menu.addEventListener('mousedown', e => e.preventDefault());
        (event.target.closest('dialog[open]') || document.body).append(menu);
        const bounds = menu.getBoundingClientRect();
        const x = event.clientX || event.target.getBoundingClientRect().left;
        const y = event.clientY || event.target.getBoundingClientRect().bottom;
        menu.style.left = Math.max(6, Math.min(x, innerWidth - bounds.width - 6)) + 'px';
        menu.style.top = Math.max(6, y + bounds.height + 6 > innerHeight ? y - bounds.height : y) + 'px';
        active = menu;
    }

    window.closeDesktopMenu = close;
    window.bindDesktopMenu = resolve => {
        document.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            if (active?.contains(event.target)) return;
            if (!event.target.closest('input, textarea, .msg-text, .job-msg-text, #terminal-output')) {
                window.getSelection()?.removeAllRanges();
            }
            show(event, resolve(event));
        }, true);
        document.addEventListener('pointerdown', e => {
            if (!active?.contains(e.target)) close();
        }, true);
        document.addEventListener('scroll', e => {
            if (!active?.contains(e.target)) close();
        }, true);
        window.addEventListener('blur', close);
        window.addEventListener('resize', close);
        window.addEventListener('keydown', event => {
            if (!active || event.isComposing) return;
            const options = [...active.querySelectorAll('button:enabled')];
            const i = options.indexOf(document.activeElement);
            if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && options.length) {
                const next = { ArrowDown: (i + 1) % options.length, ArrowUp: i <= 0 ? options.length - 1 : i - 1,
                    Home: 0, End: options.length - 1 }[event.key];
                options[next].focus({preventScroll:true});
                options[next].scrollIntoView({block:'nearest'});
            } else if (event.key === 'Enter' || event.key === ' ') {
                if (i >= 0) options[i].click();
                else close();
            } else if (event.key === 'Escape') {
                close();
            } else {
                close();
                return;
            }
            event.preventDefault();
            event.stopImmediatePropagation();
        }, true);
    };
})();
