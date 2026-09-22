import { expect, test } from 'bun:test';
import { viewRay, radians, rotationMatrix, transformRay, composeRotations, rotationAngles, directionToPackedUV } from '../frontend/projection-math.js';

test('FoV is horizontal at every viewport aspect; source pixels are not stretched', () => {
    for (const aspect of [.5, 1, 16/9, 2.4, 4, 8]) for (const fov of [35, 90, 120]) {
        const right = viewRay(1, 0, aspect, fov), top = viewRay(0, 1, aspect, fov);
        expect(Math.atan2(right[0],right[2])).toBeCloseTo(radians(fov/2),12);
        expect(top[1]/top[2]).toBeCloseTo(Math.tan(radians(fov/2))/aspect,12);
        // Equal pixel displacements from the centre must subtend equal angles.
        const x = viewRay(.1,0,aspect,fov), y = viewRay(0,.1*aspect,aspect,fov);
        expect(x[0]/x[2]).toBeCloseTo(y[1]/y[2],12);
    }
});
test('rigid body roll levels the opposite lens without an independent rear-lens adjustment', () => {
    const mount=rotationMatrix(0,0,-90);
    const front=directionToPackedUV(transformRay(mount,viewRay(0,.5)));
    const rear=directionToPackedUV(transformRay(mount,viewRay(0,.5,1,90,180)));
    expect(front.u).toBeGreaterThan(.25);expect(front.v).toBeCloseTo(.5);
    expect(rear.u).toBeLessThan(.75);expect(rear.v).toBeCloseTo(.5);
    // Mount pitch, unlike look pitch, tilts the opposite direction when facing rear.
    const pitched=rotationMatrix(0,15,0);
    expect(transformRay(pitched,[0,0,1])[1]).toBeGreaterThan(0);
    expect(transformRay(pitched,[0,0,-1])[1]).toBeLessThan(0);
});
test('CPU view rays and GPU look matrix use the same handedness and pitch/yaw order', () => {
    for(const yaw of [-180,-90,0,37,180])for(const pitch of [-89,-25,0,18,89]) {
        const a=viewRay(.25,-.6,2.3,103,yaw,pitch),b=transformRay(rotationMatrix(yaw,pitch),viewRay(.25,-.6,2.3,103));
        a.forEach((v,i)=>expect(b[i]).toBeCloseTo(v,12));
    }
});
test('composition preserves all axes, including near-pole and upside-down alignment', () => {
    for (const yaw of [-179,-80,0,35,179]) for(const pitch of [-90,-89,0,89,90]) for(const roll of [-180,-90,-17,0,60,179]) {
        const matrix=composeRotations(rotationMatrix(yaw,pitch,roll),rotationMatrix(31,12));
        const a=rotationAngles(matrix),restored=rotationMatrix(a.yaw,a.pitch,a.roll);
        matrix.forEach((v,i)=>expect(restored[i]).toBeCloseTo(v,9));
        const ray=transformRay(matrix,[0,0,1]);expect(Math.hypot(...ray)).toBeCloseTo(1,12);
        const pole=rotationMatrix(yaw,pitch,roll),b=rotationAngles(pole),poleRestored=rotationMatrix(b.yaw,b.pitch,b.roll);
        pole.forEach((v,i)=>expect(poleRestored[i]).toBeCloseTo(v,9));
    }
});
test('CPU optical reference uses the same fractional geometry at negotiated dimensions', () => {
    const geometry=[{cx:.26,cy:.49,radius:.24},{cx:.74,cy:.52,radius:.23}];
    expect(directionToPackedUV([0,0,1],undefined,geometry)).toMatchObject({u:.26,v:.49});
    expect(directionToPackedUV([0,0,-1],undefined,geometry)).toMatchObject({u:.74,v:.52});
    const point=directionToPackedUV([0,1,1],undefined,geometry);
    for(const width of [640,1280,1920])expect((point.v-.49)*width/2).toBeCloseTo(.24*width*45/100,10);
});
