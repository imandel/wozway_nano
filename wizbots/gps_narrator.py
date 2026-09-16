# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16"]
# ///
"""
gps_narrator.py — Speak messages as the user passes through GPS waypoints.

Loads a CSV of waypoints and speaks each one once when the user is within range.
Waypoints are consumed in order, like turn-by-turn directions.

Usage:
    uv run gps_narrator.py --server localhost:3002 --csv route.csv

CSV format:
    lat,lng,radius_m,message
    42.4442,-76.4813,20,Turn left onto State Street
    42.4438,-76.4801,15,The library is on your right
"""

import argparse
import asyncio
import csv
import math

from wozway import WizardClient


def haversine_m(lat1, lng1, lat2, lng2):
    """Distance in meters between two GPS points."""
    R = 6_371_000
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp/2)**2 + math.cos(p1) * math.cos(p2) * math.sin(dl/2)**2
    return R * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def load_waypoints(path):
    waypoints = []
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            waypoints.append({
                "lat": float(row["lat"]),
                "lng": float(row["lng"]),
                "radius": float(row["radius_m"]),
                "message": row["message"].strip(),
            })
    print(f"Loaded {len(waypoints)} waypoints")
    return waypoints


async def main():
    parser = argparse.ArgumentParser(description="GPS waypoint narrator")
    parser.add_argument("--server", default="localhost:3002")
    parser.add_argument("--csv", required=True)
    args = parser.parse_args()

    waypoints = load_waypoints(args.csv)

    async with WizardClient(args.server) as client:
        current = 0

        async for data in client.sensor_updates():
            loc = data.get("location")
            if not loc or current >= len(waypoints):
                continue

            wp = waypoints[current]
            dist = haversine_m(loc["lat"], loc["lng"], wp["lat"], wp["lng"])

            if dist <= wp["radius"]:
                # Consume before sending: an interrupted send may have arrived.
                current += 1
                try:
                    await client.speak(wp["message"])
                except ConnectionError:
                    print("Waypoint speech dropped/uncertain; not replaying")
                if current >= len(waypoints):
                    print("All waypoints reached.")


if __name__ == "__main__":
    asyncio.run(main())
