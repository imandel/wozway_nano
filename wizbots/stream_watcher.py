# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets", "opencv-python", "numpy", "av"]
# ///
"""
stream_watcher.py — Example bot that watches the RTSP video+audio feed.

Periodically grabs a video frame and audio level, does trivial analysis
(brightness, loudness), and speaks observations.

Usage:
    uv run stream_watcher.py --server localhost:3002

Requirements:
    opencv-python, numpy, av (handled by inline deps above)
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
    if rms > 0.15:
        return "It sounds loud around you."

    b, g, r = [float(np.mean(frame[:, :, i])) for i in range(3)]
    dominant = "reddish" if r > g and r > b else "greenish" if g > r and g > b else "bluish"
    loudness = "silent" if rms < 0.01 else "quiet" if rms < 0.05 else "moderate"
    return f"The scene looks {dominant} and {loudness}."


async def main():
    parser = argparse.ArgumentParser(description="RTSP stream watcher example")
    parser.add_argument("--server", default="localhost:3002")
    parser.add_argument("--interval", type=float, default=10.0, help="seconds between observations")
    args = parser.parse_args()

    async with WizardClient(args.server) as client:
        print(f"Watching stream, reporting every {args.interval}s\n")
        await asyncio.sleep(3)

        while True:
            await asyncio.sleep(args.interval)

            frame = client.video_frame()
            if frame is None:
                print("  No video frame yet")
                continue

            rms = client.audio_rms()
            observation = analyze(frame, rms)
            await client.speak(observation)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nStopped.")
