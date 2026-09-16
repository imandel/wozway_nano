import { describe, expect, test } from "bun:test";
import { createHoldToTalk, bindHoldToTalk } from "../frontend/hold-to-talk.js";
const deferred = () => {
  let resolve = () => {}, reject = () => {};
  return { promise: new Promise((a, b) => {
    resolve = a;
    reject = b;
  }), resolve, reject };
};
function fixture() {
  const permission = deferred(), publishing = deferred(), states = [], published = [], unpublished = [], media = Object.assign(new EventTarget, { enabled: !0 });
  let stops = 0, allowed = !0;
  const track = { mediaStreamTrack: media, stop: () => {
    stops++;
  } };
  return { talk: createHoldToTalk({ acquire: () => permission.promise, publish: (t) => {
    published.push(t);
    return publishing.promise;
  }, unpublish: (t) => unpublished.push(t), allowed: () => allowed, onState: (s) => states.push(s) }), permission, publishing, states, published, unpublished, track, get stops() {
    return stops;
  }, disallow: () => {
    allowed = !1;
  } };
}
describe("hold-to-talk explicit microphone lifecycle", () => {
  test("release while permission pending never publishes acquired track", async () => {
    const f = fixture(), start = f.talk.press();
    f.talk.release();
    f.permission.resolve(f.track);
    await start;
    expect(f.published).toHaveLength(0);
    expect(f.track.mediaStreamTrack.enabled).toBe(!1);
    expect(f.stops).toBe(1);
  });
  test("release during publication synchronously disables and stops mic", async () => {
    const f = fixture(), start = f.talk.press();
    f.permission.resolve(f.track);
    await Promise.resolve();
    expect(f.published).toHaveLength(1);
    f.talk.release();
    expect(f.track.mediaStreamTrack.enabled).toBe(!1);
    expect(f.stops).toBe(1);
    f.publishing.resolve();
    await start;
    expect(f.states).not.toContain("talking");
    expect(f.unpublished.length).toBeGreaterThan(0);
  });
  test("normal held transmission ends on release; repeated press does not acquire twice", async () => {
    const f = fixture(), start = f.talk.press();
    await f.talk.press();
    f.permission.resolve(f.track);
    f.publishing.resolve();
    await start;
    expect(f.published).toHaveLength(1);
    expect(f.states.at(-1)).toBe("talking");
    f.talk.release();
    expect(f.states.at(-1)).toBe("idle");
    expect(f.track.mediaStreamTrack.enabled).toBe(!1);
  });
  test("disconnect while permission pending rejects stale permission callback", async () => {
    const f = fixture(), start = f.talk.press();
    f.disallow();
    f.permission.resolve(f.track);
    await start;
    expect(f.published).toHaveLength(0);
    expect(f.stops).toBe(1);
  });
  test("permission and publish errors are visible and stop capture", async () => {
    const f = fixture(), start = f.talk.press();
    f.permission.reject(Error("permission denied"));
    await start;
    expect(f.states.at(-1)).toBe("error");
    const g = fixture(), next = g.talk.press();
    g.permission.resolve(g.track);
    g.publishing.reject(Error("disconnected"));
    await next;
    expect(g.track.mediaStreamTrack.enabled).toBe(!1);
    expect(g.states.at(-1)).toBe("error");
  });
  test("physical track ending cancels held transmission", async () => {
    const f = fixture(), start = f.talk.press();
    f.permission.resolve(f.track);
    f.publishing.resolve();
    await start;
    f.track.mediaStreamTrack.dispatchEvent(new Event("ended"));
    expect(f.states.at(-1)).toBe("idle");
    expect(f.stops).toBe(1);
  });
  test("lost pointer capture, blur, hide, pagehide and disposal all release", () => {
    const button = Object.assign(new EventTarget, { disabled: !1, focus() {}, setPointerCapture() {} }), scope = new EventTarget, doc = Object.assign(new EventTarget, { hidden: !1 });
    let releases = 0;
    const dispose = bindHoldToTalk(button, { press() {}, release() {
      releases++;
    } }, scope, doc);
    for (const event of ["lostpointercapture", "pointercancel", "pointerup", "blur"])
      button.dispatchEvent(new Event(event));
    scope.dispatchEvent(new Event("blur"));
    scope.dispatchEvent(new Event("pagehide"));
    doc.hidden = !0;
    doc.dispatchEvent(new Event("visibilitychange"));
    dispose();
    expect(releases).toBe(8);
    scope.dispatchEvent(new Event("blur"));
    expect(releases).toBe(8);
  });
  test("keyboard repeat does not start multiple transmissions", () => {
    const button = Object.assign(new EventTarget, { disabled: !1 }), scope = new EventTarget, doc = Object.assign(new EventTarget, { hidden: !1 });
    let presses = 0, releases = 0;
    const dispose = bindHoldToTalk(button, { press() {
      presses++;
    }, release() {
      releases++;
    } }, scope, doc);
    button.dispatchEvent(Object.assign(new Event("keydown"), { key: " ", repeat: !1 }));
    button.dispatchEvent(Object.assign(new Event("keydown"), { key: " ", repeat: !0 }));
    button.dispatchEvent(Object.assign(new Event("keyup"), { key: " " }));
    expect(presses).toBe(1);
    expect(releases).toBe(1);
    dispose();
  });
});
