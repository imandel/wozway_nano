import { createHash, timingSafeEqual } from 'node:crypto';

/** Browser WebSockets cannot send Authorization headers; allow their key query only at upgrade. */
export function sharedSecretOk(req: Request, secret: string | null, websocket = false): boolean {
    if (!secret) return false;
    const presented = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ??
        (websocket ? new URL(req.url).searchParams.get('key') : null);
    if (!presented) return false;
    const digest = (s: string) => createHash('sha256').update(s).digest();
    return timingSafeEqual(digest(presented), digest(secret));
}
