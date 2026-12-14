import { test, expect, beforeEach, afterEach } from 'bun:test';
import worker, { resetCache, resetAnswering, userData, PARKED_IP } from './rig-front/worker.js';

const releases = new Map<string, Uint8Array>([['server-current.tar.gz', new TextEncoder().encode('bundle')]]);
const env: any = {
    RIG_KEY: 'rig-key', LINODE_TOKEN: 'linode-token', CF_DNS_TOKEN: 'dns-token', ARCHIVE_TOKEN: 'archive-token',
    ORIGIN_CERT: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n', ORIGIN_KEY: '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n',
    PUBLIC_ORIGIN: 'https://wozway.example', ARCHIVE_URL: 'https://archive.example', ZONE_ID: 'zone-1',
    PLAN: 'g6-standard-4', IMAGE: 'linode/ubuntu24.04', FIREWALL_ID: '42', SSH_PUBKEY: 'ssh-ed25519 AAAA operator', IDLE_STOP_MINUTES: '60',
    RIG_REGIONS: { us: { name: 'US East · Newark', label: 'wozway-rig-us', host: 'rig.example', region: 'us-east' },
        jp: { name: 'Japan · Tokyo', label: 'wozway-rig-jp', host: 'rig-jp.example', region: 'jp-tyo-3' } },
    RELEASES: { head: async (k: string) => releases.has(k) ? { size: releases.get(k)!.length } : null,
        get: async (k: string) => releases.has(k) ? { body: new Blob([releases.get(k)!]).stream(), size: releases.get(k)!.length } : null },
};
const real = globalThis.fetch;
let world: { instances: any[]; dns: Map<string, string>; calls: { method: string; url: string; body?: any; auth?: string | null; filter?: string | null }[];
    health: boolean; drain: any; lifecycle: any; originStatus: number; down: boolean };
beforeEach(() => {
    resetCache(); resetAnswering();
    world = { instances: [], dns: new Map([['rig.example', '203.0.113.9']]), calls: [], health: true, drain: { ready: true, reasons: [] },
        lifecycle: { idleForMs: 0, activeSessions: 0 }, originStatus: 200, down: false };
    globalThis.fetch = (async (input: any, init: any = {}) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const u = new URL(req.url), method = req.method;
        const body: any = ['POST', 'PUT'].includes(method) && /api\.(linode|cloudflare)\.com/.test(u.hostname) ? await req.json() : undefined;
        world.calls.push({ method, url: req.url, body, auth: req.headers.get('authorization'), filter: req.headers.get('x-filter') });
        if (u.hostname === 'api.linode.com') {
            expect(req.headers.get('authorization')).toBe('Bearer linode-token');
            if (method === 'GET' && u.pathname === '/v4/linode/instances') return Response.json({ data: world.instances });
            if (method === 'POST' && u.pathname === '/v4/linode/instances') {
                const i = { id: 7, label: body.label, region: body.region, status: 'provisioning', ipv4: ['198.51.100.7'], created: '2026-11-28T18:00:00' };
                world.instances.push(i); return Response.json(i);
            }
            if (method === 'DELETE') { world.instances = world.instances.filter(i => !u.pathname.endsWith(`/${i.id}`)); return Response.json({}); }
        }
        if (u.hostname === 'api.cloudflare.com') {
            expect(req.headers.get('authorization')).toBe('Bearer dns-token');
            const name = u.searchParams.get('name');
            if (method === 'GET') return Response.json({ result: world.dns.has(name!) ? [{ id: `rec-${name}`, name, content: world.dns.get(name!) }] : [] });
            world.dns.set(body.name, body.content); return Response.json({ success: true, result: {} });
        }
        if (world.down) throw new TypeError('connect ECONNREFUSED');
        if (u.pathname === '/health') return new Response('ok', { status: world.health ? 200 : 502 });
        if (u.pathname === '/api/rig/drain') return Response.json(world.drain);
        if (u.pathname === '/api/rig/lifecycle') return Response.json(world.lifecycle);
        return new Response(`origin ${method} ${u.pathname}${u.search}`, { status: world.originStatus });
    }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = real; });
const running = (label = 'wozway-rig-us') => world.instances.push({ id: 7, label, region: 'us-east', status: 'running', ipv4: ['198.51.100.7'], created: '2026-11-28T18:00:00' });
const call = (path: string, init: RequestInit & { key?: string | null } = {}) => worker.fetch(new Request(`https://wozway.example${path}`, {
    ...init, headers: { ...(init.key === null ? {} : { Authorization: `Bearer ${init.key ?? 'rig-key'}` }), ...(init.headers as any) } }), env);
const page = { headers: { Accept: 'text/html' } };

