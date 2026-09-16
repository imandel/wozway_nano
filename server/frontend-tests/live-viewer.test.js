import { afterEach, expect, test } from "bun:test";
import { RoomEvent } from "livekit-client";
import { createLiveViewer } from "../frontend/live-viewer.js";
const deferred = () => {
  let resolve = () => {};
  return { promise: new Promise((a) => {
    resolve = a;
  }), resolve };
}, tick = async () => {
  for (let i = 0;i < 15; i++)
    await Promise.resolve();
};

class Element extends EventTarget {
  textContent = "";
  innerHTML = "";
  dataset = {};
  disabled = !1;
  srcObject = null;
  videoWidth = 0;
  videoHeight = 0;
  muted = !0;
  querySelectorAll() {
    return [];
  }
  setAttribute() {}
  removeAttribute() {}
  pause() {}
  load() {}
  play() {
    return Promise.resolve();
  }
  append() {}
}

class FakeRoom {
  static rooms = [];
  state = "connecting";
  name = "live/stream";
  localParticipant = { identity: "viewer", publishTrack() {
    return Promise.resolve();
  }, unpublishTrack() {
    return Promise.resolve();
  } };
  listeners = new Map;
  connection = deferred();
  disconnects = 0;
  constructor() {
    FakeRoom.rooms.push(this);
  }
  on(event, fn) {
    this.listeners.set(event, fn);
    return this;
  }
  removeAllListeners() {
    this.listeners.clear();
  }
  connect() {
    return this.connection.promise.then(() => {
      this.state = "connected";
    });
  }
  disconnect() {
    this.disconnects++;
    this.state = "disconnected";
    return Promise.resolve();
  }
}
let cleanup = () => {};
afterEach(() => {
  cleanup();
  FakeRoom.rooms = [];
});
function fixture() {
  const original = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }, windowMock = new EventTarget, documentMock = Object.assign(new EventTarget, { hidden: !1 });
  Object.assign(globalThis, { window: windowMock, document: documentMock });
  const nodes = new Map, root = { querySelector: (id) => {
    if (!nodes.has(id))
      nodes.set(id, new Element);
    return nodes.get(id);
  } }, requests = [];
  globalThis.fetch = (url, options) => {
    const pending = deferred();
    requests.push({ url, options, pending });
    return pending.promise;
  };
  const viewer = createLiveViewer({ root, video: new Element, RoomClass: FakeRoom, renderer: () => ({ setMode() {}, calibrate() {}, dispose() {} }) });
  cleanup = () => {
    viewer.dispose();
    Object.assign(globalThis, original);
  };
  return { viewer, requests, nodes, credentials: (request) => request.pending.resolve({ ok: !0, json: async () => ({ url: "wss://media.invalid", token: "ephemeral", room: "live/stream", identity: "viewer" }) }) };
}
test("key replacement aborts fetch and rejects late credential response before room creation", async () => {
  const f = fixture(), first = f.viewer.setKey("old");
  await tick();
  expect(f.requests).toHaveLength(1);
  const second = f.viewer.setKey("new");
  await tick();
  expect(f.requests[0].options.signal.aborted).toBe(!0);
  expect(f.requests[1].options.headers.Authorization).toBe("Bearer new");
  expect(f.requests[1].url).toBe("/api/viewer-credentials?stream=live%2Fstream");
  f.credentials(f.requests[0]);
  await first;
  expect(FakeRoom.rooms).toHaveLength(0);
  f.credentials(f.requests[1]);
  await tick();
  expect(FakeRoom.rooms).toHaveLength(1);
  FakeRoom.rooms[0].connection.resolve();
  await second;
  expect(f.nodes.get("#viewer-state").textContent).toContain("connected");
});
test("old room callbacks are rejected and new room waits for pending connect retirement", async () => {
  const f = fixture(), first = f.viewer.setKey("old");
  await tick();
  f.credentials(f.requests[0]);
  await tick();
  const old = FakeRoom.rooms[0], callback = old.listeners.get(RoomEvent.TrackSubscribed), second = f.viewer.setKey("new");
  await tick();
  expect(f.requests).toHaveLength(1);
  expect(old.disconnects).toBeGreaterThan(0);
  let attaches = 0;
  callback({ kind: "video", attach() {
    attaches++;
  } }, null, { identity: "phone" });
  expect(attaches).toBe(0);
  old.connection.resolve();
  await first;
  await tick();
  expect(f.requests).toHaveLength(2);
  f.credentials(f.requests[1]);
  await tick();
  FakeRoom.rooms[1].connection.resolve();
  await second;
  expect(old.disconnects).toBeGreaterThanOrEqual(2);
});
test("dispose rejects pending credentials and no remote camera command is coupled to viewer failure", async () => {
  const f = fixture(), joining = f.viewer.setKey("key");
  await tick();
  f.viewer.dispose();
  f.credentials(f.requests[0]);
  await joining;
  expect(FakeRoom.rooms).toHaveLength(0);
  expect(f.requests.every((r) => r.url.startsWith("/api/viewer-credentials?"))).toBe(!0);
});
test('single toggle cancels pending credentials and rejects late room creation', async () => {
  const f = fixture(), joining = f.viewer.setKey('key'); await tick();
  const toggle = f.nodes.get('#viewer-toggle'); expect(toggle.textContent).toBe('Cancel join');
  toggle.dispatchEvent(new Event('click')); await tick();
  expect(f.requests[0].options.signal.aborted).toBe(true); expect(toggle.textContent).toBe('Join view');
  f.credentials(f.requests[0]); await joining; expect(FakeRoom.rooms).toHaveLength(0);
});
test('single toggle cannot rejoin until pending SDK connection retirement completes', async () => {
  const f = fixture(), joining = f.viewer.setKey('key'); await tick(); f.credentials(f.requests[0]); await tick();
  const toggle = f.nodes.get('#viewer-toggle'); toggle.dispatchEvent(new Event('click'));
  expect(toggle.disabled).toBe(true);expect(toggle.textContent).toBe('Leaving…');
  toggle.dispatchEvent(new Event('click')); expect(f.requests).toHaveLength(1);
  FakeRoom.rooms[0].connection.resolve();await joining;await tick();expect(toggle.disabled).toBe(false);expect(toggle.textContent).toBe('Join view');
});
