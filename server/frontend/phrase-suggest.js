export const HISTORY_LIMIT = 500;
export const RECENT_SHOWN = 30;
export const SUGGESTION_LIMIT = 6;
const MAX_CANDIDATES = 2000;

export const fold = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** `[tx] Thank you for waiting` gives that phrase the shortcut tx. Only the phrase is ever spoken. */
export function parsePhrase(line) {
    const value = String(line ?? '').trim();
    const m = /^\[([A-Za-z0-9][A-Za-z0-9._-]{0,11})\]\s*(.+)$/.exec(value);
    return m ? { alias: m[1], text: m[2].trim() } : { alias: null, text: value };
}
const boundary = ch => !ch || /[\s\-_/.,:;!?()"'’]/.test(ch);

/**
 * Subsequence match with prefix, word-start and run bonuses. Returns null when the query's
 * characters do not all appear in order, so an operator's literal text is never replaced by a guess.
 */
export function scoreMatch(query, candidate) {
    const q = fold(query), text = fold(candidate);
    if (!q) return 0;
    if (q.length > text.length) return null;
    let at = 0, score = 0, run = 0;
    for (const ch of q) {
        const found = text.indexOf(ch, at);
        if (found < 0) return null;
        score += found === at && run ? 6 : 0;
        if (boundary(text[found - 1])) score += 4;
        if (found === 0) score += 6;
        run = found === at ? run + 1 : 1;
        score += Math.max(0, 3 - (found - at) * 0.2);
        at = found + 1;
    }
    // Prefer short, fully-typed phrases over long ones that merely contain the letters.
    return score + (text.startsWith(q) ? 10 : 0) - Math.min(8, (text.length - q.length) * 0.05);
}
/** Recency and use count break ties; they never let a non-matching phrase into the list. */
export function rankPhrases(query, entries, { limit = SUGGESTION_LIMIT, now = Date.now() } = {}) {
    const seen = new Map();
    for (const entry of (entries || []).slice(0, MAX_CANDIDATES)) {
        const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
        if (!text || text.startsWith('#') || text.length > 2000) continue;
        const key = fold(text);
        const previous = seen.get(key);
        if (previous) {
            previous.sources.add(entry.source);
            previous.alias ??= entry.alias || null;
            previous.usedAt = Math.max(previous.usedAt, entry.usedAt || 0);
            previous.count = Math.max(previous.count, entry.count || 0);
        } else seen.set(key, { text, alias: entry.alias || null, sources: new Set([entry.source]), usedAt: entry.usedAt || 0, count: entry.count || 0 });
    }
    const scored = [];
    const typed = fold(query).trim();
    for (const item of seen.values()) {
        const alias = item.alias ? fold(item.alias) : null;
        // A shortcut is an exact instruction, so it outranks every fuzzy candidate.
        const shortcut = alias === typed ? 1000 : alias && typed && alias.startsWith(typed) ? 200 : 0;
        const match = shortcut ? shortcut : scoreMatch(query, item.text);
        if (match === null) continue;
        const hours = item.usedAt ? Math.max(0, (now - item.usedAt) / 3600000) : Infinity;
        const recency = Number.isFinite(hours) ? 6 / (1 + hours / 12) : 0;
        const frequency = Math.min(5, Math.log1p(item.count) * 2);
        scored.push({ text: item.text, alias: item.alias, sources: [...item.sources].filter(Boolean).sort(), score: match + recency + frequency });
    }
    return scored.sort((a, b) => b.score - a.score || a.text.length - b.text.length || a.text.localeCompare(b.text)).slice(0, Math.max(0, limit));
}
export const validHistory = value => Array.isArray(value) && value.length <= HISTORY_LIMIT &&
    value.every(e => e && typeof e.text === 'string' && e.text.length > 0 && e.text.length <= 2000 && Number.isFinite(e.usedAt) && Number.isInteger(e.count) && e.count > 0);
/** Everything spoken is kept up to the cap; the panel only shows the newest few. */
export function recordSpoken(history, text, now = Date.now()) {
    const value = String(text).trim();
    if (!value || value.length > 2000) return history;
    const previous = history.find(e => e.text === value);
    const rest = history.filter(e => e.text !== value);
    return [{ text: value, usedAt: now, count: (previous?.count || 0) + 1 }, ...rest].slice(0, HISTORY_LIMIT);
}
export const recentTexts = (history, limit = RECENT_SHOWN) => history.slice(0, limit).map(e => e.text);
export function suggestionEntries(phrases, history) {
    return [
        ...history.map(e => ({ text: e.text, source: 'spoken', usedAt: e.usedAt, count: e.count })),
        ...phrases.map(line => { const { alias, text } = parsePhrase(line); return { text, alias, source: 'saved', usedAt: 0, count: 0 }; }),
    ];
}
/** Arrow keys move through the list; -1 keeps the operator's own typed text selected. */
export function moveSelection(index, delta, length) {
    if (!length) return -1;
    const next = index + delta;
    if (next < -1) return length - 1;
    if (next >= length) return -1;
    return next;
}
