// A successful WebSocket send is not a phone TTS acknowledgement or proof of hearing.
export function sendSpeech(value, connected, send) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > 2000) return { ok: false, message: 'Enter a message of 1–2,000 characters.' };
    if (!connected) return { ok: false, message: 'Phone disconnected. Your message has not been sent.' };
    try { if (send('speak', { text })) return { ok: true, text, message: 'Sent · unconfirmed' }; } catch { /* Preserve draft on transport failure. */ }
    return { ok: false, message: 'Control connection lost. Your message has not been sent.' };
}

export function createSpeechPanel(root, send, connected, settingsRoot = root) {
    const el = id => root.querySelector(`#${id}`) || settingsRoot.querySelector(`#${id}`), events = new AbortController(), flashes = new Set();
    const storageKey = 'commonPhrases';
    let phrases = [], history = [], wasConnected = null, fileGeneration = 0;
    const message = (text, error = false) => { el('speech-status').textContent = text; el('speech-status').dataset.error = String(error); };
    function renderAvailability() {
        const online = connected();
        el('speak-submit').disabled = !online;
        root.querySelectorAll('.action-button').forEach(button => { button.disabled = !online; });
        if (online !== wasConnected) { wasConnected = online; message(online ? '' : 'Offline'); }
    }
    function speak(text, button) {
        const result = sendSpeech(text, connected(), send); message(result.message, !result.ok);
        if (!result.ok) return false;
        if (button) { button.classList.add('clicked'); const timer = setTimeout(() => { button.classList.remove('clicked'); flashes.delete(timer); }, 500); flashes.add(timer); }
        history = [result.text, ...history.filter(t => t !== result.text)].slice(0, 30);
        el('chat-messages').replaceChildren(...history.map(t => phraseButton(t)));
        renderAvailability();
        return true;
    }
    function phraseButton(text) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'action-button'; button.textContent = text;
        button.disabled = !connected(); button.onclick = () => speak(text, button); return button;
    }
    function renderPhrases() {
        const list = el('phrase-buttons'); list.replaceChildren(); let group = list;
        for (const phrase of phrases) {
            if (phrase.startsWith('#')) {
                const details = document.createElement('details'), summary = document.createElement('summary');
                details.className = 'phrase-section'; details.open = true; summary.textContent = phrase.replace(/^#+\s*/, '');
                group = document.createElement('div'); group.className = 'button-list'; details.append(summary, group); list.append(details);
            } else group.append(phraseButton(phrase));
        }
        el('phrases-empty').hidden = phrases.some(p => !p.startsWith('#'));
    }
    const valid = value => Array.isArray(value) && value.length <= 200 && value.every(p => typeof p === 'string' && p.length > 0 && p.length <= 2000);
    try { const saved = JSON.parse(localStorage.getItem(storageKey) || '[]'); if (valid(saved)) phrases = saved; else el('phrases-status').textContent = 'Saved phrases exceed the supported limits. Edit and save up to 200 phrases.'; }
    catch { el('phrases-status').textContent = 'Saved phrases could not be loaded. You can still enter messages.'; }
    el('phrases-textarea').value = phrases.join('\n'); renderPhrases(); renderAvailability();
    el('speech-form').addEventListener('submit', event => {
        event.preventDefault(); const input = el('chat-input');
        if (speak(input.value)) { input.value = ''; input.focus(); }
    }, { signal: events.signal });
    // Do not send mid-composition when an IME uses Enter to select a character.
    el('chat-input').addEventListener('keydown', event => { if (event.key === 'Enter' && event.isComposing) event.preventDefault(); }, { signal: events.signal });
    el('apply-phrases').addEventListener('click', () => {
        const next = el('phrases-textarea').value.split('\n').map(s => s.trim()).filter(Boolean);
        if (!valid(next)) { el('phrases-status').textContent = 'Use at most 200 lines, each up to 2,000 characters.'; return; }
        phrases = next; renderPhrases();
        try { localStorage.setItem(storageKey, JSON.stringify(phrases)); el('phrases-status').textContent = ''; el('phrases-details').open = false; }
        catch { el('phrases-status').textContent = 'Available in this tab, but browser storage is unavailable. Copy your phrases before closing.'; }
    }, { signal: events.signal });
    el('reset-phrases').addEventListener('click', () => {
        ++fileGeneration; phrases = []; el('phrases-textarea').value = ''; el('sayings').value = ''; renderPhrases();
        try { localStorage.removeItem(storageKey); el('phrases-status').textContent = 'Phrases cleared.'; }
        catch { el('phrases-status').textContent = 'Cleared in this tab. Browser storage could not be updated.'; }
    }, { signal: events.signal });
    el('sayings').addEventListener('change', async event => {
        const file = event.target.files[0], current = ++fileGeneration; if (!file) return;
        if (file.size > 512 * 1024) { el('phrases-status').textContent = 'Choose a text file smaller than 512 KiB.'; return; }
        try { const text = await file.text(); if (current === fileGeneration) { el('phrases-textarea').value = text; el('phrases-status').textContent = 'Review the imported phrases, then save.'; } }
        catch { if (current === fileGeneration) el('phrases-status').textContent = 'Could not read the file. Try another text file.'; }
    }, { signal: events.signal });
    return { render: renderAvailability, dispose() { ++fileGeneration; events.abort(); flashes.forEach(clearTimeout); } };
}
