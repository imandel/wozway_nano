# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16"]
# ///
"""
periodic_prompt.py — Ask "Is now a good time?" at random intervals.

Usage:
    uv run periodic_prompt.py --server localhost:3002
"""

import argparse
import asyncio
import random

from wozway import WizardClient


async def main():
    parser = argparse.ArgumentParser(description="Periodic prompt bot")
    parser.add_argument("--server", default="localhost:3002")
    args = parser.parse_args()

    async with WizardClient(args.server) as client:
        while True:
            await asyncio.sleep(random.uniform(30, 120))
            try:
                await client.speak("Is now a good time?")
            except ConnectionError:
                print("Speech dropped/uncertain; waiting for the next scheduled prompt")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nStopped.")
