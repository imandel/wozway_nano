import { afterEach, expect, test } from 'bun:test';
import { RoomEvent, RemoteTrackPublication } from 'livekit-client';
import { createLiveViewer } from '../frontend/live-viewer.js';
const tick=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
class Element extends EventTarget {
    textContent='';innerHTML='';dataset={};disabled=false;srcObject=null;videoWidth=0;videoHeight=0;
    querySelectorAll(){return [];}setAttribute(){}removeAttribute(){}pause(){}load(){}append(){}remove(){}play(){return Promise.resolve();}
}
let cleanup=()=>{};afterEach(()=>cleanup());
async function fixture({phone=true,pendingPermission=false,blocked=false,pendingUnlock=false,monitor=false}={}) {
    const original={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch};
    Object.assign(globalThis,{window:new EventTarget(),document:Object.assign(new EventTarget(),{hidden:false,createElement:()=>new Element()})});
    const nodes=new Map(),video=new Element(),participant={identity:'phone'};
    const root={querySelector:id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);}};
    let room,acquires=0,publishes=0,stops=0,resolvePermission,resolveAudio;
    const media=Object.assign(new EventTarget(),{enabled:true}),track={mediaStreamTrack:media,stop(){stops++;}};
    class FakeRoom {
        canPlaybackAudio=!blocked;
        startAudio(){if(pendingUnlock)return new Promise(resolve=>{resolveAudio=()=>{this.canPlaybackAudio=true;resolve();};});this.canPlaybackAudio=true;return Promise.resolve();}
        state='connecting';name='live/stream';remoteParticipants=new Map(phone?[['phone',participant]]:[]);listeners=new Map();
        localParticipant={identity:'viewer',publishTrack(){publishes++;return Promise.resolve();},unpublishTrack(){return Promise.resolve();}};
        constructor(){room=this;}
        on(name,fn){const previous=this.listeners.get(name);this.listeners.set(name,(...args)=>{previous?.(...args);fn(...args);});return this;}removeAllListeners(){this.listeners.clear();}
        connect(url,token,options){this.options=options;this.state='connected';return Promise.resolve();}disconnect(){this.state='disconnected';return Promise.resolve();}
        emit(name,...args){this.listeners.get(name)?.(...args);}
    }
    globalThis.fetch=async()=>({ok:true,json:async()=>({url:'wss://media.invalid',token:'ephemeral',room:'live/stream',identity:'viewer'})});
    const acquireMicrophone=()=>{acquires++;return pendingPermission?new Promise(resolve=>{resolvePermission=resolve;}):Promise.resolve(track);};
    const optics=[],invalidations=[],levels=[];
    const viewer=createLiveViewer({root,video,monitor,RoomClass:FakeRoom,acquireMicrophone,renderer:()=>({setMode(){},calibrate(){},dispose(){},applyPreviewCalibration(c){optics.push(c);},applyCameraUp(u){levels.push(u);},invalidateOrientation(){invalidations.push(true);}})});
    cleanup=()=>{viewer.dispose();Object.assign(globalThis,original);};
    await viewer.setKey('synthetic-key');
    const button=nodes.get('#talk');
    const press=()=>button.dispatchEvent(Object.assign(new Event('keydown'),{key:' ',repeat:false}));
    const release=()=>button.dispatchEvent(Object.assign(new Event('keyup'),{key:' '}));
    function subscribeAudio() {
        let audio;const remote={kind:'audio',attach(node){audio=node;},detach(){},getRTCStatsReport:async()=>new Map()};
        room.emit(RoomEvent.TrackSubscribed,remote,null,participant);
        return {track:remote,get audio(){return audio;}};
    }
    return {viewer,video,nodes,optics,invalidations,levels,get room(){return room;},button,track,participant,press,release,subscribeAudio,resolveAudio:()=>resolveAudio(),get acquires(){return acquires;},get publishes(){return publishes;},get stops(){return stops;},resolvePermission(){resolvePermission(track);}};
}
test('empty media room cannot start microphone; phone arrival enables and departure disables future holds',async()=>{
    const f=await fixture({phone:false});expect(f.button.disabled).toBe(true);f.press();await tick();expect(f.acquires).toBe(0);
    f.room.remoteParticipants.set('another-wizard',{identity:'another-wizard'});f.room.emit(RoomEvent.ParticipantConnected,{identity:'another-wizard'});expect(f.button.disabled).toBe(true);
    f.room.remoteParticipants.set('phone',f.participant);f.room.emit(RoomEvent.ParticipantConnected,f.participant);expect(f.button.disabled).toBe(false);
    f.press();await tick();expect(f.publishes).toBe(1);expect(f.button.dataset.state).toBe('talking');
    // Even if the SDK map removal follows its event, the explicit departure must fail closed.
    f.room.emit(RoomEvent.ParticipantDisconnected,f.participant);expect(f.button.disabled).toBe(true);expect(f.track.mediaStreamTrack.enabled).toBe(false);
    f.release();f.press();await tick();expect(f.acquires).toBe(1);
    f.room.remoteParticipants.delete('phone');
});
test('decoder error really stops a held published microphone and surfaces the failure',async()=>{
    const f=await fixture();f.press();await tick();expect(f.track.mediaStreamTrack.enabled).toBe(true);expect(f.publishes).toBe(1);
    f.video.dispatchEvent(new Event('error'));expect(f.track.mediaStreamTrack.enabled).toBe(false);expect(f.stops).toBeGreaterThan(0);expect(f.button.dataset.state).toBe('idle');expect(f.nodes.get('#viewer-error').textContent).toContain('Talk released');
});
test('decoder error or phone departure during pending permission prevents late publication',async()=>{
    const f=await fixture({pendingPermission:true});f.press();await tick();expect(f.acquires).toBe(1);
    f.video.dispatchEvent(new Event('error'));f.room.emit(RoomEvent.ParticipantDisconnected,f.participant);f.resolvePermission();await tick();
    expect(f.publishes).toBe(0);expect(f.track.mediaStreamTrack.enabled).toBe(false);expect(f.button.disabled).toBe(true);
});
test('reconnect gates holds even before SDK state changes, then checks phone presence again',async()=>{
    const f=await fixture();f.press();await tick();f.room.emit(RoomEvent.Reconnecting);expect(f.button.disabled).toBe(true);expect(f.track.mediaStreamTrack.enabled).toBe(false);
    f.release();f.press();await tick();expect(f.acquires).toBe(1);
    f.room.remoteParticipants.delete('phone');f.room.emit(RoomEvent.Reconnected);expect(f.button.disabled).toBe(true);
    f.room.remoteParticipants.set('phone',f.participant);f.room.emit(RoomEvent.ParticipantConnected,f.participant);expect(f.button.disabled).toBe(false);
});
test('track change refreshes gate from authoritative participant map; visibility also disables holds',async()=>{
    const f=await fixture();expect(f.button.disabled).toBe(false);
    f.room.remoteParticipants.delete('phone');f.room.emit(RoomEvent.TrackUnpublished);expect(f.button.disabled).toBe(true);
    f.room.remoteParticipants.set('phone',f.participant);f.room.emit(RoomEvent.ParticipantConnected,f.participant);expect(f.button.disabled).toBe(false);
    document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));expect(f.button.disabled).toBe(true);
    document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));expect(f.button.disabled).toBe(false);
});
test('user mute survives PTT release, reconnect and newly subscribed phone audio',async()=>{
    const f=await fixture(),first=f.subscribeAudio(),sound=f.nodes.get('#listen');
    expect(sound.textContent).toBe('Mute');expect(first.audio.muted).toBe(false);
    sound.dispatchEvent(new Event('click'));expect(first.audio.muted).toBe(true);expect(sound.textContent).toBe('Unmute');
    f.press();await tick();f.release();expect(first.audio.muted).toBe(true);
    f.room.emit(RoomEvent.Reconnecting);f.room.emit(RoomEvent.Reconnected);
    const next=f.subscribeAudio();expect(next.audio.muted).toBe(true);
    sound.dispatchEvent(new Event('click'));await tick();expect(sound.textContent).toBe('Mute');expect(first.audio.muted).toBe(false);expect(next.audio.muted).toBe(false);
});
test('talking never silences the car; only an explicit listener mute does',async()=>{
    const f=await fixture(),remote=f.subscribeAudio(),sound=f.nodes.get('#listen');
    // Full duplex: capture-side echo cancellation handles the loop, so a wizard hears an interruption.
    f.press();await tick();expect(remote.audio.muted).toBe(false);f.release();expect(remote.audio.muted).toBe(false);
    f.press();await tick();sound.dispatchEvent(new Event('click'));expect(remote.audio.muted).toBe(true);
    f.release();expect(remote.audio.muted).toBe(true);expect(sound.textContent).toBe('Unmute');
    sound.dispatchEvent(new Event('click'));expect(remote.audio.muted).toBe(false);
});
test('autoplay unlock only appears when blocked and stale completion cannot change a replacement room',async()=>{
    const f=await fixture({blocked:true,pendingUnlock:true}),sound=f.nodes.get('#listen');
    expect(sound.textContent).toBe('Enable sound');sound.dispatchEvent(new Event('click'));expect(sound.disabled).toBe(true);
    await f.viewer.setKey('replacement');expect(sound.textContent).toBe('Enable sound');expect(sound.disabled).toBe(false);
    f.resolveAudio();await tick();expect(sound.textContent).toBe('Enable sound');
    f.room.canPlaybackAudio=true;f.room.emit(RoomEvent.AudioPlaybackStatusChanged);expect(sound.textContent).toBe('Mute');
});
test('video autoplay refusal stays unlockable even when SDK audio is already allowed',async()=>{
    const f=await fixture(),sound=f.nodes.get('#listen');f.video.play=()=>Promise.reject(new Error('NotAllowed'));
    const videoTrack={kind:'video',attach(video){video.srcObject={};},detach(){}};
    f.room.emit(RoomEvent.TrackSubscribed,videoTrack,null,f.participant);await tick();
    f.room.emit(RoomEvent.AudioPlaybackStatusChanged);expect(sound.textContent).toBe('Enable sound');
    f.video.play=()=>Promise.resolve();sound.dispatchEvent(new Event('click'));await tick();expect(sound.textContent).toBe('Mute');
});
test('single viewer toggle leaves without issuing any camera command and keeps mute preference on rejoin',async()=>{
    const f=await fixture(),toggle=f.nodes.get('#viewer-toggle'),sound=f.nodes.get('#listen');
    sound.dispatchEvent(new Event('click'));expect(toggle.textContent).toBe('Leave view');
    toggle.dispatchEvent(new Event('click'));await tick();expect(toggle.textContent).toBe('Join view');expect(f.button.disabled).toBe(true);
    toggle.dispatchEvent(new Event('click'));await tick();expect(toggle.textContent).toBe('Leave view');expect(f.subscribeAudio().audio.muted).toBe(true);
});
test('a locked microphone keeps the phone audible, exactly like a momentary hold',async()=>{
    const f=await fixture(),remote=f.subscribeAudio(),lock=f.nodes.get('#talk-lock');
    f.press();await tick();expect(remote.audio.muted).toBe(false);   // hold is full duplex
    f.release();expect(remote.audio.muted).toBe(false);
    lock.dispatchEvent(new Event('click'));await tick();
    expect(f.button.dataset.locked).toBe('true');expect(f.button.textContent).toBe('Mic on');
    expect(lock.textContent).toBe('Unlock mic');expect(remote.audio.muted).toBe(false);
    expect(f.subscribeAudio().audio.muted).toBe(false);
    lock.dispatchEvent(new Event('click'));expect(f.button.dataset.locked).toBe('false');expect(f.stops).toBeGreaterThan(0);
});
test('phone departure, reconnect and leaving the viewer all end a locked microphone',async()=>{
    for (const stop of [
        f=>f.room.emit(RoomEvent.ParticipantDisconnected,f.participant),
        f=>f.room.emit(RoomEvent.Reconnecting),
        f=>f.video.dispatchEvent(new Event('error')),
        f=>f.nodes.get('#viewer-toggle').dispatchEvent(new Event('click')),
    ]) {
        const f=await fixture();
        f.nodes.get('#talk-lock').dispatchEvent(new Event('click'));await tick();
        expect(f.track.mediaStreamTrack.enabled).toBe(true);
        stop(f);await tick();
        expect(f.track.mediaStreamTrack.enabled).toBe(false);
        expect(f.button.dataset.locked).toBe('false');
        cleanup();
    }
});
test('a hidden tab keeps a locked conversation but still blocks new holds',async()=>{
    const f=await fixture();
    f.nodes.get('#talk-lock').dispatchEvent(new Event('click'));await tick();
    document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));
    expect(f.track.mediaStreamTrack.enabled).toBe(true);expect(f.button.dataset.locked).toBe('true');
    document.hidden=false;document.dispatchEvent(new Event('visibilitychange'));
    expect(f.track.mediaStreamTrack.enabled).toBe(true);
    f.nodes.get('#talk-lock').dispatchEvent(new Event('click'));
    document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));
    expect(f.button.disabled).toBe(true);f.press();await tick();expect(f.acquires).toBe(1);
    document.hidden=false;
});

