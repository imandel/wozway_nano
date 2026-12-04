# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16", "livekit>=1.1.18,<2", "httpx>=0.28,<1", "numpy>=1.26,<3", "opencv-python-headless>=4,<5"]
# ///
"""
overlay_demo.py — mark the brightest spot of the live video on every console view.

Per received frame: find the brightest blob inside the two lens circles, convert its pixel to a
(yaw, pitch) direction and send a point, a ring and a label with the frame's stamp
(docs/frame-stamp.md), at most --rate times a second. Consoles draw it in Front, Back, Both, Sphere
and Raw, matched to the frame it was computed on. Shine a phone torch at the camera to move it.

    WIZARD_SHARED_SECRET=… uv run overlay_demo.py --server https://wozway.example.com
    uv run overlay_demo.py --server … --dry-run --seconds 20   # analyse and print, send nothing
"""

import argparse
import asyncio
import math
import time

import cv2
import numpy as np
from wozway import WizardClient, pixel_to_direction

SCALE = 4  # analyse at 1/4 size: plenty for a blob, ~1 ms per frame


def lens_mask(width, height, shrink=0.97):
    """255 inside both lens circles (default lens model), 0 elsewhere, including the stamp corner."""
    mask = np.zeros((height, width), np.uint8)
    radius = int(width / 4 * shrink)
    for cx in (width // 4, 3 * width // 4):
        cv2.circle(mask, (cx, height // 2), radius, 255, -1)
    return mask


def ring(yaw, pitch, radius=3.0, points=16):
    """A small circle of directions around (yaw, pitch): shows `line` shapes follow every view."""
    out = []
    for i in range(points + 1):
        t = 2 * math.pi * i / points
        p = max(-89.0, min(89.0, pitch + radius * math.sin(t)))
        y = yaw + radius * math.cos(t) / max(0.05, math.cos(math.radians(p)))
        out.append([round((y + 180) % 360 - 180, 3), round(p, 3)])
    return out


class Brightest:
    def __init__(self):
        self.size = None
        self.mask = None

    def __call__(self, image):
        """(x, y, luma) of the brightest blob, in full-resolution continuous pixel coordinates."""
        h, w = image.shape[:2]
        small = cv2.resize(image, (w // SCALE, h // SCALE), interpolation=cv2.INTER_AREA)
        if self.size != small.shape[:2]:
            self.size, self.mask = small.shape[:2], lens_mask(small.shape[1], small.shape[0])
        grey = cv2.GaussianBlur(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY), (0, 0), 2)
        _, value, _, (x, y) = cv2.minMaxLoc(grey, self.mask)
        return (x + 0.5) * w / small.shape[1], (y + 0.5) * h / small.shape[0], value


async def main():
    parser = argparse.ArgumentParser(description="Brightest-spot overlay demo")
    parser.add_argument("--server", default="localhost:3002")
    parser.add_argument("--rate", type=float, default=20.0, help="results per second at most (15-30 suits the console)")
    parser.add_argument("--source", default="brightest-demo")
    parser.add_argument("--seconds", type=float, default=0, help="stop after this long (0 = run until Ctrl-C)")
    parser.add_argument("--dry-run", action="store_true", help="analyse and print; send nothing")
    args = parser.parse_args()

    find = Brightest()
    interval = 1.0 / args.rate
    stats = {"frames": 0, "stamped": 0, "sent": 0, "failed": 0, "ms": 0.0}
    last_sent = last_report = started = time.monotonic()
    last_error = None

    async with WizardClient(args.server) as client:
        client.latest_frame()  # start media
        print(f"Watching; sending as '{args.source}' at ≤ {args.rate:g}/s{' (dry run)' if args.dry_run else ''}")
        async for frame in client.frames(timeout=10):
            now = time.monotonic()
            if args.seconds and now - started > args.seconds:
                break
            stats["frames"] += 1
            stats["stamped"] += frame.stamp is not None
            if now - last_sent < interval * 0.9:
                continue
            t0 = time.perf_counter()
            h, w = frame.image.shape[:2]
            x, y, value = find(frame.image)
            direction = pixel_to_direction(x, y, w, h)
            stats["ms"] += (time.perf_counter() - t0) * 1000
            last_sent = now
            if direction is None:
                continue
            yaw, pitch = round(direction[0], 3), round(direction[1], 3)
            shapes = [
                {"points": [[yaw, pitch]], "color": "#ffcc00", "size": 6},
                {"line": ring(yaw, pitch), "color": "#ffcc00", "width": 2},
                {"label": f"brightest {value:.0f}", "at": [yaw, max(-90.0, pitch - 5)], "color": "#ffffff"},
            ]
            if args.dry_run:
                stats["sent"] += 1
                if stats["sent"] % max(1, int(args.rate)) == 1:
                    print(f"  frame {frame.stamp}  px ({x:.0f}, {y:.0f})  yaw {yaw:7.2f}  pitch {pitch:6.2f}  luma {value:.0f}")
            else:
                try:
                    await client.send_analysis(args.source, shapes, frame=frame.stamp,
                                               data={"luma": round(value, 1), "px": [round(x, 1), round(y, 1)], "size": [w, h]})
                    stats["sent"] += 1
                except ConnectionError:
                    stats["failed"] += 1
            if client.last_error and client.last_error != last_error:
                last_error = client.last_error
                print(f"  server: {last_error}")
            if now - last_report >= 5:
                done = max(1, stats["sent"] + stats["failed"])
                print(f"{stats['frames']} frames ({stats['stamped']} stamped), {stats['sent']} sent, "
                      f"{stats['failed']} failed, {stats['ms'] / done:.1f} ms per analysis")
                last_report = now
        else:
            print("No video for 10 s; stopping")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nStopped.")
