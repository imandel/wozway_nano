import { afterEach, expect, test } from 'bun:test';
import { RoomEvent } from 'livekit-client';
import { createLiveViewer } from '../frontend/live-viewer.js';
const tick=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
class Element extends EventTarget {
    textContent='';innerHTML='';dataset={};disabled=false;srcObject=null;videoWidth=0;videoHeight=0;
    querySelectorAll(){return [];}setAttribute(){}removeAttribute(){}pause(){}load(){}append(){}play(){return Promise.resolve();}
}
let cleanup=()=>{};afterEach(()=>cleanup());
async function fixture({phone=true,pendingPermission=false}={}) {
    const original={window:globalThis.window,document:globalThis.document,fetch:globalThis.fetch};
    Object.assign(globalThis,{window:new EventTarget(),document:Object.assign(new EventTarget(),{hidden:false})});
    const nodes=new Map(),video=new Element(),participant={identity:'phone'};
    const root={querySelector:id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);}};
    let room,acquires=0,publishes=0,stops=0,resolvePermission;
    const media=Object.assign(new EventTarget(),{enabled:true}),track={mediaStreamTrack:media,stop(){stops++;}};
    class FakeRoom {
        state='connecting';name='live/stream';remoteParticipants=new Map(phone?[['phone',participant]]:[]);listeners=new Map();
        localParticipant={identity:'viewer',publishTrack(){publishes++;return Promise.resolve();},unpublishTrack(){return Promise.resolve();}};
        constructor(){room=this;}
        on(name,fn){this.listeners.set(name,fn);return this;}removeAllListeners(){this.listeners.clear();}
        connect(){this.state='connected';return Promise.resolve();}disconnect(){this.state='disconnected';return Promise.resolve();}
        emit(name,...args){this.listeners.get(name)?.(...args);}
    }
    globalThis.fetch=async()=>({ok:true,json:async()=>({url:'wss://media.invalid',token:'ephemeral',room:'live/stream',identity:'viewer'})});
    const acquireMicrophone=()=>{acquires++;return pendingPermission?new Promise(resolve=>{resolvePermission=resolve;}):Promise.resolve(track);};
    const viewer=createLiveViewer({root,video,RoomClass:FakeRoom,acquireMicrophone,renderer:()=>({setMode(){},calibrate(){},dispose(){}})});
    cleanup=()=>{viewer.dispose();Object.assign(globalThis,original);};
    await viewer.setKey('synthetic-key');
    const button=nodes.get('#talk');
    const press=()=>button.dispatchEvent(Object.assign(new Event('keydown'),{key:' ',repeat:false}));
    const release=()=>button.dispatchEvent(Object.assign(new Event('keyup'),{key:' '}));
    return {viewer,video,nodes,room,button,track,participant,press,release,get acquires(){return acquires;},get publishes(){return publishes;},get stops(){return stops;},resolvePermission(){resolvePermission(track);}};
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