test('monitor uses selective subscription and handles the actual SDK void return', async()=>{
    const f=await fixture({monitor:true});
    expect(f.room.options.autoSubscribe).toBe(false);
    const publication=new RemoteTrackPublication('video',{sid:'TR_test',name:'camera',source:1},true);
    expect(publication.setSubscribed(false)).toBeUndefined();
    expect(()=>f.room.emit(RoomEvent.TrackSubscribed,{kind:'video'},publication,f.participant)).not.toThrow();
    expect(f.video.srcObject).toBeNull();
    let audioSubscriptions=0;
    f.room.emit(RoomEvent.TrackPublished,{kind:'audio',setSubscribed(value){if(value)audioSubscriptions++;}},f.participant);
    expect(audioSubscriptions).toBe(1);
});

test('actual live renderer receives only fresh preview calibration matching its subscribed phone track',async()=>{
    const f=await fixture(),calibration={srcWidth:1000,offsetV1:'synthetic'};
    const d={type:'device_state',camera:'connected',stream:'live',videoTrackId:'TR_one',calibration};
    f.viewer.updateDevice(d);expect(f.optics.at(-1)).toBeNull();
    const track={kind:'video',sid:'TR_one',attach(){},detach(){}};
    f.room.emit(RoomEvent.TrackSubscribed,track,{trackSid:'TR_one'},f.participant);expect(f.optics.at(-1)).toEqual(calibration);
    f.viewer.updateDevice({type:'camera_status',calibration:{mediaOffset:'unrelated'}});expect(f.optics.at(-1)).toEqual(calibration);
    f.room.emit(RoomEvent.TrackSubscribed,{...track,sid:'TR_two'},{trackSid:'TR_two'},f.participant);expect(f.optics.at(-1)).toBeNull();
    f.viewer.updateDevice({...d,videoTrackId:'TR_two'});expect(f.optics.at(-1)).toEqual(calibration);
    f.viewer.updateDevice({type:'control_disconnected'});expect(f.optics.at(-1)).toBeNull();
    f.viewer.updateDevice({type:'state_snapshot',timestamp:50000,stateReceivedAt:49000,deviceConnected:true,deviceState:{...d,videoTrackId:'TR_two'}});expect(f.optics.at(-1)).toEqual(calibration);
    f.viewer.updateDevice({type:'state_snapshot',timestamp:50000,stateReceivedAt:100,deviceConnected:true,deviceState:{...d,videoTrackId:'TR_two'}});expect(f.optics.at(-1)).toBeNull();
    f.viewer.updateDevice({...d,videoTrackId:'TR_two',calibration:undefined});expect(f.optics.at(-1)).toBeNull();
    expect(f.invalidations.length).toBeGreaterThan(1);
});

