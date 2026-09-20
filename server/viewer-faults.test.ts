import {expect,test} from 'bun:test';
import {ViewerFaultLog} from './viewer-faults';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('viewer fault acknowledgement survives a new process/store instance',async()=>{
    const root=await mkdtemp(join(tmpdir(),'wozway-faults-'));
    try {
        const log=new ViewerFaultLog(root), row={at:Date.now(),kind:'script',fault:'synthetic exception',detail:'console',stream:'live/stream'};
        expect(await log.append(row)).toBe(1);
        expect(await new ViewerFaultLog(root).list()).toEqual([row]);
        await writeFile(join(root,'viewer-faults.json'),'corrupt');
        const broken=new ViewerFaultLog(root);
        await expect(broken.list()).rejects.toThrow();
        await expect(broken.append(row)).rejects.toThrow();
    } finally {await rm(root,{recursive:true,force:true});}
});
