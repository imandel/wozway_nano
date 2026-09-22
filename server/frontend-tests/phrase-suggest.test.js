import { expect, test } from 'bun:test';
import { HISTORY_LIMIT, moveSelection, parsePhrase, rankPhrases, recentTexts, recordSpoken, scoreMatch, suggestionEntries, validHistory } from '../frontend/phrase-suggest.js';

const saved = ['Please stay behind the vehicle', 'Thank you for waiting', 'I am recording this session', '# Safety', 'Stop, please'];
test('fuzzy matching accepts abbreviations and gaps but never a non-subsequence', () => {
    expect(scoreMatch('psb', 'Please stay behind the vehicle')).toBeGreaterThan(0);
    expect(scoreMatch('thank', 'Thank you for waiting')).toBeGreaterThan(0);
    expect(scoreMatch('zebra', 'Thank you for waiting')).toBeNull();
    expect(scoreMatch('waitingg', 'Thank you for waiting')).toBeNull();
    // Accents and case fold; an empty query matches everything equally.
    expect(scoreMatch('recu', 'Reçu et compris')).toBeGreaterThan(0);
    expect(scoreMatch('', 'anything')).toBe(0);
});
test('a typed prefix outranks a merely-contained match, and headings never appear', () => {
    const ranked = rankPhrases('stop', suggestionEntries(saved, []));
    expect(ranked[0].text).toBe('Stop, please');
    expect(ranked.some(r => r.text.startsWith('#'))).toBe(false);
});
test('recent and frequent spoken phrases are preferred, labeled, and deduplicated against saved', () => {
    const now = Date.parse('2026-09-21T18:00:00Z');
    const history = [
        { text: 'Thank you for waiting', usedAt: now - 60_000, count: 9 },
        { text: 'Thank you for your patience', usedAt: now - 30 * 86400_000, count: 1 },
    ];
    const ranked = rankPhrases('thank', suggestionEntries(saved, history), { now });
    expect(ranked[0].text).toBe('Thank you for waiting');
    expect(ranked[0].sources).toEqual(['saved', 'spoken']);
    expect(ranked.filter(r => r.text === 'Thank you for waiting')).toHaveLength(1);
    expect(ranked.map(r => r.text)).toContain('Thank you for your patience');
    expect(rankPhrases('thank', suggestionEntries(saved, history), { now }).length).toBeLessThanOrEqual(6);
});
test('history keeps far more than it shows, counts repeats, and stays bounded and valid', () => {
    let history = [];
    for (let i = 0; i < HISTORY_LIMIT + 40; i++) history = recordSpoken(history, `phrase ${i}`, 1000 + i);
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(recentTexts(history)).toHaveLength(30);
    expect(recentTexts(history)[0]).toBe(`phrase ${HISTORY_LIMIT + 39}`);
    history = recordSpoken(history, 'phrase 1000', 2000);
    history = recordSpoken(history, 'phrase 1000', 3000);
    expect(history[0]).toEqual({ text: 'phrase 1000', usedAt: 3000, count: 2 });
    expect(history.filter(e => e.text === 'phrase 1000')).toHaveLength(1);
    expect(validHistory(history)).toBe(true);
    expect(recordSpoken(history, '   ', 4000)).toBe(history);
    expect(recordSpoken(history, 'x'.repeat(2001), 4000)).toBe(history);
    for (const bad of [[{ text: '', usedAt: 1, count: 1 }], [{ text: 'a', usedAt: 'x', count: 1 }], [{ text: 'a', usedAt: 1, count: 0 }], 'nope']) expect(validHistory(bad)).toBe(false);
});
test('a bracket shortcut beats every fuzzy match and is never spoken itself', () => {
    const phrases = ['[tx] Thank you for waiting', '[stop] Please stop where you are', 'Taxi pickup is on the far side'];
    expect(parsePhrase('[tx] Thank you for waiting')).toEqual({ alias: 'tx', text: 'Thank you for waiting' });
    expect(parsePhrase('Speed = 20 here')).toEqual({ alias: null, text: 'Speed = 20 here' });
    expect(parsePhrase('[not a shortcut] text').alias).toBeNull();
    const entries = suggestionEntries(phrases, []);
    const exact = rankPhrases('tx', entries);
    expect(exact[0].text).toBe('Thank you for waiting');
    expect(exact[0].alias).toBe('tx');
    expect(exact.map(r => r.text)).toContain('Taxi pickup is on the far side');
    // Typing toward a shortcut keeps it on top; unrelated shortcuts stay out.
    expect(rankPhrases('st', entries)[0].text).toBe('Please stop where you are');
    expect(rankPhrases('TX', entries)[0].text).toBe('Thank you for waiting');
    expect(rankPhrases('zz', entries)).toEqual([]);
});
test('arrow selection wraps through the operator\u2019s own text instead of skipping it', () => {
    expect(moveSelection(-1, 1, 3)).toBe(0);
    expect(moveSelection(2, 1, 3)).toBe(-1);
    expect(moveSelection(-1, -1, 3)).toBe(2);
    expect(moveSelection(0, -1, 3)).toBe(-1);
    expect(moveSelection(-1, 1, 0)).toBe(-1);
});
test('ranking stays responsive with a full phrase list and history', () => {
    const phrases = Array.from({ length: 200 }, (_, i) => `Saved operator phrase number ${i}`);
    const history = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({ text: `Spoken phrase variant ${i}`, usedAt: i, count: 1 }));
    const entries = suggestionEntries(phrases, history);
    const started = performance.now();
    for (const query of ['s', 'sp', 'spo', 'spok', 'phrase 12']) expect(rankPhrases(query, entries).length).toBeLessThanOrEqual(6);
    expect(performance.now() - started).toBeLessThan(150);
});
