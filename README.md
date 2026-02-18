# WozWay Nano

## Hardware
- [Pixel 9A](https://store.google.com/product/pixel_9a)
- [Insta360 X5](https://store.insta360.com/product/x5)
- USB-C to C cable with data: I've had the most success with the cable that came with the camera. I need to run a USB tester and see what is configured.

Other android phones should work but have not been tested. Other Insta360 camera models *can* work, but the code needs to be updated.

## Setup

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


> **Optional:** Digital Ocean lets you assign a reserved IP which costs $5/month when not in use, it's free when attached to a droplet. This lets you spin up and tear down a droplet whenever you're running studies without having to reconfigure the android app with a new IP each time. 
> ```bash
>     # Create a reserved IP in the same region
>     doctl compute reserved-ip create --region nyc3
>     # Assign it to your droplet
>     doctl compute reserved-ip-action assign <reserved-ip> <droplet-id>
> ```
 

3.  SSH in and clone the repo

```bash
ssh root@<your-ip>
git clone https://github.com/imandel/wozway_nano.git
cd wozway_nano/server
./setup.sh <your-ip>.nip.io <your-ip>
```
The last line will look like   
`./setup.sh 157.245.218.34.nip.io 157.245.218.34`

4. in a browser go to `https://<your-ip>.nip.io`

![](./assets/empty_wizard.png)

### Phone setup
1. Download the apk from the releases page and [install it on the phone](https://www.lifewire.com/install-apk-on-android-4177185).

2. 


### Camera setup
1. On the camera [remove the USB-C cover](https://www.youtube.com/shorts/xrqxgwF2UeE). It will feel like you are breaking it. You are not.
4. 