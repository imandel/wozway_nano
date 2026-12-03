# /// script
# requires-python = ">=3.11"
# dependencies = ["livekit==1.3.0", "httpx>=0.28,<1", "numpy>=1.26,<3", "opencv-python>=4.9,<5", "segno>=1.6,<2"]
# ///
"""
latency_bench.py — optical glass-to-analyzer latency of the live WozWay video.

A window shows a QR code of the current time (ms), redrawn continuously. Point the camera at it.
The script subscribes to the phone's camera track like any WizBot, stamps each frame the moment
it arrives, decodes the QR off the loop and records arrival − displayed time.

    WIZARD_SHARED_SECRET=… uv run latency_bench.py --server https://wozway.farlab.me --seconds 60

On the Mac that shows the clock, no clock sync is needed. A subscriber elsewhere (rig server, GPU box)
runs with --no-display and --clock-offset-ms (its clock minus the display machine's).

The figure includes the display's own lag (compositor + panel, typically 10–40 ms) and the camera
exposure, so it slightly overstates the pipeline. Results go to --out as CSV plus a summary.
"""

import argparse
import asyncio
import csv
import json
import os
import statistics
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode

import cv2
import httpx
import numpy as np
import segno
from livekit import rtc

STREAM = "live/stream"
PHONE = "phone"


def now_ms() -> float:
    return time.time() * 1000.0


