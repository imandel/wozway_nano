# WozWay Nano

## Migration and improvements

See the [current integration/acceptance checkpoint](docs/migration/acceptance.md), [scoped plan](docs/migration/README.md) and [key findings](docs/migration/findings.md). The baseline is one camera, one packed upload and one viewer; five is a ceiling. SDK 2.1.5, SD-backed Android sessions, LiveKit dashboard/PTT, GPU front/rear/sphere views, preview recording and recording/archive interfaces are implemented locally. Short hardware gates passed; audible audio, cellular media, sustained operation and production cutover remain open. No new droplet deployment or push has occurred.

## Hardware
- [Pixel 9A](https://store.google.com/product/pixel_9a)
- [Insta360 X5](https://store.insta360.com/product/x5)
- USB-C to C cable with data: I've had the most success with the cable that came with the camera. I need to run a USB tester and see what is configured.

Other android phones should work but have not been tested. Other Insta360 camera models *can* work, but the code needs to be updated.

## Current rig setup

- Build/install [`android_app/wozway`](android_app/wozway/README.md), not the old vendor-demo `:app`.
  Update with `adb install -r`; never uninstall to work around signer/version checks.
- In Android, stop the service and open **Rig setup** to set the WSS backend origin, rig key,
  expected full camera serial and stream path. Grant microphone/location/Bluetooth permissions.
  Release builds require secure transport; device-owner management has separate idle/signer guards.
- Connect the camera in Android USB mode. **Start session** confirms SD before publishing;
  **End session** releases media then finalizes only continuously owned capture. Next-session
  quality and later explicit unmetered Wi-Fi sync are Android controls.
- The [field console](server/frontend/VIEWER.md) uses the same rig key. Join/Leave affects only
  the viewer; raw/front/rear/sphere use GPU projection of the same packed track. PTT must be
  verified audibly on the actual phone/BT route.
- Use the [reviewed opt-in server templates](server/deploy/livekit/README.md), with explicit
  deployment approval, private secrets/signing material, storage and rollback. They are not
  an already-deployed service or an unattended installer. Do not run the legacy setup script
  as a migration command. [WizBots](wizbots/README.md) now use authenticated control and LiveKit.

## Legacy setup (SDK 1.9.11 / MediaMTX reference)

The following original instructions are retained for the isolated legacy app. They do **not**
configure the migrated `:wozway` app or new LiveKit stack. In particular, `server/setup.sh` is an
old installer that can replace configuration/services; do not apply it to an existing host.

You will need access to a server with a public IP/Domain. You could also use something like [Tailscale](https://tailscale.com/) or [NetBird](https://netbird.io/) as a more secure alternative. I've tested this with a Digital Ocean Droplet ($18/month) but the process is *generally* the same for Hetzner or AWS/Azure/GCP with the latter requiring a bit more platform specific configuration of firewalls. If you have access to a publicly accessible domain like we do at Cornell, this can be run on a server running Ubuntu. MacOS and other Linux flavors can also work but [setup.sh](./server/setup.sh) will not. You will have to configure each service manually.


### Server Setup
I'll document the process for [Digital Ocean](digitalocean.com) using the command line [`doctl` tool](https://docs.digitalocean.com/reference/doctl/). Make an account, install `doctl` and authenticate with `doctl auth init`



1. Register your ssh key with digital ocean
```bash
doctl compute ssh-key import my-key --public-key-file ~/.ssh/id_ed25519.pub
```
1. Create your droplet, ideally change the region to the [one closest to you](https://docs.digitalocean.com/platform/regional-availability/)

```bash
doctl compute droplet create wizard \
  --region nyc3 \
  --size s-2vcpu-2gb \
  --image ubuntu-24-04-x64 \
  --ssh-keys $(doctl compute ssh-key list --no-header --format ID) \
  --wait
```

Note the IP address in the output

<details>

<summary> Optional: Reserved IP</summary>

Digital Ocean lets you assign a reserved IP which costs $5/month when not in use, it's free when attached to a droplet. This lets you spin up and tear down a droplet whenever you're running studies without having to reconfigure the android app with a new IP each time. 
```bash
# Create a reserved IP in the same region
doctl compute reserved-ip create --region nyc3
# Assign it to your droplet
doctl compute reserved-ip-action assign <reserved-ip> <droplet-id>
```
</details>
 

1.  SSH in and clone the repo

```bash
ssh root@<your-ip>
git clone https://github.com/imandel/wozway_nano.git
cd wozway_nano/server
chmod +x setup.sh
./setup.sh <your-ip>.nip.io <your-ip>
```
The last line will look like   
`./setup.sh 157.245.218.34.nip.io 157.245.218.34`

4. in a browser go to `https://<your-ip>.nip.io`

![](./assets/empty_wizard.png)

5. when you're done with the droplet you can shutdown the droplet 
```bash
doctl compute droplet delete <droplet-id> --force
```

### Phone & Camera Setup
1. Download the apk from the releases page and [install it on the phone](https://www.lifewire.com/install-apk-on-android-4177185).

2. When you open the wozway app for the first time you will get several permissions requests. Allow all.

3. Tap the settings tab on the lower right.
- Set bind mobile network on
- Set server URL to `<your-ip>.nip.io`
- - Set enable wizard remote on. (you may need to toggle this whne you change the server URL)
- Tap battery optimization and select Allow.
- Tap Background Launch Permission to enable accessibility mode.<details><summary>Android will make this step difficult</summary>
You will have to go to Settings > Apps > All apps > wozway > ⋮ menu > allow restricted settings
Do not click wozway in recent apps, you must go through the all apps menu.
Then go back to wozway tap Background Launch Permission to open the accessibility panel and enable wozway there
</details>

4. Plug the camera into the phone with the camera on. You will see a pop up, check the box that says always open and tap okay.
5. Tap the connect tab on the bottom left and tap USB Connect. Wait a moment for the screen to update.
6. Go back to settings and select the bitrate and resolution you want to use for streaming.
7. On the camera [remove the USB-C cover](https://www.youtube.com/shorts/xrqxgwF2UeE). It will feel like you are breaking it. You are not.
8. Plug the phone in
9. Mount in your vehicle or micromobility device.

## Legacy session controls

For the migrated workflow use **Start/End session** above. Guarded camera shutdown/wake is separate.
SDK 2.1.5 reports charging state but exposes no supported charging enable/disable API. A camera
screen equivalent has not been qualified; Android USB-power changes may disrupt the connection.
SDK USB disappearance and electrical power consumption are different observations.

Whenever Enable Wizard Remote is toggled on in the phone settings it should automatically be discoverable to the server. If the phone is on and connected to the internet, the device indicator on the top left of the wizard panel should be green.


The Manage Phrases dialog lets you upload a `txt` file or paste in the box to generate TTS buttons for common phrases. Each phrase should be on a new line. Line's starting with a # will become collapsible sections. 

- Clicking connect on the top left of the wizard interface should both turn the camera on and initiate the handshake between the phone and camera remotely. Phone sensor data including GPS and IMU will begin streaming to the server. 
- Clicking Start Stream will begin streaming 360 video

All data is stored in the recordings directory on the server. later I'll make an interface to browse, download and vizualize past runs in tandem with data.

## WizBots
WizBots let you consume audio, video, and sensor data to automate wizzard interactions. There are a handful of examples but there's no reason these couldn't be made more complex integrating LLMs or video understanding models.