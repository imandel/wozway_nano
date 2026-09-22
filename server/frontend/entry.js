import { consoleMode, consoleModeURL } from './console-mode.js';

const narrow = matchMedia('(max-width: 700px), (max-width: 1000px) and (pointer: coarse)').matches;
const remote = consoleMode(location.search, narrow) === 'remote';
document.documentElement.classList.toggle('remote-console', remote);
const link = document.getElementById('console-mode-link');
link.textContent = remote ? 'Open full console' : 'Open quick remote';
const updateModeLink = () => { link.href = consoleModeURL(location.href, remote ? 'console' : 'remote'); };
updateModeLink();
document.getElementById('rig-key-form').addEventListener('submit', () => queueMicrotask(updateModeLink));
try {
    await (remote ? import('./remote.js') : import('./main.js'));
} catch {
    document.getElementById('camera-ops-error').textContent = 'Console could not load. Reload to reconnect; camera recording is independent.';
}
