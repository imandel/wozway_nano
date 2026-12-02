#!/usr/bin/env bun
// Explicit operator-run, paired-ADB debug update. Never invoked automatically by the app.
import { mkdir, chmod, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { connectionEnabled, requireIdleState, requireCameraReady, hasLiveUsbDescriptors, updateSequence, validServerOrigin, withServerUrl, configuration } from './update-phone-policy.mjs';

async function main() {
    const [device, apkPath, ...flags] = process.argv.slice(2);
    const serverFlag = flags.find(x => x.startsWith('--server-url='));
    const newServer = serverFlag?.slice('--server-url='.length);
    if (!device || !apkPath || flags.some(x => x !== '--allow-historical-uncertain' && x !== serverFlag) || (serverFlag && !validServerOrigin(newServer)))
        throw Error('Usage: bun android_app/tools/update-phone.mjs <adb-device> <apk> [--allow-historical-uncertain] [--server-url=wss://host]');
    const apk = await realpath(apkPath), pkg = 'com.wozway.app';
    const evidence = join(process.env.HOME, '.local/share/wozway-tests', `phone-update-${new Date().toISOString().replace(/[:.]/g,'-')}`);
    await mkdir(evidence, { recursive: true, mode: 0o700 }); await chmod(evidence, 0o700);
    const sdk = process.env.ANDROID_HOME || join(process.env.HOME, process.platform === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk');
    const versions = (await readdir(join(sdk,'build-tools'))).filter(x => /^\d+(\.\d+)+$/.test(x)).sort((a,b) => a.localeCompare(b,undefined,{numeric:true}));
    const tools = join(sdk,'build-tools',versions.at(-1) || 'missing');
    async function run(args, timeoutMs = 30_000) {
        const p = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs });
        const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
        if (code !== 0) {
            await Bun.write(join(evidence,'failed-tool.txt'),err.slice(-65536));
            throw Error(`${args[0].split('/').at(-1)} failed (exit ${code}); inspect ${evidence}/failed-tool.txt before retrying.`);
        }
        return Buffer.from(out);
    }
    const adb = (...args) => run(['adb','-s',device,...args], args[0] === 'install' ? 120_000 : 30_000);
    const broadcast = action => adb('shell','am','broadcast','-n',pkg+'/.DebugCommandReceiver','-a',pkg+'.DEBUG_COMMAND','--es','action',action);
    const prefs = () => adb('exec-out','run-as',pkg,'cat','shared_prefs/'+pkg+'_preferences.xml');
    const xmlValue = (xml, key) => {
        const raw = xml.match(new RegExp(`<string name="${key}">([\\s\\S]*?)</string>`))?.[1];
        if (raw == null) throw Error('Required rig preference missing');
        return raw.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
    };
    const pins = text => [...text.matchAll(/Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)/g)].map(x=>x[1]).sort().join(',');
    const journal = async () => {
        const lines=(await adb('exec-out','run-as',pkg,'find','files/master-journal','-type','f','-exec','sha256sum','{}',';')).toString().trim().split('\n').filter(Boolean);
        if (!lines.every(x=>/^[a-f0-9]{64}  files\/master-journal\/[a-f0-9-]{36}\.json$/.test(x))) throw Error('Journal manifest unreadable');
        return lines.sort().join('\n');
    };
    let socket, state, status, statusAt = 0, diagnostics, seq = 0, statusSeq = 0, stateSeq = 0, diagnosticsSeq = 0;
    let releaseInstance = null;
    let expectedSerial, enabled, beforePreferences, beforeJournal, stoppedPreferences, newVersion, startEpoch = 0;
    // Repointing: the configured server is gone, so the phone cannot be asked about the camera through it.
    // Preflight then relies on what ADB can prove (journal, release receipt, USB descriptors), the server
    // preference is replaced while stopped, and all readiness checks run through the new server.
    let repointing = false;
    async function wait(predicate, ms = 20_000) {
        const end = Date.now()+ms;
        while (Date.now()<end) { if (predicate()) return; await Bun.sleep(100); }
        throw Error('Update/readiness timed out; NOT ready. Inspect saved evidence before retrying.');
    }
    async function connectControl(xml) {
        const url = new URL(xmlValue(xml,'pref_wizard_server_url'));
        if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) throw Error('Authenticated WSS origin required');
        url.searchParams.set('stream', xmlValue(xml,'pref_wizard_stream_path')); url.searchParams.set('type','wizard');
        socket = new WebSocket(url, { headers: { Authorization: `Bearer ${xmlValue(xml,'pref_shared_secret')}` } });
        socket.onmessage = e => {
            const d = JSON.parse(e.data); seq++;
            if (d.type==='ping') socket.send(JSON.stringify({type:'pong'}));
            if (d.type==='state_snapshot') { state=d.deviceState; status=d.cameraStatus; statusAt=0; }
            if (d.type==='device_disconnected' || d.type==='device_connected') { state=null; status=null; statusAt=0; }
            if (d.type==='device_state') { state=d; stateSeq=seq; }
            if (d.type==='camera_status') { status=d; statusAt=Date.now(); statusSeq=seq; }
            if (d.type==='diagnostics') { diagnostics=d.diagnostics; diagnosticsSeq=seq; }
        };
        await wait(()=>socket.readyState===WebSocket.OPEN);
    }
    const command = action => socket.send(JSON.stringify({type:'command',action}));
    const ready = () => { try { requireCameraReady(state,status,expectedSerial,statusAt); return true; } catch { return false; } };
    try {
        const restored = await updateSequence({
            async preflight() {
                const xml = (await prefs()).toString(); beforePreferences=xml; enabled=connectionEnabled(xml);
                expectedSerial=null; // any X5: the camera seen before the update (if connected) is the one expected after it
                repointing = !!newServer && xmlValue(xml,'pref_wizard_server_url') !== newServer;
                await Bun.write(join(evidence,'preferences-before.xml'),xml);
                if (repointing && (await adb('exec-out','run-as',pkg,'ls','shared_prefs')).toString().includes('.bak'))
                    throw Error('A SharedPreferences backup file exists; inspect before editing preferences');
                beforeJournal=await journal(); await Bun.write(join(evidence,'journal-before.sha256'),beforeJournal);
                const badging=(await run([join(tools,'aapt2'),'dump','badging',apk])).toString();
                newVersion=Number(badging.match(/versionCode='(\d+)'/)?.[1]);
                if (badging.match(/^package: name='([^']+)'/m)?.[1] !== pkg || !Number.isSafeInteger(newVersion)) throw Error('APK package/version rejected');
                const currentPath=(await adb('shell','pm','path',pkg)).toString().trim();
                if (!/^package:\/data\/app\/[^\r\n]+\.apk$/.test(currentPath)) throw Error('Installed APK path unavailable');
                const oldApk=join(evidence,'installed-before.apk'); await adb('pull',currentPath.slice(8),oldApk);
                const oldPins=pins((await run([join(tools,'apksigner'),'verify','--print-certs',oldApk])).toString());
                const newPins=pins((await run([join(tools,'apksigner'),'verify','--print-certs',apk])).toString());
                if (!oldPins || oldPins!==newPins) throw Error('APK signer mismatch');
                const installedVersion = repointing
                    ? Number((await adb('shell','dumpsys','package',pkg)).toString().match(/versionCode=(\d+)/)?.[1])
                    : undefined;
                if (!repointing) {
                    await connectControl(xml); command('collect_diagnostics'); command('refresh_camera');
                    await wait(()=>diagnostics && state && (!enabled || statusAt>0 && ready()));
                }
                const currentVersion = repointing ? installedVersion : diagnostics.versionCode;
                if (!Number.isSafeInteger(currentVersion)) throw Error('Installed version unavailable');
                if (newVersion<=currentVersion) throw Error('Update must increase version');
                if (currentVersion>=64) {
                    const receipt=JSON.parse((await adb('exec-out','run-as',pkg,'cat','files/connection-lifecycle.json')).toString());
                    if (receipt.phase!=='running' || !/^[a-f0-9-]{36}$/.test(receipt.instance)) throw Error('Current service lifecycle unavailable');
                    releaseInstance=receipt.instance;
                }
                if (!repointing) {
                    requireIdleState(state);
                    if (!['IDLE','FAILED','SHUTDOWN','CONNECTED'].includes(diagnostics.cameraPhase)) throw Error('Camera cleanup/connection in progress');
                    if (enabled) { requireCameraReady(state,status,null,statusAt); expectedSerial=status.health.serial; }
                } else if (currentVersion < 64) throw Error('Repointing needs the v64+ release receipt');
                const records = (await adb('exec-out','run-as',pkg,'sh','-c','cat files/master-journal/*.json')).toString();
                if (/"phase"\s*:\s*"(preparing|recording|stopping)"/.test(records)) throw Error('Unfinalized journal; update refused');
                if (/"phase"\s*:\s*"uncertain"/.test(records) && !flags.includes('--allow-historical-uncertain'))
                    throw Error('Historical uncertainty requires explicit --allow-historical-uncertain; journal will not be changed');
                return enabled;
            },
            async quiesce() { await broadcast('stop_service'); },
            async verifyReleased() {
                const end=Date.now()+40_000;
                while(Date.now()<end) {
                    const services=(await adb('shell','dumpsys','activity','services',pkg)).toString();
                    if (!/ServiceRecord[^\n]*WozwayService/.test(services)) {
                        // onDestroy is not the SDK barrier. Refuse while this process owns camera USB fds.
                        const pid=(await adb('shell','pidof',pkg)).toString().trim();
                        if (!/^\d+$/.test(pid)) throw Error('App process identity unavailable during cleanup verification');
                        const fds=(await adb('exec-out','run-as',pkg,'ls','-l',`/proc/${pid}/fd`)).toString();
                        if (!hasLiveUsbDescriptors(fds)) {
                            if (!releaseInstance) {
                                // v63 has no durable release receipt. A CONTROL-ONLY start is
                                // refused by its configuration boundary unless old SDK cleanup joined.
                                const barrierEpoch=seq; diagnostics=null; state=null;
                                await broadcast('collect_diagnostics');
                                await wait(()=>stateSeq>barrierEpoch && state,15_000);
                                command('collect_diagnostics');
                                await wait(()=>diagnosticsSeq>barrierEpoch && diagnostics,15_000);
                                if (diagnostics.cameraPhase!=='IDLE' || diagnostics.mediaPhase!=='idle' || diagnostics.sessionPhase!=='idle')
                                    throw Error('Legacy cleanup barrier unconfirmed');
                                // This new service never opens USB: intent remains explicitly suppressed.
                                await broadcast('stop_service');
                                for(let i=0;i<40;i++) {
                                    if (!/ServiceRecord[^\n]*WozwayService/.test((await adb('shell','dumpsys','activity','services',pkg)).toString())) return;
                                    await Bun.sleep(250);
                                }
                                throw Error('Control-only service did not stop');
                            }
                            const receipt=JSON.parse((await adb('exec-out','run-as',pkg,'cat','files/connection-lifecycle.json')).toString());
                            if (receipt.instance!==releaseInstance || receipt.phase==='unconfirmed') throw Error('Native cleanup unconfirmed; APK NOT installed');
                            if (receipt.phase==='released') return;
                        }
                    }
                    await Bun.sleep(500);
                }
                throw Error('Service/USB cleanup unconfirmed; APK NOT installed');
            },
            async backupStopped() {
                if (await journal()!==beforeJournal) throw Error('Journal changed during quiesce; inspect before installation');
                stoppedPreferences=await prefs();
                await Bun.write(join(evidence,'preferences-stopped.xml'),stoppedPreferences);
                await Bun.write(join(evidence,'app-stopped.tar'),await adb('exec-out','run-as',pkg,'tar','-cf','-','shared_prefs','files/master-journal'));
            },
            ...(newServer ? { async repoint() {
                if (!repointing) return;
                const next = withServerUrl(Buffer.from(stoppedPreferences).toString(), newServer);
                const file = 'shared_prefs/'+pkg+'_preferences.xml';
                const p = Bun.spawn(['adb','-s',device,'shell',`run-as ${pkg} sh -c 'cat > ${file}.wozway-new'`], { stdin: Buffer.from(next), stdout: 'pipe', stderr: 'pipe' });
                if (await p.exited !== 0) throw Error('Writing the new preferences failed; original untouched');
                const sum = h => new Bun.CryptoHasher('sha256').update(h).digest('hex');
                const written = (await adb('exec-out','run-as',pkg,'sha256sum',file+'.wozway-new')).toString().split(' ')[0];
                if (written !== sum(next)) throw Error('New preferences did not arrive intact; original untouched');
                await adb('exec-out','run-as',pkg,'mv',file+'.wozway-new',file);
                stoppedPreferences = Buffer.from(next);
                if (!Buffer.from(await prefs()).equals(stoppedPreferences)) throw Error('Preference replacement unconfirmed');
                await Bun.write(join(evidence,'preferences-repointed.xml'),next);
            } } : {}),
            async install() { await Bun.write(join(evidence,'install.txt'),await adb('install','-r',apk)); },
            async verifyInstalled() {
                if (!Buffer.from(await prefs()).equals(stoppedPreferences) || await journal()!==beforeJournal)
                    throw Error('Preference/journal preservation check failed');
                const dump=(await adb('shell','dumpsys','package',pkg)).toString();
                if (!dump.includes(`versionCode=${newVersion} `)) throw Error('Installed version unconfirmed');
            },
            async startControl() {
                if (repointing) await connectControl(Buffer.from(stoppedPreferences).toString());
                state=null; status=null; diagnostics=null; startEpoch=seq;
                await broadcast('collect_diagnostics');
                // A command can precede WSS reconnect; ask again after the phone has reported state.
                await wait(()=>stateSeq>startEpoch && state);
                command('collect_diagnostics');
                await wait(()=>diagnosticsSeq>startEpoch && diagnostics?.versionCode===newVersion);
            },
            async restoreConnection() { startEpoch=seq; status=null; command('connect_camera'); },
            async verifyReady(restore) {
                if (restore) {
                    await wait(()=>stateSeq>startEpoch && state?.camera==='connected',90_000);
                    command('refresh_camera');
                    await wait(()=>statusSeq>startEpoch && statusAt>0 && ready(),20_000);
                    requireCameraReady(state,status,expectedSerial,statusAt);
                } else requireIdleState(state);
                const restoredPreferences=(await prefs()).toString();
                const expected = repointing ? withServerUrl(beforePreferences, newServer) : beforePreferences;
                // Runtime cursors (diagnostic acks, archive receipts, learned archive origin) may change; configuration may not.
                if (connectionEnabled(restoredPreferences)!==enabled || configuration(restoredPreferences)!==configuration(expected)) throw Error('Pre-update preferences/connection intent were not restored');
                if (await journal()!==beforeJournal) throw Error('Journal changed; inspect before testing');
                await Bun.write(join(evidence,'result.json'),JSON.stringify({version:newVersion,cameraReady:restore,
                    connectionIntentRestored:true,journalUnchanged:true,recordingStarted:false,
                    ...(repointing?{server:newServer,preflight:'adb-only (previous server unreachable)'}:{})},null,2));
            },
        });
        console.log(`Installed v${newVersion}. ${restored ? 'Camera identity and fresh IDLE health verified.' : 'Explicitly disconnected state preserved; camera readiness not requested.'} No recording started.\nEvidence: ${evidence}`);
    } finally { socket?.close(); }
}
if (import.meta.main) main().catch(error=>{ console.error(error.message); process.exitCode=1; });
