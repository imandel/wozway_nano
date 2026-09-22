import { test, expect } from 'bun:test';
import { recordingFromURL } from '../frontend/recordings.js';
test('recording deep links accept library identities, not paths or external targets',()=>{
 const id='preview-634ee2bb-096e-49a9-b01f-300a57edf7ff';
 expect(recordingFromURL(`https://rig.example/?key=private&view=console&recording=${id}`)).toBe(id);
 for(const value of ['https://rig.example/','https://rig.example/?recording=../../secret','https://rig.example/?recording=https://other.example/a','bad URL'])expect(recordingFromURL(value)).toBeNull();
});
test('recording links authorize through existing library and never start capture',async()=>{
 const main=await Bun.file(new URL('../frontend/main.js',import.meta.url)).text();
 expect(main).toContain('libraryPanel.open(linkedRecording)');
 const source=await Bun.file(new URL('../frontend/recordings.js',import.meta.url)).text();
 const open=source.split('async open(id)')[1].split('}, pause()')[0];
 expect(open).toContain('await authorize(key,current)');expect(open).not.toContain('sendCommand');expect(open).not.toContain('start_stream');
});
