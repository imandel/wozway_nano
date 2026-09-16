import { libraryAssetURL } from './recordings.js';

export const LEGACY_JSON_LIMIT = 16 * 1024 * 1024;
export const OFFLINE_LIMITS = Object.freeze({ zipBytes:128*1024*1024, expandedBytes:256*1024*1024, videoBytes:64*1024*1024, jsonBytes:8*1024*1024, videos:256, entries:512 });
export function legacySessionURL(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('Invalid legacy session identifier.');
    return `/api/library/legacy/sessions/${encodeURIComponent(id)}`;
}
export function legacyVideoSpans(session, origin = window.location.origin) {
    if (!Array.isArray(session.videoTimespans)) throw new Error('Server does not provide authenticated legacy media routes. Update the backend; direct recordings URLs are disabled.');
    if (session.videoTimespans.length > 2000) throw new Error('Too many legacy video segments for this player. Download the session bundle instead.');
    return session.videoTimespans.map(span => {
        if (span.timingSource === 'unknown' || span.startServerTs === null || span.endServerTs === null) return null;
        if (![span.startServerTs,span.endServerTs,span.durationSec].every(Number.isFinite) || span.startServerTs <= 0 || span.endServerTs <= span.startServerTs || span.durationSec <= 0) throw new Error('Invalid legacy segment timeline.');
        const url = libraryAssetURL(span.url,origin);
        if (!/^\/api\/library\/legacy\/sessions\/[A-Za-z0-9_-]+\/files\/[A-Za-z0-9_-]{1,128}$/.test(url)) throw new Error('Unsafe legacy media route.');
        return { startServerTs:span.startServerTs,endServerTs:span.endServerTs,durationSec:span.durationSec,url };
    }).filter(Boolean).sort((a,b)=>a.startServerTs-b.startServerTs);
}
export function validateLegacySession(session) {
    if (!session || ![session.startTimestamp,session.endTimestamp].every(Number.isFinite) || session.endTimestamp < session.startTimestamp ||
        !Array.isArray(session.gpsTrail) || !Array.isArray(session.imuSamples) || !Array.isArray(session.speechEvents) ||
        session.gpsTrail.length > 100000 || session.imuSamples.length > 200000 || session.speechEvents.length > 10000 ||
        session.gpsTrail.some(p => !p || ![p.ts,p.lat,p.lng].every(Number.isFinite) || Math.abs(p.lat)>90 || Math.abs(p.lng)>180 || (p.speed!=null && !Number.isFinite(p.speed))) ||
        session.imuSamples.some(p => !p || ![p.ts,p.accelMag].every(Number.isFinite)) ||
        session.speechEvents.some(p => !p || !Number.isFinite(p.ts) || typeof p.text!=='string' || typeof p.event!=='string')) throw new Error('Invalid or oversized legacy session metadata.');
    return session;
}
export async function boundedResponseJSON(response, signal, maxBytes = LEGACY_JSON_LIMIT) {
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? 'Authorization refused. Enter the rig key and unlock online playback.' : `Legacy request failed (HTTP ${response.status}).`);
    if (!response.body) throw new Error('Empty legacy response.');
    const reader=response.body.getReader(),decoder=new TextDecoder();let bytes=0,done=false;const parts=[];
    const abort=()=>{void reader.cancel().catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
    try {
        while(true) {
            if(signal?.aborted)throw new DOMException('Cancelled','AbortError');
            const next=await reader.read();if(signal?.aborted)throw new DOMException('Cancelled','AbortError');
            if(next.done){done=true;break;}
            bytes+=next.value.byteLength;
            if(bytes>maxBytes)throw new Error('Legacy metadata exceeds the 16 MiB browser limit. Download the bundle or use the bounded recordings library.');
            parts.push(decoder.decode(next.value,{stream:true}));
        }
        parts.push(decoder.decode());
        try{return JSON.parse(parts.join(''));}catch{throw new Error('Invalid legacy metadata response.');}
    } finally {signal?.removeEventListener('abort',abort);if(!done)await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export async function validateOfflineZip(file) {
    if (file.size > OFFLINE_LIMITS.zipBytes) throw new Error('Offline ZIP exceeds 128 MiB. Use native tools for larger archives.');
    // Inspect the bounded end record before JSZip allocates a central-directory object per entry.
    const bytes = new Uint8Array(await file.slice(-65557).arrayBuffer()), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = bytes.length - 22; i >= 0; i--) {
        if (view.getUint32(i,true) !== 0x06054b50 || i + 22 + view.getUint16(i+20,true) !== bytes.length) continue;
        const count = view.getUint16(i+10,true);
        if (view.getUint16(i+4,true) || view.getUint16(i+6,true) || view.getUint16(i+8,true) !== count || count > OFFLINE_LIMITS.entries || view.getUint32(i+12,true) === 0xffffffff || view.getUint32(i+16,true) === 0xffffffff) throw new Error('Offline ZIP has too many entries, multiple disks or ZIP64 metadata. Use native tools for this archive.');
        return;
    }
    throw new Error('Invalid offline ZIP directory.');
}
// ZIP import is local/offline only. Bound actual decompressed output, not just untrusted ZIP size metadata.
export function readZipEntry(entry, limit, signal) {
    if(!entry || entry.dir) return Promise.reject(new Error('Required bundle entry is missing.'));
    return new Promise((resolve,reject)=>{
        if(signal?.aborted){reject(new DOMException('Cancelled','AbortError'));return;}
        const stream=entry.internalStream('uint8array'),chunks=[];let size=0,finished=false;
        const finish=(error)=>{if(finished)return;finished=true;stream.pause();signal?.removeEventListener('abort',abort);error?reject(error):resolve({chunks,size});};
        const abort=()=>finish(new DOMException('Cancelled','AbortError'));signal?.addEventListener('abort',abort,{once:true});
        stream.on('data',chunk=>{if(finished)return;size+=chunk.byteLength;if(size>limit){finish(new Error('Offline bundle entry exceeds its bounded import limit. Use native tools for larger archives.'));return;}chunks.push(chunk);});
        stream.on('error',()=>finish(new Error('Offline bundle decompression failed.')));
        stream.on('end',()=>finish());stream.resume();
    });
}
export async function zipJSON(entry, signal) {
    const {chunks}=await readZipEntry(entry,OFFLINE_LIMITS.jsonBytes,signal);
    try{return JSON.parse(await new Blob(chunks).text());}catch{throw new Error('Invalid offline bundle metadata.');}
}
