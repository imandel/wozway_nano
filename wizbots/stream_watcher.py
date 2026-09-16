# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16", "livekit>=1.1.18,<2", "httpx>=0.28,<1", "opencv-python-headless>=4,<5", "numpy>=1.26,<3"]
# ///
"""
stream_watcher.py — Example bot that watches the phone LiveKit video+audio feed.

Periodically grabs a video frame and audio level, does trivial analysis
(brightness, loudness), and speaks observations.

Usage:
    uv run stream_watcher.py --server localhost:3002

Requirements:
    Official LiveKit SDK, httpx, OpenCV and numpy (inline deps above)
"""

import argparse
import asyncio

import cv2
import numpy as np
from wozway import WizardClient


def analyze(frame, rms):
    """Returns a short description of what we see/hear."""
    brightness = float(np.mean(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)))

    if brightness < 60:
        return "It looks pretty dark right now."
    if brightness > 200:
        return "It is very bright."
    if rms is not None and rms > 0.15:
        return "It sounds loud around you."

    b, g, r = [float(np.mean(frame[:, :, i])) for i in range(3)]
    dominant = "reddish" if r > g and r > b else "greenish" if g > r and g > b else "bluish"
    if rms is None:
        return f"The scene looks {dominant}; audio is unavailable."
    loudness = "silent" if rms < 0.01 else "quiet" if rms < 0.05 else "moderate"
    return f"The scene looks {dominant} and {loudness}."


async def main():
    parser = argparse.ArgumentParser(description="LiveKit phone stream watcher example")
    parser.add_argument("--server", default="localhost:3002")
    parser.add_argument("--interval", type=float, default=10.0, help="seconds between observations")
    args = parser.parse_args()

    async with WizardClient(args.server) as client:
        print(f"Watching stream, reporting every {args.interval}s\n")
        # Start the shared lazy media task before the first observation.
        client.video_frame()
        client.audio_rms()

        while True:
            await asyncio.sleep(args.interval)

            frame = client.video_frame()
            if frame is None:
                print("  No video frame yet")
                continue

            rms = client.audio_rms()
            observation = analyze(frame, rms)
            try:
                await client.speak(observation)
            except ConnectionError:
                print("  Speech dropped/uncertain; not retrying")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nStopped.")
