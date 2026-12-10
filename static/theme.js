(() => {
    window.readCoAgentPreference = key => {
        const legacyKey = key.replace(/^coagentspace-/, 'agentchattr-');
        const value = localStorage.getItem(key);
        if (value != null) return value;
        const legacyValue = localStorage.getItem(legacyKey);
        if (legacyValue != null) localStorage.setItem(key, legacyValue);
        return legacyValue;
    };

    const key = 'coagentspace-theme';
    const system = matchMedia('(prefers-color-scheme: dark)');
    const saved = window.readCoAgentPreference(key);
    let preference = saved === 'dark' || saved === 'light' ? saved : 'system';

    function applyTheme() {
        document.documentElement.dataset.theme = preference === 'system'
            ? (system.matches ? 'dark' : 'light')
            : preference;
    }

    applyTheme();
    system.addEventListener('change', applyTheme);
    document.addEventListener('DOMContentLoaded', () => {
        const control = document.getElementById('setting-theme');
        control.value = preference;
        control.addEventListener('change', () => {
            preference = control.value;
            localStorage.setItem(key, preference);
            applyTheme();
        });
    });
})();
