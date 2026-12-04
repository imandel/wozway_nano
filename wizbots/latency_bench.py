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

The subscriber's inbound-rtp video stats (track.get_stats()) are polled every --stats-interval s and
written to latency-<stamp>-rtc.csv as per-interval deltas: jitter buffer delay, target and minimum
delay per frame, frame assembly, decode, freezes, NACKs. The summary's "rtc" block covers the run after
--warmup s; "stutter" counts long gaps between frames reaching the analyzer.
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

# Cumulative inbound-rtp video counters (W3C webrtc-stats names in snake case) we diff between polls.
INBOUND_COUNTERS = (
    "frames_received", "frames_decoded", "frames_dropped", "key_frames_decoded", "jitter_buffer_delay",
    "jitter_buffer_target_delay", "jitter_buffer_minimum_delay", "jitter_buffer_emitted_count", "total_decode_time",
    "total_processing_delay", "total_assembly_time", "frames_assembled_from_multiple_packets", "freeze_count",
    "total_freeze_duration", "pause_count", "total_pause_duration", "total_inter_frame_delay",
    "total_squared_inter_frame_delay", "nack_count", "pli_count", "fir_count", "retransmitted_packets_received",
    "bytes_received")


def now_ms() -> float:
    return time.time() * 1000.0


def qr_image(text: str, size: int) -> np.ndarray:
    """White-bordered QR of `text`, nearest-neighbour scaled to about `size` px, grayscale uint8."""
    matrix = np.array(list(segno.make_qr(text, error="m", boost_error=False).matrix_iter(scale=1, border=4)), dtype=np.uint8)
    modules = matrix.shape[0]
    img = np.where(matrix == 1, 0, 255).astype(np.uint8)
    return cv2.resize(img, (size // modules * modules,) * 2, interpolation=cv2.INTER_NEAREST)


class Decoder:
    """QR decode off the event loop. Tries the --roi crop (if any) upscaled, the full frame, then each lens half upscaled."""

    def __init__(self, roi=None, roi_scale=3.0):
        self.local = threading.local()
        self.roi, self.roi_scale = roi, roi_scale

    def _detector(self):
        if not hasattr(self.local, "d"):
            self.local.d = cv2.QRCodeDetectorAruco() if hasattr(cv2, "QRCodeDetectorAruco") else cv2.QRCodeDetector()
        return self.local.d

    def decode(self, bgr: np.ndarray):
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        h, w = gray.shape
        candidates = []
        if self.roi:
            # The ROI is given in 1920-wide frame pixels; scale it to this frame's size.
            k = w / 1920
            x, y, rw, rh = (int(round(v * k)) for v in self.roi)
            crop = gray[max(0, y):y + rh, max(0, x):x + rw]
            if crop.size:
                candidates.append(cv2.resize(crop, None, fx=self.roi_scale / k, fy=self.roi_scale / k, interpolation=cv2.INTER_CUBIC))
        candidates += [gray] + [cv2.resize(gray[:, x:x + w // 2], None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC) for x in (0, w // 2)]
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
    samples, arrivals, frame_log = [], [], []
    pool = ThreadPoolExecutor(max_workers=args.workers)
    decoder = Decoder(tuple(int(v) for v in args.roi.split(",")) if args.roi else None, args.roi_scale)
    pending = set()
    last_submit = 0.0
    stop = asyncio.Event()
    started = time.monotonic()
    room = rtc.Room()
    rtc_snaps = []  # (monotonic s, inbound snapshot)
    watched = {}

    async def poll_stats(track):
        while True:
            try:
                snap = inbound_snapshot(await track.get_stats())
            except Exception as exc:  # noqa: BLE001 - stats are best effort
                snap = None
                print(f"(track stats unavailable: {type(exc).__name__})")
            if snap:
                rtc_snaps.append((time.monotonic(), snap))
            if stop.is_set():
                return
            await asyncio.sleep(args.stats_interval)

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
                frame_log.append((arrival, event.timestamp_us, f.width))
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
            watched["subscribed"] = time.monotonic()
            asyncio.ensure_future(consume(track))
            watched["stats"] = asyncio.ensure_future(poll_stats(track))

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
        if args.window_pos:
            cv2.moveWindow("wozway-latency", *(int(v) for v in args.window_pos.split(",")))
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
        if "stats" in watched:
            await asyncio.wait({watched["stats"]}, timeout=args.stats_interval + 5)  # lets it take one last snapshot
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(*list(pending), return_exceptions=True)
        await room.disconnect()
        pool.shutdown(wait=True)
        if not args.no_display:
            cv2.destroyAllWindows()
    report(args, out, samples, arrivals, rtc_snaps, watched.get("subscribed"), frame_log)


def inbound_snapshot(stats):
    """The inbound video stream's cumulative counters from track.get_stats(), plus the active pair's RTT."""
    snap, rtts = None, []
    for s in stats:
        kind = s.WhichOneof("stats")
        if kind == "inbound_rtp" and s.inbound_rtp.stream.kind == "video":
            r = s.inbound_rtp
            snap = {k: getattr(r.inbound, k) for k in INBOUND_COUNTERS}
            snap.update(packets_received=r.received.packets_received, packets_lost=r.received.packets_lost,
                        jitter_ms=round(1000 * r.received.jitter, 1), width=r.inbound.frame_width,
                        height=r.inbound.frame_height, decoder=r.inbound.decoder_implementation)
        elif kind == "candidate_pair":
            cp = s.candidate_pair.candidate_pair
            if cp.nominated and cp.current_round_trip_time > 0:
                rtts.append(cp.current_round_trip_time)
    if snap is not None and rtts:
        snap["rtt_ms"] = round(1000 * min(rtts), 1)
    return snap


def interval(a, b, seconds):
    """Per-frame figures between two inbound snapshots (b taken `seconds` after a)."""
    d = {k: b[k] - a[k] for k in INBOUND_COUNTERS + ("packets_received", "packets_lost")}

    def per(total, count, digits=1):
        return round(1000 * d[total] / d[count], digits) if d[count] > 0 else None

    n = d["frames_decoded"]
    mean = d["total_inter_frame_delay"] / n if n > 0 else None
    sd = (max(0.0, d["total_squared_inter_frame_delay"] / n - mean * mean)) ** 0.5 if n > 0 else None
    return {
        "seconds": round(seconds, 2), "frames_decoded": n, "fps": round(n / seconds, 1) if seconds > 0 else None,
        "kbps": round(8 * d["bytes_received"] / seconds / 1000) if seconds > 0 else None,
        "jitter_buffer_ms": per("jitter_buffer_delay", "jitter_buffer_emitted_count"),
        "target_ms": per("jitter_buffer_target_delay", "jitter_buffer_emitted_count"),
        "minimum_ms": per("jitter_buffer_minimum_delay", "jitter_buffer_emitted_count"),
        "assembly_ms": per("total_assembly_time", "frames_assembled_from_multiple_packets"),
        "decode_ms": per("total_decode_time", "frames_decoded", 2),
        "processing_ms": per("total_processing_delay", "frames_decoded"),
        "inter_frame_ms_mean": round(1000 * mean, 1) if mean is not None else None,
        "inter_frame_ms_sd": round(1000 * sd, 1) if sd is not None else None,
        "freezes": d["freeze_count"], "freeze_ms": round(1000 * d["total_freeze_duration"]),
        "pauses": d["pause_count"], "pause_ms": round(1000 * d["total_pause_duration"]),
        "dropped": d["frames_dropped"], "keyframes": d["key_frames_decoded"], "nacks": d["nack_count"],
        "plis": d["pli_count"], "retransmitted_packets": d["retransmitted_packets_received"],
        "packets": d["packets_received"], "lost": d["packets_lost"],
        "jitter_ms": b["jitter_ms"], "rtt_ms": b.get("rtt_ms"), "size": f"{b['width']}x{b['height']}",
    }


def rtc_report(snaps, since, path):
    """Write per-poll deltas to `path`; summarise the snapshots taken from `since` (monotonic s) on."""
    if len(snaps) < 2:
        return None
    rows = [dict(t=round(t1 - snaps[0][0], 1), **interval(a, b, t1 - t0)) for (t0, a), (t1, b) in zip(snaps, snaps[1:])]
    with path.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    kept = [s for s in snaps if s[0] >= since] or snaps[-2:]
    if len(kept) < 2:
        kept = snaps[-2:]
    (t0, a), (t1, b) = kept[0], kept[-1]
    summary = interval(a, b, t1 - t0)
    series = [r for r in rows if r["t"] > kept[0][0] - snaps[0][0] and r["jitter_buffer_ms"] is not None]
    jb = [r["jitter_buffer_ms"] for r in series]
    summary["jitter_buffer_ms_per_poll_p50_p90_max"] = [pct(jb, 50), pct(jb, 90), max(jb)] if jb else None
    summary["target_ms_per_poll_min_max"] = [min(r["target_ms"] for r in series), max(r["target_ms"] for r in series)] if series else None
    summary["jitter_ms_p50_max"] = [pct([s["jitter_ms"] for _, s in kept], 50), max(s["jitter_ms"] for _, s in kept)]
    rtts = [s["rtt_ms"] for _, s in kept if s.get("rtt_ms")]
    summary["rtt_ms_p50"] = pct(rtts, 50)
    summary["decoder"] = b["decoder"]
    summary["csv"] = str(path)
    return summary


def pct(values, p):
    values = sorted(values)
    return values[min(len(values) - 1, int(round(p / 100 * (len(values) - 1))))] if values else None


def report(args, out, samples, arrivals, rtc_snaps, subscribed, frame_log=()):
    stamp = time.strftime("%Y%m%dT%H%M%S")
    if frame_log:  # every frame's arrival, for gap analysis
        with (out / f"latency-{stamp}-frames.csv").open("w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["arrival_ms", "frame_ts_us", "width"])
            w.writerows(frame_log)
    path = out / f"latency-{stamp}.csv"
    fields = ["arrival_ms", "shown_ms", "latency_ms", "frame_ts_us", "user_timestamp", "frame_id", "width", "height", "convert_ms", "decode_ms"]
    with path.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        for s in sorted(samples, key=lambda s: s["arrival_ms"]):
            w.writerow(s)
    # Skip the first --warmup seconds after the first frame: the receiver's delay estimates are still settling.
    settled = (min(arrivals) + 1000 * args.warmup) if arrivals else 0
    lat = [s["latency_ms"] for s in samples if "latency_ms" in s and s["arrival_ms"] >= settled]
    kept = sorted(a for a in arrivals if a >= settled)
    gaps = np.diff(kept) if len(kept) > 1 else np.array([])
    med = float(np.median(gaps)) if gaps.size else 0.0
    rtc_in = rtc_report(rtc_snaps, (subscribed or 0) + args.warmup, out / f"latency-{stamp}-rtc.csv")
    summary = {
        "where": args.label, "server": args.server, "seconds": args.seconds, "warmup_s": args.warmup,
        "frames": len(kept), "decoded": len(lat),
        "resolution": f"{samples[-1]['width']}x{samples[-1]['height']}" if samples else None,
        "fps": round(1000 / med, 1) if med else None,
        "arrival_gap_ms_p50_p99_max": [round(float(np.percentile(gaps, q)), 1) for q in (50, 99, 100)] if gaps.size else None,
        # Stutter as the analyzer sees it: long gaps between frames, and freeze-like gaps (WebRTC's freeze rule:
        # longer than max(3 x typical, typical + 150 ms)).
        "stutter": {"gaps_over_100ms": int((gaps > 100).sum()), "gaps_over_200ms": int((gaps > 200).sum()),
                    "freeze_like": int((gaps > max(3 * med, med + 150)).sum()) if gaps.size else 0,
                    "gap_sd_ms": round(float(np.std(gaps)), 1) if gaps.size else None},
        "latency_ms": {"p10": pct(lat, 10), "p50": pct(lat, 50), "p90": pct(lat, 90), "p99": pct(lat, 99), "min": min(lat) if lat else None, "max": max(lat) if lat else None},
        "convert_ms_p50": pct([s["convert_ms"] for s in samples], 50),
        "qr_decode_ms_p50": pct([s["decode_ms"] for s in samples if "decode_ms" in s], 50),
        "frame_metadata_present": any(s.get("user_timestamp") is not None or s.get("frame_id") is not None for s in samples),
        "jitter_buffer_ms_avg": rtc_in["jitter_buffer_ms"] if rtc_in else None,
        "decode_ms_avg": rtc_in["decode_ms"] if rtc_in else None,
        "rtc": rtc_in,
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
    ap.add_argument("--window-pos", help="x,y of the QR window's top-left corner in screen points (e.g. on a second display)")
    ap.add_argument("--roi", help="x,y,w,h of the QR's area in 1920x960 frame pixels, tried first (upscaled) when the screen is far")
    ap.add_argument("--roi-scale", type=float, default=3.0, help="upscale factor for --roi")
    ap.add_argument("--stats-interval", type=float, default=1.0, help="seconds between inbound-rtp stats polls")
    ap.add_argument("--warmup", type=float, default=5.0, help="seconds after the first frame left out of the summary")
    ap.add_argument("--out", default="~/.local/share/wozway-tests/latency-bench")
    asyncio.run(run(ap.parse_args()))


if __name__ == "__main__":
    main()
