import { moveSelection, parsePhrase, rankPhrases, recentTexts, recordSpoken, suggestionEntries, validHistory } from './phrase-suggest.js';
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
    const storageKey = 'commonPhrases', historyKey = 'spokenPhraseHistory';
    let phrases = [], history = [], wasConnected = null, fileGeneration = 0, suggestions = [], selected = -1;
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
        history = recordSpoken(history, result.text);
        try { localStorage.setItem(historyKey, JSON.stringify(history)); } catch { /* This tab keeps the list; storage may be full or blocked. */ }
        el('chat-messages').replaceChildren(...recentTexts(history).map(t => phraseButton(t)));
        renderAvailability();
        return true;
    }
    function phraseButton(line) {
        const { alias, text } = parsePhrase(line);
        const button = document.createElement('button'); button.type = 'button'; button.className = 'action-button'; button.append(text);
        if (alias) { const tag = document.createElement('span'); tag.className = 'phrase-alias'; tag.textContent = alias; button.append(tag); }
        button.disabled = !connected(); button.onclick = () => speak(text, button); return button;
    }
    function renderPhrases() {
        const list = el('phrase-buttons'); list.replaceChildren(); let group = list;
        for (const phrase of phrases) {
            if (phrase.trim().startsWith('#')) {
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
    try { const saved = JSON.parse(localStorage.getItem(historyKey) || '[]'); if (validHistory(saved)) history = saved; }
    catch { /* Spoken history is a convenience; a damaged store never blocks speaking. */ }
    el('chat-messages').replaceChildren(...recentTexts(history).map(t => phraseButton(t)));

    const input = el('chat-input'), listbox = el('phrase-suggestions');
    function closeSuggestions() {
        suggestions = []; selected = -1;
        if (!listbox) return;
        listbox.replaceChildren(); listbox.hidden = true;
        input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant');
    }
    function renderSuggestions() {
        if (!listbox) return;
        const query = input.value.trim();
        suggestions = query ? rankPhrases(query, suggestionEntries(phrases, history)) : [];
        if (selected >= suggestions.length) selected = -1;
        listbox.replaceChildren(...suggestions.map((s, index) => {
            const option = document.createElement('button');
            option.type = 'button'; option.id = `phrase-suggestion-${index}`; option.className = 'phrase-suggestion';
            option.setAttribute('role', 'option'); option.setAttribute('aria-selected', String(index === selected));
            option.dataset.selected = String(index === selected);
            option.append(s.text);
            const source = document.createElement('span'); source.className = 'phrase-suggestion-source';
            source.textContent = s.alias ? s.alias : s.sources.includes('spoken') ? 'said before' : 'saved';
            option.append(source);
            // Pointer choice is a deliberate action, like the existing phrase buttons: speak it.
            option.onmousedown = event => event.preventDefault();
            option.onclick = () => { if (speak(s.text, option)) { input.value = ''; closeSuggestions(); input.focus(); } };
            return option;
        }));
        listbox.hidden = !suggestions.length;
        input.setAttribute('aria-expanded', String(!!suggestions.length));
        if (selected >= 0) input.setAttribute('aria-activedescendant', `phrase-suggestion-${selected}`);
        else input.removeAttribute('aria-activedescendant');
    }
    input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false'); if (listbox) input.setAttribute('aria-controls', listbox.id);
    el('speech-form').addEventListener('submit', event => {
        event.preventDefault();
        // Enter speaks the highlighted suggestion, otherwise exactly what was typed.
        const text = selected >= 0 && suggestions[selected] ? suggestions[selected].text : input.value;
        if (speak(text)) { input.value = ''; closeSuggestions(); input.focus(); }
    }, { signal: events.signal });
    input.addEventListener('input', () => { selected = -1; renderSuggestions(); }, { signal: events.signal });
    input.addEventListener('blur', () => closeSuggestions(), { signal: events.signal });
    input.addEventListener('keydown', event => {
        // Do not send mid-composition when an IME uses Enter to select a character.
        if (event.isComposing) { if (event.key === 'Enter') event.preventDefault(); return; }
        if (event.key === 'Escape' && suggestions.length) { event.preventDefault(); closeSuggestions(); return; }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            if (!suggestions.length) return;
            event.preventDefault(); selected = moveSelection(selected, event.key === 'ArrowDown' ? 1 : -1, suggestions.length); renderSuggestions();
            return;
        }
        // Tab completes into the field without speaking; the operator still confirms.
        if (event.key === 'Tab' && !event.shiftKey && suggestions.length) {
            const choice = suggestions[selected >= 0 ? selected : 0];
            if (choice && choice.text !== input.value) { event.preventDefault(); input.value = choice.text; selected = -1; renderSuggestions(); }
        }
    }, { signal: events.signal });
    el('apply-phrases').addEventListener('click', () => {
        const next = el('phrases-textarea').value.split('\n').map(s => s.trim()).filter(Boolean);
        if (!valid(next)) { el('phrases-status').textContent = 'Use at most 200 lines, each up to 2,000 characters.'; return; }
        phrases = next; renderPhrases(); renderSuggestions();
        try { localStorage.setItem(storageKey, JSON.stringify(phrases)); el('phrases-status').textContent = ''; el('phrases-details').open = false; }
        catch { el('phrases-status').textContent = 'Available in this tab, but browser storage is unavailable. Copy your phrases before closing.'; }
    }, { signal: events.signal });
    el('clear-history')?.addEventListener('click', () => {
        history = []; el('chat-messages').replaceChildren(); renderSuggestions();
        try { localStorage.removeItem(historyKey); el('phrases-status').textContent = 'Spoken history cleared. Saved phrases are unchanged.'; }
        catch { el('phrases-status').textContent = 'Cleared in this tab. Browser storage could not be updated.'; }
    }, { signal: events.signal });
    el('reset-phrases').addEventListener('click', () => {
        ++fileGeneration; phrases = []; el('phrases-textarea').value = ''; el('sayings').value = ''; renderPhrases(); renderSuggestions();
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
