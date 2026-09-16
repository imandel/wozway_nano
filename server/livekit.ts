import { AccessToken, TrackSource } from 'livekit-server-sdk';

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

export async function mintToken(config: LiveKitConfig, grant: TokenGrant): Promise<string> {
    const token = new AccessToken(config.apiKey, config.apiSecret, { identity: grant.identity, name: grant.identity, ttl: grant.ttlSeconds ?? 900 });
    token.addGrant({ room: grant.room, roomJoin: true, canSubscribe: true,
        canPublish: grant.publish.length > 0, canPublishData: false,
        canPublishSources: grant.publish.map(s => s === 'camera' ? TrackSource.CAMERA : TrackSource.MICROPHONE) });
    return token.toJwt();
}

export function liveKitFromEnv(env: Record<string, string | undefined>): LiveKitConfig | null {
    const url = env.LIVEKIT_URL, apiKey = env.LIVEKIT_API_KEY, apiSecret = env.LIVEKIT_API_SECRET;
    return url && apiKey && apiSecret ? { url, apiKey, apiSecret } : null;
}
