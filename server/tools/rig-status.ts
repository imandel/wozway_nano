// Operator-only, credential-free output. Run with backend.env loaded; never logs its key.
const action=process.argv[2];if(action&&!['sync_recordings','list_camera_files','collect_diagnostics'].includes(action))throw Error('Unsupported operator action');
const w=new WebSocket('ws://127.0.0.1:3003/?stream=live/stream&type=wizard',{headers:{Authorization:`Bearer ${Bun.env.WIZARD_SHARED_SECRET}`}});
let sent=false;
w.onmessage=e=>{const x=JSON.parse(String(e.data));if(x.type==='ping')w.send(JSON.stringify({type:'pong'}));
if(x.type==='state_snapshot'){
 const d=x.deviceState,c=x.cameraStatus;console.log(JSON.stringify({state:d&&{camera:d.camera,stream:d.stream,session:d.session,phase:d.cameraPhase,error:d.error},camera:c&&{capture:c.health?.capture,owned:c.ownedId,operation:c.operation,ingest:c.ingest,pending:c.pendingSync,inventory:c.inventory,error:c.error}}));
 if(action&&!sent){if(action==='sync_recordings'&&(!d||d.camera!=='connected'||d.stream!=='idle'||d.session!=='idle'||c?.health?.capture!=='IDLE'||c.ownedId||c.operation||Date.now()-c.timestamp>15000))throw Error('Fresh idle required; sync NOT sent');sent=true;w.send(JSON.stringify({type:'command',action}));console.log('Sent',action);}
}
if(x.type==='camera_status')console.log(JSON.stringify({capture:x.health?.capture,operation:x.operation,ingest:x.ingest,inventory:x.inventory,error:x.error}));
};
setTimeout(()=>{w.close();process.exit()},action?10000:2500);
