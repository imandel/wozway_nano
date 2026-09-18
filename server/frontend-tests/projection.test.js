import { describe, expect, test } from "bun:test";
import { DEFAULT_CALIBRATION, directionToPackedUV, viewRay } from "../frontend/projection-math.js";
import { FRAGMENT_SHADER } from "../frontend/packed-viewer.js";
function textureLabel(u, v) {
  const right = u >= 0.5, x = (u - (right ? 0.75 : 0.25)) * 4, y = (v - 0.5) * 2;
  if (Math.hypot(x, y) > 1)
    return "BLACK";
  const lens = right ? "REAR" : "FRONT";
  if (Math.hypot(x, y) < 0.1)
    return `${lens}:CENTER`;
  return `${lens}:${Math.abs(y) > Math.abs(x) ? y > 0 ? "UP" : "DOWN" : x > 0 ? "RIGHT" : "LEFT"}`;
}
const label = (direction, calibration = DEFAULT_CALIBRATION) => {
  const uv = directionToPackedUV(direction, calibration);
  return textureLabel(uv.u, uv.v);
};
describe("packed equidistant projection geometry", () => {
  test("front/rear center sample distinct labeled lenses, no pole NaN", () => {
    expect(label([0, 0, 1])).toBe("FRONT:CENTER");
    expect(label([0, 0, -1])).toBe("REAR:CENTER");
    expect(directionToPackedUV([0, 0, 1])).toEqual({ u: 0.25, v: 0.5, valid: !0, lens: "left" });
    expect(directionToPackedUV([0, 0, -1])).toEqual({ u: 0.75, v: 0.5, valid: !0, lens: "right" });
  });
  test("sphere yaw 180 points at rear; pitch respects up", () => {
    expect(label(viewRay(0, 0, 1, 90, 180, 0))).toBe("REAR:CENTER");
    expect(label(viewRay(0, 0, 1, 90, 0, 35))).toBe("FRONT:UP");
    expect(label(viewRay(0, 0, 1, 90, 180, 35))).toBe("REAR:UP");
  });
  test("quadrants and rear winding use labels, not a stretched panorama", () => {
    expect(label([0.5, 0, 1])).toBe("FRONT:RIGHT");
    expect(label([-0.5, 0, 1])).toBe("FRONT:LEFT");
    expect(label([0.5, 0, -1])).toBe("REAR:LEFT");
    expect(label([-0.5, 0, -1])).toBe("REAR:RIGHT");
    expect(label([0, -0.5, 1])).toBe("FRONT:DOWN");
  });
  test("swap, mirror and lens rotation work independently", () => {
    expect(label([0, 0, 1], { ...DEFAULT_CALIBRATION, swap: !0 })).toBe("REAR:CENTER");
    expect(label([0.5, 0, 1], { ...DEFAULT_CALIBRATION, mirror: !0 })).toBe("FRONT:LEFT");
    expect(label([0.5, 0, 1], { ...DEFAULT_CALIBRATION, rotation: 90 })).toBe("FRONT:UP");
    expect(label([0.5, 0, 1], { ...DEFAULT_CALIBRATION, rotation: -90 })).toBe("FRONT:DOWN");
  });
  test("180 degree lens maps seam to disk edge; overlap remains approximate", () => {
    expect(directionToPackedUV([1, 0, 0], { ...DEFAULT_CALIBRATION, lensFov: 180 }).u).toBeCloseTo(0.5);
    expect(directionToPackedUV([1, 0, 0]).u).toBeCloseTo(0.475);
    for (let yaw = -360;yaw <= 360; yaw += 5)
      for (let pitch = -89;pitch <= 89; pitch += 10) {
        const uv = directionToPackedUV(viewRay(0, 0, 1, 90, yaw, pitch));
        expect(uv.valid).toBe(!0);
        expect(uv.u).toBeGreaterThanOrEqual(0);
        expect(uv.u).toBeLessThanOrEqual(1);
        expect(uv.v).toBeGreaterThanOrEqual(0);
        expect(uv.v).toBeLessThanOrEqual(1);
      }
  });
  test("shader is a direct texture projection, not CPU canvas rendering", () => {
    expect(FRAGMENT_SHADER).toContain("texture2D(source,sampleUV+texel");
    expect(FRAGMENT_SHADER).toContain("theta/(lensFov*.5)");
  });
});
