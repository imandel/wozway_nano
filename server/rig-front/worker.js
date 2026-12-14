// Cloudflare front for the rig's public address (wozway.farlab.me). One address for the console and
// the phone whether or not a rig server exists:
//   - a server is running → every request (pages, API, control and LiveKit signalling WebSockets) is
//     forwarded to it through its proxied hostname (Cloudflare origin certificate, Full strict TLS);
//   - none is running     → pages show a status page that can start one; API/WebSockets get 503.
// Servers are created on Akamai/Linode from stock Ubuntu when needed (the first-boot script below
// downloads the current release bundle and runs deploy/rig-boot.sh) and deleted after use: billing
// stops only on deletion. Deleting first asks the server whether everything is in R2
// (/api/rig/drain); the scheduled handler stops a server idle for IDLE_STOP_MINUTES. Live video (UDP)
// goes straight to the server's address and never passes here.
//
// Secrets: RIG_KEY, LINODE_TOKEN, CF_DNS_TOKEN, ARCHIVE_TOKEN, ORIGIN_CERT, ORIGIN_KEY.
// Vars: RIG_REGIONS, PUBLIC_ORIGIN, ARCHIVE_URL, ZONE_ID, PLAN, IMAGE, FIREWALL_ID, SSH_PUBKEY,
// IDLE_STOP_MINUTES. Binding: RELEASES (R2 bucket wozway-releases).

const LINODE = 'https://api.linode.com/v4';
const CLOUDFLARE = 'https://api.cloudflare.com/client/v4';
/** Workers AI models WizBots may invoke via POST /_rig/ai (authenticated with RIG_KEY). */
const AI_MODELS = new Set(['@cf/cloudflare/clairic-flash', '@cf/cloudflare/clairic']);
/** Where a deleted server's hostname points: a documentation-only address nothing can answer on. */
export const PARKED_IP = '192.0.2.1';
const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

const enc = new TextEncoder();
async function sha(text) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function authorized(req, env) {
    const value = req.headers.get('authorization') ?? '';
    if (!env.RIG_KEY || value.length > 512) return false;
    const [a, b] = await Promise.all([sha(value), sha(`Bearer ${env.RIG_KEY}`)]);
    let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}
export function regions(env) {
    const parsed = typeof env.RIG_REGIONS === 'string' ? JSON.parse(env.RIG_REGIONS) : env.RIG_REGIONS;
    return Object.entries(parsed).map(([key, r]) => ({ key, ...r }));
}

async function api(base, token, path, init = {}) {
    const r = await fetch(base + path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'wozway-front/1', ...(init.headers ?? {}) } });
    if (!r.ok && r.status !== 404) {
        const detail = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
        throw new Error(`${new URL(base).hostname} ${init.method ?? 'GET'} ${path.split('?')[0]}: HTTP ${r.status} ${detail}`);
    }
    return r.status === 204 || r.status === 404 ? null : r.json();
}
const linode = (env, path, init) => api(LINODE, env.LINODE_TOKEN, path, init);
const cloudflare = (env, path, init) => api(CLOUDFLARE, env.CF_DNS_TOKEN, path, init);

/** Point a region's hostname at an address, proxied through Cloudflare (origin certificate, Full strict). */
export async function pointHost(env, host, ip) {
    const found = await cloudflare(env, `/zones/${env.ZONE_ID}/dns_records?type=A&name=${encodeURIComponent(host)}`);
    const record = found?.result?.[0];
    const body = JSON.stringify({ type: 'A', name: host, content: ip, proxied: true, ttl: 1, comment: 'Managed by wozway-front' });
    if (record) await cloudflare(env, `/zones/${env.ZONE_ID}/dns_records/${record.id}`, { method: 'PUT', body });
    else await cloudflare(env, `/zones/${env.ZONE_ID}/dns_records`, { method: 'POST', body });
}

