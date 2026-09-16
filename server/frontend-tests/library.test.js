import { expect, test } from "bun:test";
import { isPlayablePreview, libraryAssetURL } from "../frontend/recordings.js";
test("library preview gate never treats native SD masters as playable", () => {
  expect(isPlayablePreview({ name: "master.insv", kind: "original", mime: "video/mp4", browserPlayable: !1 })).toBe(!1);
  expect(isPlayablePreview({ name: "master.insv", kind: "preview", mime: "video/mp4", browserPlayable: !0 })).toBe(!1);
  expect(isPlayablePreview({ name: "preview.mp4", kind: "preview", mime: "video/mp4", browserPlayable: !0 })).toBe(!0);
  expect(isPlayablePreview({ name: "pending.mp4", kind: "preview", mime: "video/mp4", browserPlayable: !1 })).toBe(!1);
  expect(isPlayablePreview({ name: "audio.m4a", kind: "preview", mime: "audio/mp4", browserPlayable: !0 })).toBe(!1);
});
test("returned media URLs stay same-origin/read-only and never carry bearer/query tokens", () => {
  const origin = "https://rig.invalid";
  expect(libraryAssetURL("/api/library/record/files/video", origin)).toBe("/api/library/record/files/video");
  expect(libraryAssetURL("/api/library/record/files/video?download=1", origin)).toBe("/api/library/record/files/video?download=1");
  for (const bad of ["https://elsewhere.invalid/api/library/file", "javascript:alert(1)", "/api/private", "/api/library/../publish-credentials", "/api/library/file?key=secret", "/api/library/file?token=secret", "https://user:secret@rig.invalid/api/library/file", "/api/library/file#secret"])
    expect(() => libraryAssetURL(bad, origin)).toThrow();
});
