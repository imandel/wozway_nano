import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const repo = join(import.meta.dir, '..');
const templates = join(import.meta.dir, 'deploy', 'livekit');

async function sources(dir: string, out: string[] = []): Promise<string[]> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', 'build', '.git', '.jj', '.gradle'].includes(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await sources(path, out);
        else if (/\.(ts|js|kt|java|py|xml|yaml|yml|conf|env|example)$/.test(entry.name)) out.push(path);
    }
    return out;
}

// The rig must work from a phone on any network, with only the WozWay app installed.
test('shipped code and templates assume no mesh VPN, private range or operator hostname', async () => {
    const files = [
        ...await sources(join(repo, 'server')),
        ...await sources(join(repo, 'android_app', 'wozway')),
        ...await sources(join(repo, 'android_app', 'camera')),
        ...await sources(join(repo, 'android_app', 'media')),
        ...await sources(join(repo, 'wizbots')),
    ];
    expect(files.length).toBeGreaterThan(40);
    const offenders: string[] = [];
    for (const file of files) {
        const text = await readFile(file, 'utf8');
        // Allowed: loopback, documentation examples (example.com / 203.0.113.x) and RFC1918 literals
        // used only to *reject* private targets.
        const problems = [
            /tailscale|tailnet|\.ts\.net/i,
            /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
        ].filter(pattern => pattern.test(text));
        if (problems.length) offenders.push(file.replace(repo + '/', ''));
    }
    // This scanner itself names the patterns it forbids.
    expect(offenders.filter(f => f !== 'server/deploy.test.ts')).toEqual([]);
});

test('deployment templates target a public origin with loopback-only services', async () => {
    const env = await readFile(join(templates, 'backend.example.env'), 'utf8');
    expect(env).toContain('WIZARD_SERVER_HOST=127.0.0.1');
    expect(env).toMatch(/WIZARD_PUBLIC_ORIGIN=https:\/\//);
    expect(env).toMatch(/LIVEKIT_URL=wss:\/\//);
    expect(env).toContain('LIVEKIT_API_URL=http://127.0.0.1:7880');
    for (const key of ['WIZARD_SHARED_SECRET', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'RECORDINGS_PATH',
        'MASTER_RECORDINGS_PATH', 'PREVIEW_RECORDINGS_PATH', 'EGRESS_OUTPUT_PATH']) expect(env).toContain(key);

    const livekit = await readFile(join(templates, 'livekit.example.yaml'), 'utf8');
    expect(livekit).toContain('bind_addresses: [127.0.0.1]');
    expect(livekit).toContain('use_external_ip: true');
    expect(livekit).toContain('http://127.0.0.1:3003/hooks/livekit');
    expect(await readFile(join(templates, 'redis.example.conf'), 'utf8')).toContain('bind 127.0.0.1');

    // Every secret stays a placeholder in the repository.
    for (const name of ['livekit.example.yaml', 'egress.example.yaml', 'redis.example.conf', 'backend.example.env']) {
        expect(await readFile(join(templates, name), 'utf8')).toMatch(/REPLACE_/);
    }
});

test('the Caddy template proxies the console and denies removed media paths', async () => {
    const caddy = await readFile(join(templates, 'Caddyfile.example'), 'utf8');
    expect(caddy).toContain('reverse_proxy 127.0.0.1:3003');
    expect(caddy).toContain('reverse_proxy 127.0.0.1:7880');
    expect(caddy).toMatch(/@private path[^\n]*\/recordings/);
    expect(caddy).toMatch(/@private path[^\n]*\/\*\/whip/);
    expect(caddy).not.toContain('/playback');

    const guide = await readFile(join(repo, 'docs', 'deploy', 'droplet.md'), 'utf8');
    for (const step of ['ports:50000-50100', 'WIZARD_PUBLIC_ORIGIN', 'sslip.io', 'LIVEKIT_CONFIG',
        'wozway-preview-backend', 'caddy validate', 'route {']) expect(guide).toContain(step);
    expect(guide).toMatch(/no VPN/i);
    // Host and Egress container paths differ; permissions alone cannot fix a host path sent to Egress.
    expect(guide).toMatch(/^EGRESS_OUTPUT_PATH=\/out$/m);
    expect(guide).toMatch(/apt-get install[^\n]*ffmpeg/);
    // The two failures that cost time on the real deployment are recorded, so they are not repeated.
    expect(guide).toContain("Permission denied");            // root-only bind mounts vs image entrypoints
    expect(guide).toMatch(/route.*block is the fix/);          // handle ordering vs LiveKit signalling
    // Verification is a media-path join, not a port check.
    expect(guide).toMatch(/iceConnectionState: connected/);
});