test('with no server: pages show the start page, API and sockets get 503, nothing is forwarded', async () => {
    const home = await call('/?view=console', { ...page, key: null });
    expect(home.status).toBe(503); expect(await home.text()).toContain('WozWay rig server');
    expect((await call('/api/library')).status).toBe(503);
    expect((await call('/', { headers: { Upgrade: 'websocket' } })).status).toBe(503);
    expect(world.calls.every(c => c.url.startsWith('https://api.linode.com/') || c.url.endsWith('/health'))).toBe(true);
});

test('rig routes need the rig key; status reports off and the configured regions; servers are found by tag', async () => {
    expect((await call('/_rig/status', { key: null })).status).toBe(401);
    expect((await call('/_rig/status', { key: 'wrong' })).status).toBe(401);
    const s: any = await (await call('/_rig/status')).json();
    expect(s).toMatchObject({ state: 'off', regions: [{ key: 'us', name: 'US East · Newark' }, { key: 'jp', name: 'Japan · Tokyo' }] });
    expect(JSON.parse(world.calls.find(c => c.url.includes('/linode/instances'))!.filter!)).toEqual({ tags: 'wozway' });
});

test('start creates one server from stock Ubuntu with the first-boot script, then points its hostname at it', async () => {
    const r = await call('/_rig/start', { method: 'POST', body: JSON.stringify({ region: 'jp' }) });
    expect(r.status).toBe(202);
    const created = world.calls.find(c => c.method === 'POST' && c.url.endsWith('/v4/linode/instances'))!.body;
    expect(created).toMatchObject({ region: 'jp-tyo-3', type: 'g6-standard-4', image: 'linode/ubuntu24.04', label: 'wozway-rig-jp', tags: ['wozway'],
        authorized_keys: ['ssh-ed25519 AAAA operator'], firewall_id: 42, booted: true });
    expect(created.root_pass.length).toBeGreaterThan(30);
    const script = atob(created.metadata.user_data);
    expect(script).toContain("RIG_HOST='rig-jp.example'"); expect(script).toContain("RIG_KEY='rig-key'"); expect(script).toContain("ARCHIVE_TOKEN='archive-token'");
    expect(script).toContain('/_rig/release'); expect(script).toContain('deploy/rig-boot.sh');
    expect(atob(script.match(/echo '([^']+)' \| base64 -d > \/etc\/caddy\/origin.key/)![1]!)).toBe(env.ORIGIN_KEY);
    expect(world.dns.get('rig-jp.example')).toBe('198.51.100.7');
    const dnsWrite = world.calls.find(c => c.url.includes('/dns_records') && c.method === 'POST')!.body;
    expect(dnsWrite).toMatchObject({ type: 'A', proxied: true, content: '198.51.100.7' });
    expect(((await r.json()) as any).state).toBe('creating');
    expect((await call('/_rig/start', { method: 'POST', body: JSON.stringify({ region: 'us' }) })).status).toBe(409);
    expect((await call('/_rig/start', { method: 'POST', body: JSON.stringify({ region: 'mars' }) })).status).toBe(400);
});

test('no start without an uploaded release; the release is served only with the rig key', async () => {
    releases.delete('server-current.tar.gz');
    expect((await call('/_rig/start', { method: 'POST' })).status).toBe(503);
    expect(world.instances).toHaveLength(0);
    releases.set('server-current.tar.gz', new TextEncoder().encode('bundle'));
    expect((await call('/_rig/release', { key: null })).status).toBe(401);
    expect(await (await call('/_rig/release')).text()).toBe('bundle');
});

test('first-boot configuration refuses values that could break out of their quoting', () => {
    expect(() => userData({ ...env, RIG_KEY: "it's" }, env.RIG_REGIONS.us)).toThrow();
    expect(() => userData({ ...env, ARCHIVE_TOKEN: 'a\nb' }, env.RIG_REGIONS.us)).toThrow();
});

test('a running server receives every request unchanged, including the console page and its WebSocket', async () => {
    running('wozway-rig-jp');
    const r = await call('/api/library?limit=5', { method: 'GET', headers: { 'X-Test': '1' } });
    expect(await r.text()).toBe('origin GET /api/library?limit=5');
    const forwarded = world.calls.at(-1)!;
    expect(forwarded.url).toBe('https://rig-jp.example/api/library?limit=5'); expect(forwarded.auth).toBe('Bearer rig-key');
    expect(await (await call('/?view=console', page)).text()).toBe('origin GET /?view=console');
    world.originStatus = 502; // booting: Caddy up, backend not yet
    expect(await (await call('/', page)).text()).toContain('WozWay rig server');
    world.down = true;
    expect((await call('/api/x')).status).toBe(503);
});

test('stop deletes only after the server confirms everything is archived, then parks the hostname', async () => {
    running(); world.dns.set('rig.example', '198.51.100.7');
    world.drain = { ready: false, reasons: ['A session is running. End it first.'] };
    let r = await call('/_rig/stop', { method: 'POST' });
    expect(r.status).toBe(409); expect(((await r.json()) as any).reasons).toEqual(['A session is running. End it first.']);
    expect(world.instances).toHaveLength(1);
    expect(world.calls.find(c => c.url.endsWith('/api/rig/drain'))!.auth).toBe('Bearer rig-key');
    world.drain = { ready: true, reasons: [] };
    r = await call('/_rig/stop', { method: 'POST' });
    expect(r.status).toBe(200); expect(world.instances).toHaveLength(0);
    expect(world.dns.get('rig.example')).toBe(PARKED_IP);
});

test('an unanswering server is deleted only with explicit force', async () => {
    running(); world.down = true;
    let r: any = await (await call('/_rig/stop', { method: 'POST' })).json();
    expect(r).toMatchObject({ stopped: false, unreachable: true }); expect(world.instances).toHaveLength(1);
    r = await (await call('/_rig/stop', { method: 'POST', body: JSON.stringify({ force: 'yes' }) })).json();
    expect(r.stopped).toBe(false);
    r = await (await call('/_rig/stop', { method: 'POST', body: JSON.stringify({ force: 'delete-without-final-backup' }) })).json();
    expect(r).toMatchObject({ stopped: true, forced: true }); expect(world.instances).toHaveLength(0);
});

test('the idle stop needs an answering server, idle time past the limit, no session, and a confirmed drain', async () => {
    running();
    world.lifecycle = { idleForMs: 59 * 60_000, activeSessions: 0 };
    await worker.scheduled({} as any, env); expect(world.instances).toHaveLength(1);
    world.lifecycle = { idleForMs: 3 * 3600_000, activeSessions: 0 }; world.drain = { ready: false, reasons: ['1 log not yet backed up'] };
    await worker.scheduled({} as any, env); expect(world.instances).toHaveLength(1);
    world.down = true;
    await worker.scheduled({} as any, env); expect(world.instances).toHaveLength(1);
    world.down = false; world.drain = { ready: true, reasons: [] };
    await worker.scheduled({} as any, env); expect(world.instances).toHaveLength(0);
});

test('if the provider API cannot be reached, traffic still goes to whichever server answers', async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith('https://api.linode.com/')) return new Response('<html>503</html>', { status: 503 });
        return inner(input, init);
    }) as typeof fetch;
    const r = await call('/api/library');
    expect(await r.text()).toBe('origin GET /api/library');
    expect(world.calls.at(-1)!.url).toBe('https://rig.example/api/library');
});