// The running server, cached briefly per isolate so forwarding costs no provider call per request.
let cached = { at: 0, value: null };
export function resetCache() { cached = { at: 0, value: null }; }
export async function current(env, fresh = false) {
    if (!fresh && Date.now() - cached.at < 15_000) return cached.value;
    const list = await linode(env, '/linode/instances?page_size=100', { headers: { 'X-Filter': JSON.stringify({ tags: 'wozway' }) } });
    const known = regions(env);
    let value = null;
    for (const i of list?.data ?? []) {
        const region = known.find(r => r.label === i.label);
        if (region) { value = { region, instance: i }; break; }
    }
    cached = { at: Date.now(), value };
    return value;
}
async function healthy(host) {
    try { return (await fetch(`https://${host}/health`, { signal: AbortSignal.timeout(4000) })).ok; } catch { return false; }
}
export async function status(env, fresh = false) {
    const c = await current(env, fresh);
    if (!c) return { state: 'off' };
    const { region, instance: i } = c;
    const base = { region: region.key, name: region.name, host: region.host, createdAt: i.created };
    if (['shutting_down', 'deleting', 'offline', 'stopped'].includes(i.status)) return { ...base, state: 'stopping' };
    if (i.status !== 'running') return { ...base, state: 'creating' };
    if (!await healthy(region.host)) {
        // A first boot takes about 4 minutes; one still not answering after STALL_MINUTES has failed.
        const age = Date.now() - Date.parse(i.created.endsWith('Z') ? i.created : i.created + 'Z');
        return { ...base, state: age > Number(env.STALL_MINUTES ?? 12) * 60_000 ? 'stalled' : 'starting' };
    }
    return { ...base, state: 'running' };
}

