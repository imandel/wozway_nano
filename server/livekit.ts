import { createHmac } from 'node:crypto';

/**
 * LiveKit access tokens (HS256 JWT, https://docs.livekit.io/home/get-started/authentication/).
 * Minted here so the phone and dashboards never hold the API secret; they fetch short-lived
 * credentials from this server. Room name = stream id.
 */
export interface LiveKitConfig { url: string; apiKey: string; apiSecret: string }

export interface TokenGrant {
    identity: string;
    room: string;
    /** Sources the participant may publish; empty means subscribe-only. */
    publish: Array<'camera' | 'microphone'>;
    ttlSeconds?: number;
}

const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url');

export function mintToken(config: LiveKitConfig, grant: TokenGrant, now = Date.now()): string {
    const issued = Math.floor(now / 1000);
    const payload = {
        iss: config.apiKey,
        sub: grant.identity,
        nbf: issued - 10,
        exp: issued + (grant.ttlSeconds ?? 15 * 60),
        name: grant.identity,
        video: {
            room: grant.room,
            roomJoin: true,
            canSubscribe: true,
            canPublish: grant.publish.length > 0,
            canPublishSources: grant.publish,
            canPublishData: false,
        },
    };
    const signing = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}`;
    return `${signing}.${b64url(createHmac('sha256', config.apiSecret).update(signing).digest())}`;
}

export function liveKitFromEnv(env: Record<string, string | undefined>): LiveKitConfig | null {
    const url = env.LIVEKIT_URL, apiKey = env.LIVEKIT_API_KEY, apiSecret = env.LIVEKIT_API_SECRET;
    return url && apiKey && apiSecret ? { url, apiKey, apiSecret } : null;
}
