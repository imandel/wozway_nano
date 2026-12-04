import { expect, test } from "bun:test";
import { declinePlayoutDelay, withoutPlayoutDelay } from "../frontend/playout-delay.js";

const answer = [
  "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 102",
  "a=extmap:2 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay",
  "a=rtpmap:102 H264/90000",
  "m=video 9 UDP/TLS/RTP/SAVPF 102",
  "a=extmap:5/recvonly http://www.webrtc.org/experiments/rtp-hdrext/playout-delay",
  "a=mid:2", "",
].join("\r\n");

test("removes every playout-delay extmap and nothing else", () => {
  const out = withoutPlayoutDelay(answer);
  expect(out).not.toContain("playout-delay");
  expect(out).toContain("a=extmap:2 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01\r\n");
  expect(out.split("\r\n").length).toBe(answer.split("\r\n").length - 2);
  expect(withoutPlayoutDelay(answer.replaceAll("\r\n", "\n"))).not.toContain("playout-delay");
  expect(withoutPlayoutDelay(undefined)).toBeUndefined();
});

test("patches setRemoteDescription once and strips the extension from remote SDP", async () => {
  const seen = [];
  class FakePC {
    setRemoteDescription(description, ...rest) { seen.push({ description, rest, self: this }); return Promise.resolve(); }
  }
  expect(declinePlayoutDelay(FakePC)).toBe(true);
  expect(declinePlayoutDelay(FakePC)).toBe(false);
  const pc = new FakePC();
  await pc.setRemoteDescription({ type: "answer", sdp: answer });
  expect(seen[0].self).toBe(pc);
  expect(seen[0].description.type).toBe("answer");
  expect(seen[0].description.sdp).not.toContain("playout-delay");
  await pc.setRemoteDescription(null);
  expect(seen[1].description).toBeNull();
});

test("is a no-op without WebRTC", () => {
  expect(declinePlayoutDelay(undefined)).toBe(false);
});
