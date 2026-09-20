import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('corrupt optional preview and compatibility journals do not take authenticated control offline',async()=>{
    const root=await mkdtemp(join(tmpdir(),'wozway-corrupt-'));
    await mkdir(join(root,'previews'));
    for(const name of ['journal.json','compatibility-journal.json']) await writeFile(join(root,'previews',name),'corrupt');
    let output='';
    const child=Bun.spawn([Bun.argv[0]!,join(import.meta.dir,'index.ts')],{cwd:root,env:{...Bun.env,
        WIZARD_SERVER_PORT:'0',WIZARD_SERVER_HOST:'127.0.0.1',RECORDINGS_PATH:root,PREVIEW_RECORDINGS_PATH:join(root,'previews'),
        WIZARD_SHARED_SECRET:'synthetic-key',LIVEKIT_URL:'ws://127.0.0.1:9',LIVEKIT_API_KEY:'devkey',LIVEKIT_API_SECRET:'secret',LIVEKIT_EGRESS_ENABLED:'1'},stdout:'pipe',stderr:'pipe'});
    void (async()=>{for await(const c of child.stdout as any)output+=new TextDecoder().decode(c);})();
    void (async()=>{for await(const c of child.stderr as any)output+=new TextDecoder().decode(c);})();
    try {
        for(let i=0;i<150&&!/Port: (\d+)/.test(output);i++)await Bun.sleep(20);
        const port=output.match(/Port: (\d+)/)?.[1]; expect(port).toBeDefined();
        const url=`http://127.0.0.1:${port}`;
        expect((await fetch(url+'/status')).status).toBe(401);
        expect((await fetch(url+'/status',{headers:{authorization:'Bearer synthetic-key'}})).status).toBe(200);
        for(const name of ['journal.json','compatibility-journal.json']) expect(await readFile(join(root,'previews',name),'utf8')).toBe('corrupt');
    } finally {child.kill();await child.exited;await rm(root,{recursive:true,force:true});}
});
