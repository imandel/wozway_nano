# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16"]
# ///
"""
motion_alerts.py — Warn about hard acceleration and speeding.

Watches GPS speed and IMU accelerometer data, speaks a warning when
thresholds are exceeded.

Usage:
    uv run motion_alerts.py --server localhost:3002
    uv run motion_alerts.py --server localhost:3002 --speed-limit 6.7
"""

import argparse
import asyncio
import math
import time

from wozway import WizardClient


def dynamic_accel(accel):
    """Acceleration magnitude with gravity removed."""
    total = math.sqrt(accel[0]**2 + accel[1]**2 + accel[2]**2)
    return abs(total - 9.81)


async def main():
    parser = argparse.ArgumentParser(description="Motion alert bot")
    parser.add_argument("--server", default="localhost:3002")
    parser.add_argument("--speed-limit", type=float, default=13.4, help="m/s (default 13.4 = 30mph)")
    parser.add_argument("--accel-threshold", type=float, default=8.0, help="m/s^2 (default 8.0)")
    parser.add_argument("--cooldown", type=float, default=5.0, help="seconds between alerts")
    args = parser.parse_args()

    print(f"Speed limit: {args.speed_limit:.1f} m/s ({args.speed_limit * 2.237:.0f} mph)")
    print(f"Accel threshold: {args.accel_threshold:.1f} m/s^2")

    last_alert = 0.0

    async with WizardClient(args.server) as client:
        async for data in client.sensor_updates():

            now = time.monotonic()
            if now - last_alert < args.cooldown:
                continue

            loc = data.get("location")
            if loc and loc.get("speed") is not None and loc["speed"] > args.speed_limit:
                mph = loc["speed"] * 2.237
                last_alert = now
                try:
                    await client.speak(f"You're going {mph:.0f} miles per hour. Please slow down.")
                except ConnectionError:
                    print("Alert dropped/uncertain; not retrying")
                continue

            imu = data.get("imu")
            if imu and imu.get("accel"):
                mag = dynamic_accel(imu["accel"])
                if mag > args.accel_threshold:
                    last_alert = now
                    try:
                        await client.speak("Hard acceleration detected.")
                    except ConnectionError:
                        print("Alert dropped/uncertain; not retrying")


if __name__ == "__main__":
    asyncio.run(main())