/** First-boot script: secrets for this server, then the current release's deploy/rig-boot.sh. */
export function userData(env, region) {
    const quoted = v => { const s = String(v ?? ''); if (/['\n\r]/.test(s)) throw new Error('Unsafe value for first-boot configuration'); return `'${s}'`; };
    return `#!/bin/bash
set -euo pipefail
exec > >(tee -a /var/log/wozway-boot.log) 2>&1
umask 077
mkdir -p /etc/wozway-preview /etc/caddy
cat > /etc/wozway-preview/boot.env <<'WOZWAY_ENV'
RIG_HOST=${quoted(region.host)}
PUBLIC_ORIGIN=${quoted(env.PUBLIC_ORIGIN)}
RIG_KEY=${quoted(env.RIG_KEY)}
ARCHIVE_URL=${quoted(env.ARCHIVE_URL)}
ARCHIVE_TOKEN=${quoted(env.ARCHIVE_TOKEN)}
WOZWAY_ENV
echo '${btoa(env.ORIGIN_CERT)}' | base64 -d > /etc/caddy/origin.pem
echo '${btoa(env.ORIGIN_KEY)}' | base64 -d > /etc/caddy/origin.key
set -a; . /etc/wozway-preview/boot.env; set +a
for i in $(seq 1 60); do curl -fsS -H "Authorization: Bearer $RIG_KEY" "$PUBLIC_ORIGIN/_rig/release" -o /root/release.tar.gz && break; sleep 5; done
mkdir -p /srv/wozway-preview/server && tar -xzf /root/release.tar.gz -C /srv/wozway-preview/server
bash /srv/wozway-preview/server/deploy/rig-boot.sh
`;
}
function rootPassword() {
    const bytes = crypto.getRandomValues(new Uint8Array(30));
    return btoa(String.fromCharCode(...bytes)).replace(/[^A-Za-z0-9]/g, '') + 'Aa1!'; // never used: keys only
}

async function start(env, key) {
    const region = regions(env).find(r => r.key === key);
    if (!region) return json({ error: 'Unknown region' }, 400);
    const existing = await current(env, true);
    if (existing) return json({ error: 'A rig server already exists', ...(await status(env, true)) }, 409);
    if (!await env.RELEASES.head('server-current.tar.gz')) return json({ error: 'No server release uploaded (deploy/rig-release.sh)' }, 503);
    const created = await linode(env, '/linode/instances', { method: 'POST', body: JSON.stringify({
        region: region.region, type: env.PLAN, image: env.IMAGE, label: region.label, tags: ['wozway'], root_pass: rootPassword(),
        authorized_keys: [env.SSH_PUBKEY], firewall_id: Number(env.FIREWALL_ID), booted: true,
        metadata: { user_data: btoa(userData(env, region)) },
    }) });
    const ip = created?.ipv4?.[0];
    if (ip) await pointHost(env, region.host, ip);
    resetCache();
    return json({ started: true, ...(await status(env, true)) }, 202);
}

/** Delete only after the server confirms everything is in R2. `force` is for a server that cannot answer. */
export async function stop(env, { force = false } = {}) {
    const c = await current(env, true);
    if (!c) return { stopped: true, state: 'off' };
    let drain = null;
    try {
        const r = await fetch(`https://${c.region.host}/api/rig/drain`, { method: 'POST', headers: { Authorization: `Bearer ${env.RIG_KEY}` }, signal: AbortSignal.timeout(120_000) });
        if (r.ok) drain = await r.json();
    } catch { /* unreachable */ }
    if (!drain && !force) return { stopped: false, unreachable: true,
        reasons: ['The server is not answering, so it cannot confirm everything is in R2. Stopping anyway may lose the last minutes of logs and any unfinished live-view recording.'] };
    if (drain && !drain.ready) return { stopped: false, reasons: drain.reasons, notes: drain.notes };
    await linode(env, `/linode/instances/${c.instance.id}`, { method: 'DELETE' });
    await pointHost(env, c.region.host, PARKED_IP).catch(() => {});
    resetCache();
    return { stopped: true, state: 'off', forced: !drain };
}
// Whichever configured server answers /health, cached briefly; used only when the provider API cannot be asked.
let answeringCache = { at: 0, host: null };
async function answering(env) {
    if (Date.now() - answeringCache.at < 15_000) return answeringCache.host;
    let host = null;
    for (const r of regions(env)) if (await healthy(r.host)) { host = r.host; break; }
    answeringCache = { at: Date.now(), host };
    return host;
}
export function resetAnswering() { answeringCache = { at: 0, host: null }; }

async function forward(req, host) {
    const u = new URL(req.url);
    return fetch(new Request(`https://${host}${u.pathname}${u.search}`, req));
}
const wantsPage = req => req.method === 'GET' && (req.headers.get('accept') ?? '').includes('text/html') && req.headers.get('upgrade') !== 'websocket';

export default {
    async fetch(req, env) {
        const u = new URL(req.url);
        if (u.pathname === '/_rig' || u.pathname === '/_rig/') return page(env, 200);
        if (u.pathname.startsWith('/_rig/')) {
            if (!await authorized(req, env)) return json({ error: 'Rig key required' }, 401);
            try {
                if (u.pathname === '/_rig/release' && req.method === 'GET') {
                    // New servers download the current release at first boot (deploy/rig-boot.sh inside).
                    const object = await env.RELEASES.get('server-current.tar.gz');
                    if (!object) return json({ error: 'No release uploaded' }, 404);
                    return new Response(object.body, { headers: { 'Content-Type': 'application/gzip', 'Content-Length': String(object.size), 'Cache-Control': 'no-store' } });
                }
                if (u.pathname === '/_rig/status' && req.method === 'GET') return json({ ...(await status(env, true)), regions: regions(env).map(r => ({ key: r.key, name: r.name })) });
                if (u.pathname === '/_rig/start' && req.method === 'POST') return start(env, (await req.json().catch(() => ({}))).region ?? regions(env)[0]?.key);
                if (u.pathname === '/_rig/stop' && req.method === 'POST') {
                    const body = await req.json().catch(() => ({}));
                    const result = await stop(env, { force: body.force === 'delete-without-final-backup' });
                    return json(result, result.stopped ? 200 : 409);
                }
                if (u.pathname === '/_rig/lifecycle' && req.method === 'GET') {
                    const c = await current(env);
                    if (!c) return json({ state: 'off' });
                    const r = await fetch(`https://${c.region.host}/api/rig/lifecycle`, { headers: { Authorization: `Bearer ${env.RIG_KEY}` }, signal: AbortSignal.timeout(8000) });
                    return json(r.ok ? await r.json() : { error: `HTTP ${r.status}` }, r.ok ? 200 : 502);
                }
                if (u.pathname === '/_rig/ai' && req.method === 'POST') {
                    if (!env.AI) return json({ error: 'Workers AI binding not configured' }, 503);
                    const body = await req.json().catch(() => null);
                    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid JSON body' }, 400);
                    const model = typeof body.model === 'string' ? body.model : '@cf/cloudflare/clairic-flash';
                    if (!AI_MODELS.has(model)) return json({ error: 'Model not allowed' }, 400);
                    if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) return json({ error: 'fields object required' }, 400);
                    const payload = {
                        state: typeof body.state === 'string' ? body.state : '',
                        fields: body.fields,
                        ...(Array.isArray(body.images) ? { images: body.images } : {}),
                        ...(Array.isArray(body.documents) ? { documents: body.documents } : {}),
                        ...(typeof body.reference_date === 'string' ? { reference_date: body.reference_date } : {}),
                        ...(body.options && typeof body.options === 'object' ? { options: body.options } : {}),
                    };
                    const result = await env.AI.run(model, payload);
                    return json(result, 200);
                }
            } catch (e) { return json({ error: String(e?.message ?? e).slice(0, 300) }, 502); }
            return json({ error: 'Unknown rig route' }, 404);
        }
        let c = null, host = null;
        try { c = await current(env); host = c && c.instance.status === 'running' ? c.region.host : null; }
        catch { host = await answering(env); } // provider API unreachable: forwarding must not depend on it
        if (host) {
            try {
                const res = await forward(req, host);
                // While cloud-init installs Caddy/backend, Cloudflare returns 521–526 or 502–504: show the status page.
                const originDown = (res.status >= 502 && res.status <= 504) || (res.status >= 521 && res.status <= 526);
                if (!(wantsPage(req) && originDown)) return res;
            } catch { /* booting or unreachable */ }
        }
        if (wantsPage(req)) return page(env, 503);
        return json({ error: 'The rig server is not running. Start it at /_rig/.', state: c ? 'starting' : 'off' }, 503);
    },

    /** Stop a server nobody has used for IDLE_STOP_MINUTES, only once it confirms everything is in R2. */
    async scheduled(_event, env) {
        const c = await current(env, true).catch(() => null);
        if (!c || c.instance.status !== 'running') return;
        try {
            const r = await fetch(`https://${c.region.host}/api/rig/lifecycle`, { headers: { Authorization: `Bearer ${env.RIG_KEY}` }, signal: AbortSignal.timeout(8000) });
            if (!r.ok) return; // an unanswering server is never deleted automatically
            const life = await r.json();
            if (!(life.idleForMs >= Number(env.IDLE_STOP_MINUTES ?? 60) * 60_000) || life.activeSessions > 0) return;
            const result = await stop(env);
            console.log(result.stopped ? `Idle rig server stopped after ${Math.round(life.idleForMs / 60000)} min` : `Idle stop deferred: ${result.reasons?.join(' ')}`);
        } catch (e) { console.log(`Idle check failed: ${e?.message ?? e}`); }
    },
};

function page(env, statusCode) {
    const options = regions(env).map(r => `<option value="${r.key}">${r.name}</option>`).join('');
    return new Response(PAGE.replace('{{REGIONS}}', options), { status: statusCode, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WozWay rig server</title><style>
:root{color-scheme:light;--paper:#f0ecdf;--ink:#20271f;--muted:#596151;--line:#c4c7b9;--field:#fffdf6;--accent:#345333;--danger:#9d3027;font:15px/1.5 'Avenir Next','Trebuchet MS',sans-serif;background:var(--paper);color:var(--ink)}
body{margin:0;display:grid;place-items:start center;min-height:100vh}main{width:min(34rem,100% - 2rem);margin:12vh 0 4rem}
h1{font-size:22px;margin:0 0 4px}p{margin:6px 0}.muted{color:var(--muted)}#state{font-size:18px;font-weight:600;margin:18px 0 6px}
#state[data-state=running]{color:var(--accent)}#state[data-state=off]{color:var(--muted)}
form,.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:12px 0}input,select,button{font:inherit;border:1px solid var(--line);border-radius:3px;min-height:36px;padding:4px 10px;background:var(--field);color:var(--ink)}
input{flex:1;min-width:12rem}button{cursor:pointer;background:transparent}button.primary{background:var(--accent);border-color:var(--accent);color:var(--field);font-weight:600}
button:disabled{opacity:.45;cursor:not-allowed}a{color:inherit}#reasons{color:var(--danger)}#reasons:empty{display:none}ul{padding-left:1.2rem}
</style></head><body><main>
<h1>WozWay rig server</h1>
<p class="muted">The server exists only while you use it. Starting takes a few minutes; recordings and logs live in the archive either way.</p>
<form id="keyform" hidden><label for="key" class="muted">Rig key</label><input id="key" type="password" autocomplete="current-password" required><button class="primary">Save</button></form>
<div id="panel" hidden>
<p id="state" role="status" aria-live="polite">Checking…</p><p id="detail" class="muted"></p>
<div class="row"><select id="region" aria-label="Region">{{REGIONS}}</select><button id="start" class="primary">Start server</button><a id="open" href="/" hidden>Open console</a></div>
<div class="row"><button id="stop">Stop server</button><button id="force" hidden>Stop anyway</button><button id="change" type="button">Change key</button></div>
<div id="reasons"></div></div>
<script>
const KEY='wozway-rig-key',$=id=>document.getElementById(id);
const read=()=>{try{return localStorage.getItem(KEY)||sessionStorage.getItem(KEY)||''}catch{return ''}};
let key=new URLSearchParams(location.search).get('key')||read(),timer=null;
async function call(path,init={}){const r=await fetch('/_rig/'+path,{...init,headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'}});const v=await r.json().catch(()=>({}));if(r.status===401){showKey();throw new Error('key')}return {ok:r.ok,status:r.status,v}}
function showKey(){$('panel').hidden=true;$('keyform').hidden=false;$('key').focus()}
const words={off:'Off',creating:'Creating the server…',starting:'Starting services… (about 4 minutes)',running:'Running',stopping:'Stopping…',stalled:'Startup failed or is stuck'};
function paint(s){$('state').textContent=words[s.state]||s.state;$('state').dataset.state=s.state;
 $('detail').textContent=s.state==='off'?'No server exists. Nothing is billed.':(s.name?s.name+(s.createdAt?' · since '+new Date(s.createdAt).toLocaleTimeString():''):'');
 $('force').hidden=s.state!=='stalled';if(s.state==='stalled')reasons(['The server has not come up. Stop it (nothing has been recorded on it) and start again.']);
 $('start').disabled=s.state!=='off';$('region').disabled=s.state!=='off';$('stop').disabled=s.state==='off';$('open').hidden=s.state!=='running';
 if(s.region)$('region').value=s.region;if(s.state==='creating'||s.state==='starting'){clearTimeout(timer);timer=setTimeout(refresh,5000)}}
async function refresh(){try{const r=await call('status');paint(r.v);if(r.v.state==='running'&&!location.pathname.startsWith('/_rig'))location.reload()}catch{}}
function reasons(list){$('reasons').replaceChildren();if(!list?.length)return;const ul=document.createElement('ul');for(const t of list){const li=document.createElement('li');li.textContent=t;ul.append(li)}$('reasons').append(ul)}
$('keyform').onsubmit=e=>{e.preventDefault();key=$('key').value.trim();try{localStorage.setItem(KEY,key)}catch{}$('keyform').hidden=true;$('panel').hidden=false;refresh()};
$('change').onclick=showKey;
$('start').onclick=async()=>{reasons();$('start').disabled=true;const r=await call('start',{method:'POST',body:JSON.stringify({region:$('region').value})});if(!r.ok)reasons([r.v.error||'Could not start']);paint(r.v.state?r.v:{state:'creating'})};
async function stop(force){reasons();$('stop').disabled=true;$('state').textContent='Checking everything is in the archive…';
 const r=await call('stop',{method:'POST',body:JSON.stringify(force?{force:'delete-without-final-backup'}:{})});
 if(r.v.stopped){$('force').hidden=true;paint({state:'off'})}else{reasons(r.v.reasons);$('force').hidden=!r.v.unreachable;$('stop').disabled=false;refresh()}}
$('stop').onclick=()=>stop(false);
$('force').onclick=()=>{if(confirm('The server cannot confirm everything is archived. Delete it anyway?'))stop(true)};
if(key){$('panel').hidden=false;refresh()}else showKey();
</script></main></body></html>`;
