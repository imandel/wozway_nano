import { expect, test } from 'bun:test';
import { projectionPanes, VIEW_PRESETS, viewRay, rotationMatrix, transformRay, directionToPackedUV, radians } from '../frontend/projection-math.js';
import { projectionControls, FRAGMENT_SHADER } from '../frontend/packed-viewer.js';

test('Front and Back use the same 4:3 framing alone and in Both at every window shape', () => {
    for(const [width,height] of [[730,244],[826,344],[1114,394],[1028,578],[344,826],[827,345]])for(const mode of ['front','rear','both']) {
        const panes=projectionPanes(mode,width,height);
        for(const pane of panes){
            expect(pane.width/pane.height).toBe(4/3);
            expect(pane.x).toBeGreaterThanOrEqual(0);expect(pane.y).toBeGreaterThanOrEqual(0);
            expect(pane.x+pane.width).toBeLessThanOrEqual(width);expect(pane.y+pane.height).toBeLessThanOrEqual(height);
            const preset=VIEW_PRESETS[pane.kind];
            for(const [x,y] of [[0,0],[-1,1],[1,-1]]) {
                const ray=viewRay(x,y,pane.width/pane.height,preset.fov,preset.yaw,preset.pitch);
                expect(ray).toEqual(viewRay(x,y,4/3,preset.fov,preset.yaw,preset.pitch));
            }
        }
        if(mode==='both'){expect(panes[0].width).toBe(panes[1].width);expect(panes[0].x+panes[0].width).toBeLessThanOrEqual(panes[1].x);}
    }
});
test('presets are centered opposite perspectives, not person-specific crops or circular overviews',()=>{
    expect(VIEW_PRESETS).toEqual({front:{yaw:0,pitch:0,fov:100},rear:{yaw:180,pitch:0,fov:120}});
    for(const preset of Object.values(VIEW_PRESETS))for(const y of [-1,0,1])for(const x of [-1,-.5,0,.5,1]){
        const ray=viewRay(x,y,4/3,preset.fov);
        expect(ray[0]/ray[2]).toBeCloseTo(x*Math.tan(radians(preset.fov/2)),12);
        expect(ray[1]/ray[2]).toBeCloseTo(y*Math.tan(radians(preset.fov/2))/(4/3),12);
    }
    expect(FRAGMENT_SHADER).not.toContain('mode>1.5');expect(FRAGMENT_SHADER).not.toContain('sin(angle)');
});
test('preferred lens uses overlap before falling back; reversed mounts select the opposite lens',()=>{
    for(const degrees of [85,90,95,99]) {
        const ray=[0,Math.sin(radians(degrees)),-Math.cos(radians(degrees))];
        const mapped=directionToPackedUV(ray,undefined,null,2,'rear');
        expect(mapped.lens).toBe('right');expect(mapped.v).toBeCloseTo(.5+.5*degrees/100,12);
    }
    expect(directionToPackedUV([0,Math.sin(radians(105)),-Math.cos(radians(105))],undefined,null,2,'rear').lens).toBe('left');
    const reversed=transformRay(rotationMatrix(180),[0,Math.sin(radians(95)),-Math.cos(radians(95))]);
    expect(directionToPackedUV(reversed,undefined,null,2,'front').lens).toBe('left');
});
test('exactly Raw / Front / Back / Both / Sphere; only Sphere has personal framing controls',()=>{
    const html=projectionControls();expect([...html.matchAll(/<option value="\w+"[^>]*>([^<]+)/g)].map(m=>m[1])).toEqual(['Raw','Front','Back','Both','Sphere']);
    for(const text of ['data-sphere-tools','data-swap-sides','data-reset-auto','data-optics'])expect(html).toContain(text);
    expect(html).not.toMatch(/data-rear-fov|data-rear-aim|overview|Inside|Outside|Inspect|−40/i);
});
