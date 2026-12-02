import {test,expect} from 'bun:test';
import {connectionEnabled,requireCameraReady,requireIdleState,updateSequence} from './update-phone-policy.mjs';
test('update restores only the pre-maintenance operator connection intent',()=>{
    expect(connectionEnabled('<boolean name="pref_usb_attach_suppressed" value="false" />')).toBe(true);
    expect(connectionEnabled('<boolean name="pref_usb_attach_suppressed" value="true" />')).toBe(false);
    expect(()=>connectionEnabled('<map/>')).toThrow();
});
test('ready requires identity and fresh unowned IDLE, not phone connectivity or installed version',()=>{
    const state={camera:'connected',stream:'idle',session:'idle'};
    const status={timestamp:100,health:{sampledAt:100,serial:'CAM123',capture:'IDLE'},ownedId:null};
    expect(()=>requireCameraReady(state,status,'CAM123',100,200)).not.toThrow();
    for(const [d,s,id,now] of [
        [{...state,camera:'disconnected'},status,'CAM123',200],
        [state,null,'CAM123',200],[state,status,'OTHER',200],[state,status,'CAM123',10100],
        [state,{...status,health:{...status.health,capture:'RECORDING'}},'CAM123',200],
        [state,{...status,ownedId:'owned'},'CAM123',200],[state,{...status,operation:'sync_recordings'},'CAM123',200],
        [{...state,session:'active'},status,'CAM123',200],[{...state,stream:'error'},status,'CAM123',200],
    ]) expect(()=>requireCameraReady(d,s,id,100,now)).toThrow();
    expect(()=>requireIdleState(null)).toThrow();
});
const names=['preflight','quiesce','verifyReleased','backupStopped','install','verifyInstalled','startControl','restoreConnection','verifyReady'];
test('all failures stop the update sequence without claiming ready or starting capture',async()=>{
    for(let failed=0;failed<names.length;failed++){
        const trace=[];const steps=Object.fromEntries(names.map((name,i)=>[name,async()=>{trace.push(name);if(i===failed)throw Error('injected');return true;} ]));
        await expect(updateSequence(steps)).rejects.toThrow('injected');
        expect(trace).toEqual(names.slice(0,failed+1));
    }
});
test('successful update verifies restored connection; explicit Disconnect is never undone',async()=>{
    for(const restore of [true,false]){
        const trace=[];const steps=Object.fromEntries(names.map(name=>[name,async(value)=>{trace.push(name);if(name==='verifyReady')expect(value).toBe(restore);return restore;} ]));
        expect(await updateSequence(steps)).toBe(restore);
        expect(trace).toEqual(names.filter(n=>restore||n!=='restoreConnection'));
    }
});
test('only live USB descriptors block replacement; unreadable inspection never proves release',async()=>{
    const {hasLiveUsbDescriptors}=await import('./update-phone-policy.mjs');
    expect(hasLiveUsbDescriptors('total 0\nlrwx 12 -> /dev/bus/usb/002/003')).toBe(true);
    expect(hasLiveUsbDescriptors('total 0\nlrwx 12 -> /dev/bus/usb/002/009 (deleted)')).toBe(false);
    expect(hasLiveUsbDescriptors('total 0\nlrwx 12 -> /dev/bus/usb/002/009 (deleted)\nlrwx 13 -> /dev/bus/usb/002/003')).toBe(true);
    expect(()=>hasLiveUsbDescriptors('ls: permission denied')).toThrow();
});
test('repointing happens only after release and backup, before installation', async () => {
    const trace = []; const steps = Object.fromEntries([...names, 'repoint'].map(name => [name, async () => { trace.push(name); return true; }]));
    await updateSequence(steps);
    expect(trace.slice(3, 6)).toEqual(['backupStopped', 'repoint', 'install']);
    for (let failed = 0; failed < names.length; failed++) { // a failure before repoint never edits the server
        const seen = []; const s = Object.fromEntries([...names, 'repoint'].map((name, i) => [name, async () => { seen.push(name); if (name === names[failed]) throw Error('x'); return true; }]));
        await expect(updateSequence(s)).rejects.toThrow('x');
        expect(seen.includes('repoint')).toBe(failed > names.indexOf('backupStopped'));
    }
});
test('only the server preference changes; configuration ignores runtime cursors', async () => {
    const { withServerUrl, validServerOrigin, configuration } = await import('./update-phone-policy.mjs');
    const xml = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <string name="pref_shared_secret">k@y</string>\n    <string name="pref_wizard_server_url">wss://174.138.77.90.sslip.io</string>\n    <boolean name="pref_usb_attach_suppressed" value="false" />\n    <long name="pref_diagnostic_acked_abc" value="5" />\n</map>\n`;
    const next = withServerUrl(xml, 'wss://wozway.farlab.me');
    expect(next).toBe(xml.replace('wss://174.138.77.90.sslip.io', 'wss://wozway.farlab.me'));
    for (const bad of ['https://wozway.farlab.me', 'wss://wozway.farlab.me/', 'wss://wozway.farlab.me/x', 'wss://u:p@h.example', 'ws://h.example', 'wss://h.example?x=1'])
        expect(validServerOrigin(bad)).toBe(false);
    expect(() => withServerUrl('<map/>', 'wss://wozway.farlab.me')).toThrow();
    expect(() => withServerUrl(xml + xml, 'wss://wozway.farlab.me')).toThrow();
    const running = next.replace('<long name="pref_diagnostic_acked_abc" value="5" />', '<long name="pref_diagnostic_acked_abc" value="9" />\n    <long name="pref_diagnostic_acked_new" value="2" />\n    <string name="pref_archive_url">https://a.example</string>');
    expect(configuration(running)).toBe(configuration(next));
    expect(configuration(next.replace('value="false"', 'value="true"'))).not.toBe(configuration(next));
    expect(configuration(next)).not.toBe(configuration(xml));
});
test('any X5: readiness needs a reported identity, and the same one only when a camera was seen before', async () => {
    const { requireCameraReady } = await import('./update-phone-policy.mjs');
    const state = { camera: 'connected', stream: 'idle', session: 'idle' };
    const status = { timestamp: 100, health: { sampledAt: 100, serial: 'IAHEA2511WE4TS', capture: 'IDLE' }, ownedId: null };
    expect(() => requireCameraReady(state, status, null, 100, 200)).not.toThrow();
    expect(() => requireCameraReady(state, status, 'IAHEA2511WE4TS', 100, 200)).not.toThrow();
    expect(() => requireCameraReady(state, status, 'IAHEA2501KSJW4', 100, 200)).toThrow();
    expect(() => requireCameraReady(state, { ...status, health: { ...status.health, serial: '' } }, null, 100, 200)).toThrow();
});
