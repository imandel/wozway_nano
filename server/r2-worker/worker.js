import { browserUploads } from './browser-uploads.js';
// Private R2 gateway. Browser imports have separate scoped authorization and namespacing.
const PART = 8 * 1024 * 1024;
const hex = bytes => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
const json = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
// masters/previews: recordings. logs/state: the server's own session logs and records (see r2-backup.ts).
export function safeKey(key) {
    return typeof key === 'string' && key.length <= 400 && /^wozway\/(masters|previews|logs|state)\/[A-Za-z0-9_./-]+$/.test(key) &&
        key.split('/').every(p => p && p !== '.' && p !== '..');
}
// A listing exists only for restore: the archive writer may enumerate, rig-key readers may not.
export function safePrefix(prefix) {
    return typeof prefix === 'string' && prefix.length <= 400 && /^wozway\/(masters|previews|logs|state)\/[A-Za-z0-9_./-]*$/.test(prefix) &&
        !prefix.split('/').some(p => p === '.' || p === '..');
}
async function matches(value, secret) {
    if (!secret || !value || value.length > 512) return false;
    const a = await sha(new TextEncoder().encode(value)), b = await sha(new TextEncoder().encode(`Bearer ${secret}`));
    let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i); return diff === 0;
}
export function byteRange(value, size) {
    if (!value) return { offset: 0, length: size, partial: false };
    const m = /^bytes=(\d*)-(\d*)$/.exec(value);
    if (!m || !m[1] && !m[2]) return null;
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) return null;
    return { offset: start, length: end - start + 1, partial: true };
}
async function bounded(req, limit) {
    if (Number(req.headers.get('content-length')) > limit) throw new Error('body');
    const reader = req.body?.getReader(); if (!reader) return new Uint8Array();
    const parts = []; let size = 0;
    try { while (true) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > limit) throw new Error('body'); parts.push(value); } }
    catch(e) { await reader.cancel(); throw e; }
    const out = new Uint8Array(size); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out;
}
export default {
    async fetch(req, env) {
        const u = new URL(req.url), read = ['GET', 'HEAD'].includes(req.method);
        if (u.pathname.startsWith('/browser/')) return browserUploads(req, env, await matches(req.headers.get('authorization'), env.RIG_KEY));
        const writer = await matches(req.headers.get('authorization'), env.ARCHIVE_TOKEN);
        if (!writer && !(read && await matches(req.headers.get('authorization'), env.RIG_KEY))) return json({error:'Unauthorized'},401);
        if (u.pathname === '/v1/list') {
            if (!writer) return json({error:'Forbidden'},403);
            if (req.method !== 'GET') return json({error:'Method not allowed'},405);
            const prefix = u.searchParams.get('prefix'), cursor = u.searchParams.get('cursor') || undefined;
            if (!safePrefix(prefix) || cursor?.length > 2048) return json({error:'Invalid prefix'},400);
            try {
                const page = await env.RECORDINGS.list({ prefix, cursor, limit: 1000, include: ['customMetadata'] });
                return json({ objects: page.objects.map(o => ({ key: o.key, size: o.size, sha256: o.customMetadata?.sha256 ?? null })),
                    cursor: page.truncated ? page.cursor : null });
            } catch { return json({error:'Listing failed; retry'},502); }
        }
        const route = /^\/v1\/(objects|uploads)\/(.+)$/.exec(u.pathname);
        let key; try { key = route && decodeURIComponent(route[2]); } catch {}
        if (!route || !safeKey(key)) return json({error:'Unknown object'},404);
        try {
            if (route[1] === 'objects' && read && !u.search) {
                const meta = await env.RECORDINGS.head(key); if (!meta) return json({error:'Not found'},404);
                const range = byteRange(req.headers.get('range'), meta.size);
                const headers = new Headers({'Cache-Control':'private, no-store','Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff',
                    'Content-Type':meta.httpMetadata?.contentType || 'application/octet-stream', 'ETag':meta.httpEtag,
                    'X-Content-SHA256':meta.customMetadata?.sha256 || ''});
                if (!range) { headers.set('Content-Range',`bytes */${meta.size}`); return new Response(null,{status:416,headers}); }
                headers.set('Content-Length',String(range.length));
                if(range.partial)headers.set('Content-Range',`bytes ${range.offset}-${range.offset+range.length-1}/${meta.size}`);
                if(req.method==='HEAD')return new Response(null,{status:range.partial?206:200,headers});
                const object = await env.RECORDINGS.get(key,{range:{offset:range.offset,length:range.length},onlyIf:{etagMatches:meta.etag}});
                if(!object?.body)return json({error:'Object changed; retry'},409);
                return new Response(object.body,{status:range.partial?206:200,headers});
            }
            if (!writer || route[1] !== 'uploads') return json({error:'Forbidden'},403);
            const uploadId = u.searchParams.get('uploadId');
            if (req.method === 'POST' && !u.search) {
                const v = JSON.parse(new TextDecoder().decode(await bounded(req,1024)));
                if (!Number.isSafeInteger(v.size) || v.size <= 0 || v.size > PART*10000 || !/^[a-f0-9]{64}$/.test(v.sha256) || !['video/mp4','application/octet-stream','application/json','application/x-ndjson'].includes(v.contentType)) return json({error:'Invalid metadata'},400);
                if(await env.RECORDINGS.head(key))return json({error:'Object already exists'},409);
                const upload = await env.RECORDINGS.createMultipartUpload(key,{httpMetadata:{contentType:v.contentType},customMetadata:{sha256:v.sha256,size:String(v.size)}});
                return json({uploadId:upload.uploadId,partSize:PART},201);
            }
            if(!uploadId || uploadId.length>1024)return json({error:'Invalid upload'},400);
            const upload = env.RECORDINGS.resumeMultipartUpload(key,uploadId);
            if(req.method==='PUT') {
                const partNumber = Number(u.searchParams.get('partNumber'));
                if(!Number.isSafeInteger(partNumber)||partNumber<1||partNumber>10000)return json({error:'Invalid part'},400);
                const bytes = await bounded(req,PART);
                if(!bytes.length || await sha(bytes)!==req.headers.get('x-chunk-sha256'))return json({error:'Part checksum mismatch'},422);
                const part = await upload.uploadPart(partNumber,bytes);return json(part);
            }
            if(req.method==='POST' && u.searchParams.get('complete')==='1') {
                const v=JSON.parse(new TextDecoder().decode(await bounded(req,1024*1024)));
                if(!Array.isArray(v.parts)||!v.parts.length||v.parts.length>10000||!v.parts.every((p,i)=>p.partNumber===i+1&&typeof p.etag==='string'&&p.etag.length<256))return json({error:'Invalid parts'},400);
                if(await env.RECORDINGS.head(key))return json({error:'Object already exists'},409);
                await upload.complete(v.parts);
                // complete() can omit custom metadata; verify the persisted object's HEAD instead.
                const object=await env.RECORDINGS.head(key);
                if(!object || object.size!==Number(object.customMetadata?.size))return json({error:'Completed size mismatch'},409);
                return json({size:object.size,sha256:object.customMetadata.sha256});
            }
            if(req.method==='DELETE'){await upload.abort();return json({aborted:true});}
            return json({error:'Method not allowed'},405);
        } catch { return json({error:'Archive request failed; retain local source and retry'},502); }
    }
};
