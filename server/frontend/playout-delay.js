/**
 * The rig's LiveKit sends the RTP playout-delay extension with min = max = 0 (deploy/rig-boot.sh), so analyzers
 * decode each frame as soon as it is complete instead of waiting 70-200 ms in WebRTC's jitter buffer. A browser
 * told the same renders frames as they arrive, and the phone's ~25 ms frame-timing jitter becomes visible judder
 * (measured: paint-gap sd 25 ms vs 8 ms, ~1 gap over 100 ms per second, a few freezes a minute).
 *
 * The console therefore declines the extension and keeps the adaptive jitter buffer. With LiveKit's single peer
 * connection the browser offers and LiveKit answers; the answer lists the extension even when the offer left it
 * out, so it is removed from every remote description. Without the mapping the browser ignores those bytes.
 */
const PLAYOUT_DELAY_EXTMAP = /^a=extmap:\d+(?:\/\w+)? http:\/\/www\.webrtc\.org\/experiments\/rtp-hdrext\/playout-delay\r?\n/gm;
const PATCHED = Symbol.for('wozway.declinesPlayoutDelay');

export function withoutPlayoutDelay(sdp) {
    return typeof sdp === 'string' ? sdp.replace(PLAYOUT_DELAY_EXTMAP, '') : sdp;
}

/** Patch RTCPeerConnection once so remote descriptions never map the playout-delay extension. */
export function declinePlayoutDelay(PeerConnection = globalThis.RTCPeerConnection) {
    const proto = PeerConnection?.prototype;
    if (!proto?.setRemoteDescription || proto.setRemoteDescription[PATCHED]) return false;
    const original = proto.setRemoteDescription;
    const patched = function (description, ...rest) {
        if (description && typeof description.sdp === 'string') {
            description = { type: description.type, sdp: withoutPlayoutDelay(description.sdp) };
        }
        return original.call(this, description, ...rest);
    };
    patched[PATCHED] = true;
    proto.setRemoteDescription = patched;
    return true;
}
