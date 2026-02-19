# WozWay Wizard Bot Examples

Simple scripts that connect to the WozWay server as automated wizards,
react to sensor data and/or the video stream, and speak messages to the user.

All scripts use inline dependencies and run with `uv run` -- no manual install needed.

## Files

- **wozway.py** -- Shared client library. Connects as a wizard, yields sensor data, sends speak commands. Optionally reads video (OpenCV) and audio (PyAV) from RTSP on demand.
- **periodic_prompt.py** -- Asks "Is now a good time?" every 30-120 seconds.
- **gps_narrator.py** -- Reads a CSV of GPS waypoints, speaks each message once as the user passes through.
- **motion_alerts.py** -- Watches speed and acceleration, warns about speeding or hard braking.
- **stream_watcher.py** -- Reads RTSP video+audio, does basic frame/loudness analysis, speaks observations.
- **example_route.csv** -- Sample waypoint file for gps_narrator.

## Usage

```
uv run periodic_prompt.py --server 192.168.1.100:3002
uv run gps_narrator.py --server 192.168.1.100:3002 --csv example_route.csv
uv run motion_alerts.py --server 192.168.1.100:3002 --speed-limit 13.4
uv run stream_watcher.py --server 192.168.1.100:3002
```

The server can be an ip:port (direct) or a domain (via Caddy with TLS).

## Available data

Sensor data (via wizard WebSocket):
- GPS: lat, lng, speed, bearing, altitude, accuracy
- IMU: accel [x,y,z], gyro [x,y,z], mag [x,y,z]

Video+audio (via RTSP, also available over HLS):
- RTSP: rtsp://SERVER:8554/live/stream_web
- HLS: https://DOMAIN/live/stream_web/index.m3u8

## Writing your own

```python
# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets"]
# ///

import asyncio
from wozway import WizardClient

async def main():
    async with WizardClient("localhost:3002") as client:
        async for data in client.sensor_updates():
            if something_interesting(data):
                await client.speak("Watch out!")

asyncio.run(main())
```
