# WozWay quickstart

**Start recording, check the picture, and communicate through the rig.**

Use the shared link you were sent; it already includes the rig key. Anyone with that link can control the rig, so share it only with your operators. This guide assumes the rig phone and camera have already been configured.

## 1. Connect and start recording

1. **Open the link in your browser.** It connects automatically. Look for **Phone connected**. On a phone you get the small **quick remote**; on a computer you get the **full console**.
2. **Choose Connect camera if it is shown.** Wait for **Ready** and **SD idle**. If the phone is offline, ask the person with the rig to check its power, network and running WozWay service. The camera must be connected to the rig phone, with an SD card ready.
3. **Choose Start session.** Wait for **SD recording** and **Recording this session**. That confirms the camera is recording to its SD card; a button press alone does not. The action changes to **End session**.
4. **Check the remaining SD time.** Keep an eye on the status during the session. **SD unknown** or **SD unverified** means recording cannot currently be confirmed, not that it has stopped.

Already says **SD recording / Recording this session**? The session is already running; do not start another one.

On the remote, **Open full console** adds your microphone, saved phrases, map and sensors. Switching interfaces does not end recording.

![Quick remote: recording status, start/end action, video check, message field and full-console link.](quickstart-assets/quick-remote.png)

*Illustrative session state. No real key, location or camera footage is included in these screenshots.*

## 2. Open the video and choose your view

- **Quick remote:** expand **Check video**. It joins the viewer automatically.
- **Full console:** the viewer normally joins automatically. If it is disconnected, choose **Join view**.
- Wait for moving video and **Live**. If the browser shows **Enable sound**, select it to allow playback.

**Recording and viewing are separate.** **Join view / Leave view** only affects your browser. Closing **Check video**, leaving the viewer or closing the page does **not** end SD recording. **End session** is the recording stop control.

![Viewer controls above and below the preview: sound, join/leave, view selector and adjustments.](quickstart-assets/view-controls.png)

*Control locations before joining. Sound and microphone controls become available when the viewer and rig are connected.*

### Drag, zoom and switch perspectives

Use the **View** selector below the picture:

- **Front:** one perspective. Drag to look around; zoom is fixed.
- **Back:** the opposite perspective. Drag independently; zoom is fixed.
- **Both:** Front on the left, Back on the right. Drag **inside the pane** you want to adjust. These are the same views you see individually.
- **Sphere:** free look-around. Drag to turn; use the mouse wheel or **Adjust view > Zoom** to zoom.
- **Raw:** the original packed camera image, for checking the source. View adjustments do not change it.

**Front and Back are labels, not automatic road/cabin detection.** Use **Adjust view > Swap front / back** if you want them exchanged.

If the horizon looks wrong, let the camera sit still briefly, then choose **Adjust view > Reset views**. This resumes automatic level when available and restores the default opposite views. Dragging holds manual alignment until you reset. In Sphere, **Reset Sphere** resets only your free-look direction and zoom.

These adjustments change **your view**, not the camera recording or another operator's view. On a keyboard, click the picture and use the **arrow keys** to look around; in Sphere, **+ / −** zoom. 

## 3. Listen, talk or send wizard speech

**Mute / Unmute** above the video controls sound coming **from the rig**. It does not switch off your microphone. Headphones help avoid feedback. On first use, ask someone with the rig to confirm they can hear you or a short test message.

![Speech controls: momentary Hold to talk, persistent Lock mic, and the text-to-speech field and Speak button.](quickstart-assets/speech-controls.png)

### Push to talk — full console

1. Join the viewer and make sure the rig is connected.
2. Press and hold **Hold to talk**. Allow microphone access if the browser asks; after granting permission, press and hold again if needed.
3. Speak when the button says **Talking**. Release to stop transmitting.

Keyboard alternative: focus **Hold to talk**, then hold **Space** or **Enter**. A normal hold stops when you release, switch away from the window/tab or lose the connection.

### Hands-free conversation — full console

Choose **Lock mic** to keep your microphone on. The controls change to **Mic on** and **Unlock mic**. Choose **Unlock mic** to stop.

**A locked mic stays on when you switch tabs.** Do not rely on switching away or pressing **Mute** to silence yourself. Leaving the viewer or losing the connection stops the mic; reconnecting does not automatically turn it back on.

### Wizard speech — either interface

Type in the message field and choose **Speak**, or press **Enter**. The rig phone speaks the text aloud; your microphone is not needed. **Sent · unconfirmed** means the command was sent, not that someone definitely heard it.

In the full console, selecting a **Recent** or **Saved** phrase speaks it **immediately**. Recent contains messages you have sent in this page. To prepare reusable phrases, open **Setup > Phrases**, enter one per line and choose **Save**.

## 4. Finish the session

1. Choose **Unlock mic** if your microphone is locked on.
2. Choose **End session** at the top.
3. Wait for **Ending… / SD finalization** to clear and **SD idle** to appear before unplugging or powering down the rig.

If the connection drops, you cannot confirm completion from the page. Reconnect or ask the person with the rig to check; do not assume closing the tab stopped recording.

Optional: in the full console, open **Recordings > Load recordings** and select a session to review its available preview. SD originals are downloads, not browser-playable previews.

### If something is not working

- **Control disconnected, or no automatic connection:** check your internet connection and reopen the complete shared link. If needed, use **Setup > Rig key > Connect** with the supplied key.
- **Phone offline:** ask the person with the rig to check the phone's network and running WozWay service.
- **No video, stale video or Viewer unavailable:** open **Check video** or retry **Join view**. If **Resume live** is offered, it restarts the upload for the current session. Check **SD recording** separately; a viewer problem does not itself stop SD recording.
- **Hold to talk / Lock mic is greyed out:** use the full console, join the viewer and wait for the rig to be present. If microphone access was denied, allow it in the browser's site permissions.
- **SD unknown / SD unverified:** recording is unconfirmed. Restore the connection or have the rig checked before assuming it is safe to disconnect.

**Remember:** **End session** stops recording. **Leave view** stops watching. **Unlock mic** stops a locked microphone.
