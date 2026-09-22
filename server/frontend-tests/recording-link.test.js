import { test, expect } from 'bun:test';
import { recordingFromURL, recordingTitle, recordingTimingNotice } from '../frontend/recordings.js';
test('recording deep links accept library identities, not paths or external targets',()=>{
 const id='preview-634ee2bb-096e-49a9-b01f-300a57edf7ff';
 expect(recordingFromURL(`https://rig.example/?key=private&view=console&recording=${id}`)).toBe(id);
 const offline=`offline-preview-${'a'.repeat(64)}`;
 expect(recordingFromURL(`https://rig.example/?recording=${offline}`)).toBe(offline);
 expect(recordingFromURL('https://rig.example/?recording=offline-preview-short')).toBeNull();
 for(const value of ['https://rig.example/','https://rig.example/?recording=../../secret','https://rig.example/?recording=https://other.example/a','bad URL'])expect(recordingFromURL(value)).toBeNull();
});
test('recording links authorize through existing library and never start capture',async()=>{
 const main=await Bun.file(new URL('../frontend/main.js',import.meta.url)).text();
 expect(main).toContain('libraryPanel.open(linkedRecording)');
 const source=await Bun.file(new URL('../frontend/recordings.js',import.meta.url)).text();
 const open=source.split('async open(id)')[1].split('}, pause()')[0];
 expect(open).toContain('await authorize(key,current)');expect(open).not.toContain('sendCommand');expect(open).not.toContain('start_stream');
});
test('offline preview copy distinguishes generation and camera audio from live capture', async () => {
 const record={kind:'offline-preview',status:'complete'};
 expect(recordingTitle(record)).toBe('Offline preview / Ready');
 expect(recordingTimingNotice(record)).toContain('camera audio');
 expect(recordingTimingNotice(record)).toContain('No aligned sensor timeline');
 expect(recordingTitle({kind:'preview',status:'failed'})).toBe('preview / failed');
 const source=await Bun.file(new URL('../frontend/recordings.js',import.meta.url)).text();
 expect(source).toContain("record.kind === 'offline-preview' ? null : createSavedTimeline");
 expect(source).toContain("record.kind === 'offline-preview' ? null : savedPreviewCalibration(record)");
 expect(source).toContain('Play offline preview');
 expect(source).toContain('timeline?.dispose()');
});
test('long recording lists scroll rather than shrink multi-line entries into overlapping rows',async()=>{
 const css=await Bun.file(new URL('../frontend/wizard.css',import.meta.url)).text();
 const rule=css.match(/\.recording-item\s*\{([^}]+)\}/)?.[1]||'';
 expect(rule).toContain('flex-shrink: 0');expect(rule).toContain('overflow-wrap: anywhere');
});
