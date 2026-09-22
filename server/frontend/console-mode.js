/** Choose once at page load; rotating a phone must never replace a running viewer. */
export function consoleMode(search, narrow) {
    const requested = new URLSearchParams(search).get('view');
    if (requested === 'remote' || requested === 'console') return requested;
    return narrow ? 'remote' : 'console';
}

export function consoleModeURL(href, mode) {
    const url = new URL(href);
    url.searchParams.set('view', mode);
    url.hash = '';
    return url.href;
}