test('live camera level requires matching publication and fresh original snapshot receipt; source changes invalidate manual views',async()=>{
    const f=await fixture(),report={profile:'x5-fisheye-56-v1',status:'ready',up:[1,0,0],cameraTimeMs:1000,alignmentTimeMs:900};
    const d={type:'device_state',camera:'connected',stream:'live',videoTrackId:'TR_level',streamStartTime:1234,cameraUp:report};
    f.viewer.updateDevice(d);expect(f.levels.at(-1)).toBeNull();
    const track={kind:'video',sid:'TR_level',attach(){},detach(){}};
    f.room.emit(RoomEvent.TrackSubscribed,track,{trackSid:'TR_level'},f.participant);expect(f.levels.at(-1)).toEqual(report);
    f.viewer.updateDevice({type:'state_snapshot',timestamp:50000,stateReceivedAt:46000,deviceConnected:true,deviceState:d});expect(f.levels.at(-1)).toBeNull();
    f.viewer.updateDevice({type:'state_snapshot',timestamp:50000,stateReceivedAt:49000,deviceConnected:true,deviceState:d});expect(f.levels.at(-1)).toEqual(report);
    const before=f.invalidations.length;f.viewer.updateDevice({...d,streamStartTime:9999});expect(f.invalidations.length).toBe(before+1);expect(f.levels.at(-1)).toEqual(report);
    f.viewer.updateDevice({type:'control_disconnected'});expect(f.levels.at(-1)).toBeNull();
});

test('quick-remote preview closure releases media and cancels pending microphone permission', async () => {
    const f = await fixture({ pendingPermission: true });
    const owner = f.room;
    f.press(); await tick();
    await f.viewer.leave();
    f.resolvePermission(); await tick();
    expect(owner.state).toBe('disconnected');
    expect(f.publishes).toBe(0);
    expect(f.button.disabled).toBe(true);
    expect(f.video.srcObject).toBeNull();
    expect(f.nodes.get('#viewer-toggle').textContent).toBe('Join view');
    await f.viewer.setKey('synthetic-key');
    expect(f.room).not.toBe(owner);
    expect(f.room.state).toBe('connected');
});

