import { sharedSecretOk } from './auth';
import { fileResponse, readJson, safeFile } from './storage';
import { HttpError } from './masters';

/** Operator stages <releaseId>/manifest.json + app.apk. No URLs, redirects, uploads or shell execution. */
export async function deviceRelease(req: Request, root: string | undefined, secret: string | null) {
    const reply = (body: any, status: number) => Response.json(body, { status, headers:{'Cache-Control':'no-store'} });
    try {
        if (!sharedSecretOk(req,secret)) throw new HttpError(401,'Unauthorized');
        if (!root) throw new HttpError(503,'Device releases not configured');
        if (!['GET','HEAD'].includes(req.method)) throw new HttpError(405,'Read only');
        const m = /^\/api\/device\/releases\/([A-Za-z0-9_-]{1,80})(\/apk)?$/.exec(new URL(req.url).pathname);
        if (!m) throw new HttpError(404,'Unknown release');
        const releaseId = m[1]!;
        const v = await readJson(root,`${releaseId}/manifest.json`,4096);
        if (v.releaseId!==releaseId || v.packageName!=='com.wozway.app' || !Number.isSafeInteger(v.versionCode) || v.versionCode < 1 ||
            !/^[a-f0-9]{64}$/.test(v.sha256) || !Number.isSafeInteger(v.sizeBytes) || v.sizeBytes<1 || v.sizeBytes>268435456) throw new HttpError(409,'Invalid release manifest');
        const {fd,stat} = await safeFile(root,`${releaseId}/app.apk`); await fd.close();
        if (stat.size!==v.sizeBytes) throw new HttpError(409,'Release size mismatch');
        if (m[2]) return await fileResponse(req,root,`${releaseId}/app.apk`,`${releaseId}.apk`,'application/vnd.android.package-archive');
        return reply({releaseId,packageName:v.packageName,versionCode:v.versionCode,sha256:v.sha256,sizeBytes:v.sizeBytes},200);
    } catch(e:any) { return reply({error:e instanceof HttpError ? e.message : 'Release unavailable'},e instanceof HttpError ? e.status : e.code==='ENOENT' ? 404 : 500); }
}
