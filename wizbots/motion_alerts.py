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


class ShakeDetector:
    """Fires once `shakes` samples exceed `threshold` within `window_s`, then cools down for `cooldown_s`."""

    def __init__(self, threshold=8.0, shakes=1, window_s=0.6, cooldown_s=5.0):
        self.threshold, self.shakes, self.window_s, self.cooldown_s = threshold, max(1, shakes), window_s, cooldown_s
        self.hits = []
        self.last_alert = -1e9

    def update(self, mag, now):
        if now - self.last_alert < self.cooldown_s:
            return False
        if mag <= self.threshold:
            return False
        self.hits = [t for t in self.hits if now - t <= self.window_s]
        self.hits.append(now)
        if len(self.hits) >= self.shakes:
            self.hits.clear()
            self.last_alert = now
            return True
        return False


async def main():
    parser = argparse.ArgumentParser(description="Motion alert bot")
    parser.add_argument("--server", default="localhost:3002")
    parser.add_argument("--speed-limit", type=float, default=13.4, help="m/s (default 13.4 = 30mph)")
    parser.add_argument("--no-speed", action="store_true", help="ignore GPS speed (e.g. indoor shake demo)")
    parser.add_argument("--accel-threshold", type=float, default=8.0, help="m/s^2 above gravity (default 8.0)")
    parser.add_argument("--shakes", type=int, default=1, help="samples above threshold within 0.6s to trigger (2 avoids table bumps)")
    parser.add_argument("--accel-prompt", default="Hard acceleration detected.", help="phrase spoken on trigger")
    parser.add_argument("--cooldown", type=float, default=5.0, help="seconds between alerts")
    args = parser.parse_args()

    if not args.no_speed:
        print(f"Speed limit: {args.speed_limit:.1f} m/s ({args.speed_limit * 2.237:.0f} mph)", flush=True)
    print(f"Accel threshold: {args.accel_threshold:.1f} m/s^2 (shakes={args.shakes}) -> \"{args.accel_prompt}\"", flush=True)

    last_speed_alert = -1e9
    detector = ShakeDetector(args.accel_threshold, args.shakes, cooldown_s=args.cooldown)

    async with WizardClient(args.server) as client:
        async for data in client.sensor_updates():
            now = time.monotonic()

            loc = data.get("location")
            if not args.no_speed and now - last_speed_alert >= args.cooldown and loc and loc.get("speed") is not None and loc["speed"] > args.speed_limit:
                mph = loc["speed"] * 2.237
                last_speed_alert = now
                prompt = f"You're going {mph:.0f} miles per hour. Please slow down."
                try:
                    await client.send_analysis("motion", [], kind="event", name="motion.speed", data={"prompt": prompt, "mph": round(mph, 1)})
                    await client.speak(prompt)
                except ConnectionError:
                    print("Alert dropped/uncertain; not retrying", flush=True)
                continue

            imu = data.get("imu")
            if imu and imu.get("accel"):
                mag = dynamic_accel(imu["accel"])
                if detector.update(mag, now):
                    print(f"  motion trigger ({mag:.1f} m/s^2) -> \"{args.accel_prompt}\"", flush=True)
                    try:
                        await client.send_analysis("motion", [], kind="event", name="motion.shake",
                                                   data={"prompt": args.accel_prompt, "accel_ms2": round(mag, 1)})
                        await client.speak(args.accel_prompt)
                    except ConnectionError:
                        print("Alert dropped/uncertain; not retrying", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
