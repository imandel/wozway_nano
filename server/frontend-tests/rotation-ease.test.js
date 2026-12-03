import { test, expect } from 'bun:test';
import { rotationMatrix, rotationAngles, slerpRotation, transformRay } from '../frontend/projection-math.js';

const angleBetween = (a, b) => {
    // Angle of the relative rotation a^T b, from its trace.
    const t = [0, 1, 2].reduce((s, c) => s + [0, 1, 2].reduce((u, r) => u + a[c * 3 + r] * b[c * 3 + r], 0), 0);
    return Math.acos(Math.max(-1, Math.min(1, (t - 1) / 2))) * 180 / Math.PI;
};
const close = (a, b, eps = 1e-9) => a.every((v, i) => Math.abs(v - b[i]) < eps);

test('a re-level blend starts and ends exactly on the two orientations', () => {
    const a = rotationMatrix(10, -20, 5), b = rotationMatrix(-150, 40, 170);
    expect(close(slerpRotation(a, b, 0), a)).toBe(true);
    expect(close(slerpRotation(a, b, 1), b)).toBe(true);
    expect(close(slerpRotation(a, b, 0.999999), b, 1e-4)).toBe(true);
});

test('it turns along the shortest arc at an even rate', () => {
    for (const [a, b] of [[rotationMatrix(0, 0, 0), rotationMatrix(0, 0, 152)], [rotationMatrix(30, 10, -5), rotationMatrix(-170, -60, 90)], [rotationMatrix(5, 0, 0), rotationMatrix(5.2, 0, 0)]]) {
        const total = angleBetween(a, b);
        for (const t of [0.25, 0.5, 0.75]) {
            const m = slerpRotation(a, b, t);
            expect(angleBetween(a, m)).toBeCloseTo(total * t, 6);
            expect(angleBetween(m, b)).toBeCloseTo(total * (1 - t), 6);
            // Still a rotation: orthonormal columns.
            const ray = transformRay(m, [0.3, -0.4, 0.866]);
            expect(Math.hypot(...ray)).toBeCloseTo(Math.hypot(0.3, -0.4, 0.866), 9);
        }
        expect(total).toBeLessThanOrEqual(180);
    }
});

test('the midpoint of a pure roll is half that roll', () => {
    const m = slerpRotation(rotationMatrix(0, 0, 0), rotationMatrix(0, 0, 60), 0.5);
    const { yaw, pitch, roll } = rotationAngles(m);
    expect(yaw).toBeCloseTo(0, 6); expect(pitch).toBeCloseTo(0, 6); expect(roll).toBeCloseTo(30, 6);
});