def qr_image(text: str, size: int) -> np.ndarray:
    """White-bordered QR of `text`, nearest-neighbour scaled to about `size` px, grayscale uint8."""
    matrix = np.array(list(segno.make_qr(text, error="m", boost_error=False).matrix_iter(scale=1, border=4)), dtype=np.uint8)
    modules = matrix.shape[0]
    img = np.where(matrix == 1, 0, 255).astype(np.uint8)
    return cv2.resize(img, (size // modules * modules,) * 2, interpolation=cv2.INTER_NEAREST)


class Decoder:
    """QR decode off the event loop. Tries the full frame, then each lens half upscaled."""

    def __init__(self):
        self.local = threading.local()

    def _detector(self):
        if not hasattr(self.local, "d"):
            self.local.d = cv2.QRCodeDetectorAruco() if hasattr(cv2, "QRCodeDetectorAruco") else cv2.QRCodeDetector()
        return self.local.d

    def decode(self, bgr: np.ndarray):
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        h, w = gray.shape
        candidates = [gray] + [cv2.resize(gray[:, x:x + w // 2], None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC) for x in (0, w // 2)]
        for img in candidates:
            text, _, _ = self._detector().detectAndDecode(img)
            if text and text.isdigit():
                return int(text)
        return None


async def credentials(server: str, secret: str):
    url = server.rstrip("/") + "/api/viewer-credentials?" + urlencode({"stream": STREAM})
    async with httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=10) as client:
        r = await client.get(url, headers={"Authorization": "Bearer " + secret})
        r.raise_for_status()
        data = r.json()
    return data["url"], data["token"]


async def run(args):
    secret = os.environ.get("WIZARD_SHARED_SECRET")
    if not secret:
        raise SystemExit("Set WIZARD_SHARED_SECRET (the rig key) in the environment")
    out = Path(args.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    samples, arrivals = [], []
    pool = ThreadPoolExecutor(max_workers=args.workers)
    decoder = Decoder()
    pending = set()
    last_submit = 0.0
    stop = asyncio.Event()
    started = time.monotonic()
    room = rtc.Room()
    stats_before = None

    async def consume(track):
        nonlocal last_submit
        stream = rtc.VideoStream(track, capacity=1, format=rtc.VideoBufferType.BGRA)
        try:
            async for event in stream:
                arrival = now_ms()  # First thing: when this frame reached the analyzer.
                f = event.frame
                t0 = time.perf_counter()
                bgr = np.frombuffer(f.data, dtype=np.uint8).reshape(f.height, f.width, 4)[:, :, :3].copy()
                convert_ms = (time.perf_counter() - t0) * 1000
                arrivals.append(arrival)
                meta = event.metadata
                row = {"arrival_ms": arrival, "frame_ts_us": event.timestamp_us, "width": f.width, "height": f.height,
                       "convert_ms": round(convert_ms, 3),
                       "user_timestamp": meta.user_timestamp if meta is not None and meta.HasField("user_timestamp") else None,
                       "frame_id": meta.frame_id if meta is not None and meta.HasField("frame_id") else None}
                nonlocal_last = last_submit
                if len(pending) < args.workers * 2 and time.monotonic() - nonlocal_last >= 1.0 / args.decode_hz:
                    last_submit = time.monotonic()
                    def job(img=bgr, row=row):
                        t = time.perf_counter()
                        shown = decoder.decode(img)
                        row["decode_ms"] = round((time.perf_counter() - t) * 1000, 2)
                        if shown is not None:
                            row["shown_ms"] = shown - args.clock_offset_ms
                            row["latency_ms"] = round(row["arrival_ms"] - row["shown_ms"], 1)
                        samples.append(row)
                    fut = asyncio.get_running_loop().run_in_executor(pool, job)
                    pending.add(fut)
                    fut.add_done_callback(pending.discard)
                if stop.is_set():
                    break
        finally:
            await stream.aclose()

    @room.on("track_subscribed")
    def subscribed(track, publication, participant):
        if participant.identity == PHONE and publication.source == rtc.TrackSource.SOURCE_CAMERA:
            print(f"Subscribed to phone video ({publication.sid})")
            asyncio.ensure_future(consume(track))

    @room.on("track_published")
    def published(publication, participant):
        if participant.identity == PHONE and publication.source == rtc.TrackSource.SOURCE_CAMERA:
            publication.set_subscribed(True)

    url, token = await credentials(args.server, secret)
    await room.connect(url, token, rtc.RoomOptions(auto_subscribe=False))
    print(f"Joined {STREAM}. Point the camera at the QR window. Running {args.seconds:.0f} s…")
    for p in room.remote_participants.values():
        for pub in p.track_publications.values():
            published(pub, p)

    async def display():
        size = args.qr_px
        cv2.namedWindow("wozway-latency", cv2.WINDOW_NORMAL)
        cv2.resizeWindow("wozway-latency", size + 40, size + 120)
        if hasattr(cv2, "WND_PROP_TOPMOST"):
            cv2.setWindowProperty("wozway-latency", cv2.WND_PROP_TOPMOST, 1)
        while not stop.is_set():
            t = now_ms()
            img = qr_image(str(int(t)), size)
            canvas = np.full((img.shape[0] + 80, img.shape[1]), 255, np.uint8)
            canvas[:img.shape[0]] = img
            cv2.putText(canvas, f"{int(t) % 100000:05d}", (10, img.shape[0] + 60), cv2.FONT_HERSHEY_SIMPLEX, 1.8, 0, 3)
            cv2.imshow("wozway-latency", canvas)
            cv2.waitKey(1)
            await asyncio.sleep(0)

    async def progress():
        while not stop.is_set():
            await asyncio.sleep(5)
            got = [s for s in samples if "latency_ms" in s]
            last = statistics.median(s["latency_ms"] for s in got[-60:]) if got else None
            print(f"  {time.monotonic() - started:5.0f} s  frames {len(arrivals)}  decoded {len(got)}" + (f"  median(last) {last:.0f} ms" if last else ""))

    tasks = [asyncio.ensure_future(progress())]
    if not args.no_display:
        tasks.append(asyncio.ensure_future(display()))
    try:
        await asyncio.sleep(args.seconds)
    finally:
        stop.set()
        try:
            stats = await room.get_rtc_stats()
        except Exception as exc:  # noqa: BLE001 - stats are best effort
            stats = None
            print(f"(rtc stats unavailable: {type(exc).__name__})")
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(*list(pending), return_exceptions=True)
        await room.disconnect()
        pool.shutdown(wait=True)
        if not args.no_display:
            cv2.destroyAllWindows()
    report(args, out, samples, arrivals, stats)


def inbound_video(stats):
    """Pull the subscriber's inbound video counters out of the SDK's stats, whatever their nesting."""
    if stats is None:
        return {}
    from google.protobuf.json_format import MessageToDict
    found = {}
    def walk(node):
        if isinstance(node, dict):
            if node.get("kind") == "video" and ("jitterBufferDelay" in node or "framesDecoded" in node):
                found.update({k: node[k] for k in ("framesDecoded", "framesDropped", "framesReceived", "jitterBufferDelay",
                    "jitterBufferEmittedCount", "totalDecodeTime", "framesPerSecond", "frameWidth", "frameHeight", "decoderImplementation") if k in node})
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
    for item in getattr(stats, "subscriber_stats", []) or []:
        walk(MessageToDict(item))
    rtt = []
    def rtts(node):
        if isinstance(node, dict):
            if "currentRoundTripTime" in node:
                rtt.append(node["currentRoundTripTime"])
            for v in node.values():
                rtts(v)
        elif isinstance(node, list):
            for v in node:
                rtts(v)
    for item in getattr(stats, "subscriber_stats", []) or []:
        rtts(MessageToDict(item))
    if rtt:
        found["subscriberRttMs"] = round(1000 * float(min(rtt)), 1)
    return found


def pct(values, p):
    values = sorted(values)
    return values[min(len(values) - 1, int(round(p / 100 * (len(values) - 1))))] if values else None


def report(args, out, samples, arrivals, stats):
    stamp = time.strftime("%Y%m%dT%H%M%S")
    path = out / f"latency-{stamp}.csv"
    fields = ["arrival_ms", "shown_ms", "latency_ms", "frame_ts_us", "user_timestamp", "frame_id", "width", "height", "convert_ms", "decode_ms"]
    with path.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        for s in sorted(samples, key=lambda s: s["arrival_ms"]):
            w.writerow(s)
    lat = [s["latency_ms"] for s in samples if "latency_ms" in s]
    gaps = np.diff(sorted(arrivals)) if len(arrivals) > 1 else np.array([])
    rtc_in = inbound_video(stats)
    jb = rtc_in.get("jitterBufferDelay"), rtc_in.get("jitterBufferEmittedCount")
    summary = {
        "where": args.label, "server": args.server, "seconds": args.seconds,
        "frames": len(arrivals), "decoded": len(lat),
        "resolution": f"{samples[0]['width']}x{samples[0]['height']}" if samples else None,
        "fps": round(1000 / float(np.median(gaps)), 1) if gaps.size else None,
        "arrival_gap_ms_p50_p99_max": [round(float(np.percentile(gaps, q)), 1) for q in (50, 99, 100)] if gaps.size else None,
        "latency_ms": {"p10": pct(lat, 10), "p50": pct(lat, 50), "p90": pct(lat, 90), "p99": pct(lat, 99), "min": min(lat) if lat else None, "max": max(lat) if lat else None},
        "convert_ms_p50": pct([s["convert_ms"] for s in samples], 50),
        "qr_decode_ms_p50": pct([s["decode_ms"] for s in samples if "decode_ms" in s], 50),
        "frame_metadata_present": any(s.get("user_timestamp") is not None or s.get("frame_id") is not None for s in samples),
        "jitter_buffer_ms_avg": round(1000 * jb[0] / jb[1], 1) if jb[0] is not None and jb[1] else None,
        "decode_ms_avg": round(1000 * rtc_in["totalDecodeTime"] / rtc_in["framesDecoded"], 2) if rtc_in.get("totalDecodeTime") and rtc_in.get("framesDecoded") else None,
        "rtc_inbound": rtc_in,
        "clock_offset_ms": args.clock_offset_ms,
        "csv": str(path),
    }
    (out / f"latency-{stamp}.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


def main():
    ap = argparse.ArgumentParser(description="Optical camera→analyzer latency for the live WozWay video")
    ap.add_argument("--server", default="https://wozway.farlab.me")
    ap.add_argument("--seconds", type=float, default=60)
    ap.add_argument("--label", default="mac", help="where this subscriber runs, for the summary")
    ap.add_argument("--qr-px", type=int, default=820, help="QR size on screen in pixels")
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--decode-hz", type=float, default=10, help="QR decodes per second (keeps the measurement from starving frame intake)")
    ap.add_argument("--no-display", action="store_true", help="subscriber only; the clock is shown elsewhere")
    ap.add_argument("--clock-offset-ms", type=float, default=0.0, help="this machine's clock minus the display machine's")
    ap.add_argument("--out", default="~/.local/share/wozway-tests/latency-bench")
    asyncio.run(run(ap.parse_args()))


if __name__ == "__main__":
    main()
