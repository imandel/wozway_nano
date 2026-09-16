import { expect, test } from 'bun:test';
import { liveKitFromEnv, mintToken } from './livekit';
import { sharedSecretOk } from './auth';

const config = { url: 'ws://127.0.0.1:7880', apiKey: 'devkey', apiSecret: 'secret' };
const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());

test('publisher token is a valid HS256 JWT with room-scoped camera+mic grants and a 15-minute lifetime', async () => {
    const now = Math.floor(Date.now()/1000);
    const token = await mintToken(config, { identity: 'phone', room: 'live/stream', publish: ['camera', 'microphone'] });
    const [header, payload, signature] = token.split('.') as [string, string, string];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'HS256' });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(config.apiSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    expect(await crypto.subtle.verify('HMAC', key, Buffer.from(signature, 'base64url'), new TextEncoder().encode(`${header}.${payload}`))).toBe(true);
    const c = claims(token);
    expect(c.iss).toBe('devkey'); expect(c.sub).toBe('phone');
    expect(c.video).toEqual({ room: 'live/stream', roomJoin: true, canSubscribe: true, canPublish: true, canPublishSources: ['camera', 'microphone'], canPublishData: false });
    expect(c.exp).toBeGreaterThanOrEqual(now + 15 * 60); expect(c.nbf).toBeGreaterThanOrEqual(now);
});

test('viewer can publish only microphone; subscribe-only cannot publish at all', async () => {
    expect(claims(await mintToken(config, { identity: 'wizard', room: 'r', publish: ['microphone'] })).video.canPublishSources).toEqual(['microphone']);
    expect(claims(await mintToken(config, { identity: 'observer', room: 'r', publish: [] })).video.canPublish).toBe(false);
});

test('LiveKit is only configured when all three variables are present', () => {
    expect(liveKitFromEnv({})).toBeNull();
    expect(liveKitFromEnv({ LIVEKIT_URL: 'ws://x', LIVEKIT_API_KEY: 'k' })).toBeNull();
    expect(liveKitFromEnv({ LIVEKIT_URL: 'ws://x', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' })).toEqual({ url: 'ws://x', apiKey: 'k', apiSecret: 's' });
});

test('shared secret fails closed; query keys are permitted only for browser WebSocket upgrades', () => {
    const request = (key?: string) => new Request('http://localhost/?key=secret', { headers: key ? { Authorization: `Bearer ${key}` } : {} });
    expect(sharedSecretOk(request('secret'), null)).toBe(false);
    expect(sharedSecretOk(request('secret'), 'secret')).toBe(true);
    expect(sharedSecretOk(request('wrong'), 'secret', true)).toBe(false);
    expect(sharedSecretOk(request(), 'secret')).toBe(false);
    expect(sharedSecretOk(request(), 'secret', true)).toBe(true);
});