test('a server that never comes up is reported as stalled, not starting forever', async () => {
    world.instances.push({ id: 7, label: 'wozway-rig-us', region: 'us-east', status: 'running', ipv4: ['198.51.100.7'],
        created: new Date(Date.now() - 20 * 60_000).toISOString().slice(0, 19) });
    world.health = false;
    expect(((await (await call('/_rig/status')).json()) as any).state).toBe('stalled');
    world.instances[0].created = new Date(Date.now() - 2 * 60_000).toISOString().slice(0, 19); resetCache();
    expect(((await (await call('/_rig/status')).json()) as any).state).toBe('starting');
    // Cloudflare returns 521 while Caddy is not yet listening on a booting server: show our status page, not a 521.
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
        const u = input instanceof Request ? input.url : String(input);
        if (u.startsWith('https://rig.example/')) return new Response('CF 521', { status: 521 });
        return inner(input, init);
    }) as typeof fetch;
    const page = await call('/', { headers: { Accept: 'text/html' } });
    expect(page.status).toBe(503); expect(await page.text()).toContain('WozWay rig server');
});

test('/_rig/ai requires rig auth, allowlists Clairic models and forwards to the AI binding', async () => {
    const seen: any[] = [];
    const aiEnv = { ...env, AI: { run: async (model: string, payload: any) => { seen.push({ model, payload }); return { model: 'clairic-flash', answers: { people: { type: 'number', value: 4 } } }; } } };
    const req = (path: string, body: any, auth = true) => worker.fetch(new Request(`https://rig.example${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer rig-key' } : {}) }, body: JSON.stringify(body),
    }), aiEnv);
    expect((await req('/_rig/ai', { fields: { a: { type: 'boolean' } } }, false)).status).toBe(401);
    expect((await req('/_rig/ai', { model: '@cf/meta/llama-3', fields: { a: { type: 'boolean' } } })).status).toBe(400);
    expect((await req('/_rig/ai', { model: '@cf/cloudflare/clairic-flash' })).status).toBe(400);
    const ok = await req('/_rig/ai', { model: '@cf/cloudflare/clairic-flash', state: 'room', images: ['data:image/jpeg;base64,AA=='], fields: { people: { type: 'number' } } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ model: 'clairic-flash', answers: { people: { value: 4 } } });
    expect(seen).toHaveLength(1); expect(seen[0].model).toBe('@cf/cloudflare/clairic-flash');
});
