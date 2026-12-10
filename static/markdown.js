(() => {
    const pathPlaceholder = index => `\uE000ACPATH${index}\uE001`;

    if (window.marked && typeof window.marked.setOptions === 'function') {
        const options = { breaks: true, gfm: true };
        if (typeof window.marked.Renderer === 'function') {
            const renderer = new window.marked.Renderer();
            renderer.html = token => escapeHtml(token.text);
            options.renderer = renderer;
        }
        window.marked.setOptions(options);
    }

    function sanitize(html) {
        return window.DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'rel'] });
    }

    function escapeHtml(value) {
        return String(value).replace(/[&<>]/g, character => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
        })[character]);
    }

    function plainText(value) {
        return escapeHtml(value).replace(/\r\n|\r|\n/g, '<br>');
    }

    function restoreTextPaths(text, paths) {
        for (const [placeholder, path] of paths) {
            text = text.split(placeholder).join(path);
        }
        return text;
    }

    function prepareText(value) {
        const paths = [];
        let text = String(value ?? '').replace(
            /(^|[^A-Za-z0-9_])([A-Z]:[\\/][\w.-]+(?:[\\/][\w .-]+)*)/g,
            (match, prefix, path) => {
                const placeholder = pathPlaceholder(paths.length);
                paths.push([placeholder, path]);
                return prefix + placeholder;
            },
        );
        text = text.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        return { text, paths };
    }

    function makeContainer(html) {
        if (typeof document === 'undefined' || !document.createElement) return null;
        const container = document.createElement('div');
        container.innerHTML = sanitize(html);
        return container;
    }

    function isTransformable(node) {
        return !node.parentElement?.closest('a, code, pre, .mention, .msg-hashtag, .file-link');
    }

    function transformTextNodes(container, pattern, replaceMatch) {
        const nodes = [];
        const walker = document.createTreeWalker(container, 4);
        while (walker.nextNode()) nodes.push(walker.currentNode);

        for (const node of nodes) {
            if (!node.nodeValue || !isTransformable(node)) continue;
            pattern.lastIndex = 0;
            const text = node.nodeValue;
            let offset = 0;
            let match;
            const replacement = document.createDocumentFragment();
            let changed = false;
            while ((match = pattern.exec(text))) {
                let element = replaceMatch(match);
                if (!element) continue;
                if (match.index > offset) {
                    replacement.appendChild(document.createTextNode(text.slice(offset, match.index)));
                }
                replacement.appendChild(element);
                offset = match.index + match[0].length;
                changed = true;
            }
            if (changed) {
                if (offset < text.length) replacement.appendChild(document.createTextNode(text.slice(offset)));
                node.replaceWith(replacement);
            }
        }
    }

    function linkElement(label, href, className) {
        const link = document.createElement('a');
        link.textContent = label;
        link.href = href;
        if (className) link.className = className;
        if (href.startsWith('http://') || href.startsWith('https://')) {
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
        }
        return link;
    }

    function withPrefix(prefix, element, suffix = '') {
        if (!prefix && !suffix) return element;
        const fragment = document.createDocumentFragment();
        if (prefix) fragment.appendChild(document.createTextNode(prefix));
        fragment.appendChild(element);
        if (suffix) fragment.appendChild(document.createTextNode(suffix));
        return fragment;
    }

    function addFileLinks(container, paths) {
        for (const [placeholder, path] of paths) {
            const pattern = new RegExp(placeholder, 'g');
            transformTextNodes(container, pattern, match => {
                const link = linkElement(path, '#', 'file-link');
                link.dataset.filePath = path;
                link.title = 'Open in file manager';
                return link;
            });
        }

        transformTextNodes(
            container,
            /(^|[^A-Za-z0-9_:])((?:\/(?:Users|home|tmp|opt|var|etc|usr)\/)[\w.-]+(?:\/[\w .-]+)*)/g,
            match => {
                if (window.markdownIsWindows?.()) return null;
                const link = linkElement(match[2], '#', 'file-link');
                link.dataset.filePath = match[2];
                link.title = 'Open in file manager';
                return withPrefix(match[1], link);
            },
        );
    }

    function addUrlLinks(container) {
        transformTextNodes(
            container,
            /(^|[^A-Za-z0-9_])((?:https?:\/\/)[^\s<>"']+)/g,
            match => {
                const url = match[2].replace(/[.,!?;:)]+$/, '');
                if (!url) return null;
                return withPrefix(match[1], linkElement(url, url), match[2].slice(url.length));
            },
        );
    }

    function addMentionStyles(container) {
        transformTextNodes(
            container,
            /(^|[^A-Za-z0-9_@./\\-])@([A-Za-z0-9_][A-Za-z0-9_-]*)/g,
            match => {
                const color = window.markdownMentionColor?.(match[2]);
                if (!color) return null;
                const mention = document.createElement('span');
                mention.className = 'mention sender-ink';
                mention.textContent = '@' + match[2];
                mention.style.setProperty('--sender-color', color);
                return withPrefix(match[1], mention);
            },
        );
    }

    function addHashtagStyles(container) {
        transformTextNodes(
            container,
            /(^|\s)(#[A-Za-z][A-Za-z0-9_-]{0,39})\b/g,
            match => {
                const hashtag = document.createElement('span');
                hashtag.className = 'msg-hashtag';
                hashtag.textContent = match[2];
                if (['#clear', '#off', '#none', '#end'].includes(match[2].toLowerCase())) {
                    hashtag.style.opacity = '0.5';
                }
                return withPrefix(match[1], hashtag);
            },
        );
    }

    function enforceSafeLinks(container) {
        for (const link of container.querySelectorAll('a[href]')) {
            const href = link.getAttribute('href');
            if (href === '#' && link.dataset.filePath) continue;
            try {
                const protocol = new URL(href).protocol;
                if (!['http:', 'https:', 'mailto:'].includes(protocol)) {
                    link.removeAttribute('href');
                } else if (protocol === 'http:' || protocol === 'https:') {
                    link.target = '_blank';
                    link.rel = 'noopener noreferrer';
                }
            } catch {
                link.removeAttribute('href');
            }
        }
    }

    function restorePaths(container, paths) {
        const walker = document.createTreeWalker(container, 4);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        for (const node of nodes) {
            for (const [placeholder, path] of paths) {
                if (node.nodeValue.includes(placeholder)) {
                    node.nodeValue = node.nodeValue.split(placeholder).join(path);
                }
            }
        }
    }

    function renderMarkdown(value) {
        const { text, paths } = prepareText(value);
        if (!window.marked || typeof window.marked.parse !== 'function' ||
            !window.DOMPurify || typeof window.DOMPurify.sanitize !== 'function') {
            return plainText(restoreTextPaths(text, paths));
        }

        try {
            const clean = sanitize(window.marked.parse(text));
            const container = makeContainer(clean);
            if (!container) return clean;

            addFileLinks(container, paths);
            restorePaths(container, paths);
            addUrlLinks(container);
            addMentionStyles(container);
            enforceSafeLinks(container);

            if (container.children.length === 1 && container.firstElementChild.tagName === 'P') {
                container.replaceChildren(...container.firstElementChild.childNodes);
            }
            return sanitize(container.innerHTML);
        } catch {
            return plainText(restoreTextPaths(text, paths));
        }
    }

    function styleMarkdownHashtags(html) {
        if (!window.DOMPurify || typeof window.DOMPurify.sanitize !== 'function') {
            return String(html);
        }
        try {
            const container = makeContainer(html);
            if (!container) return sanitize(html);
            addHashtagStyles(container);
            enforceSafeLinks(container);
            return sanitize(container.innerHTML);
        } catch {
            return plainText(html);
        }
    }

    window.renderMarkdown = renderMarkdown;
    window.styleMarkdownHashtags = styleMarkdownHashtags;
})();
