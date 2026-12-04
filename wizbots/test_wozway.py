# /// script
# requires-python = ">=3.11"
# dependencies = ["websockets>=15,<16", "httpx>=0.28,<1", "livekit>=1.1.18,<2", "numpy>=1.26,<3", "opencv-python-headless>=4,<5"]
# ///
"""Offline tests: uv run wizbots/test_wozway.py (no server/phone/speech)."""
import asyncio
import json
import math
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from typing import ClassVar
from unittest.mock import AsyncMock, patch

import httpx
import numpy as np
from livekit import rtc
from wozway import (
    WizardClient,
    _audio_level,
    _NoRedirectConnect,
    _parse_server,
    _video_bgr,
    crc8,
    decode_stamp_blocks,
    direction_to_pixel,
    draw_frame_stamp,
    pixel_to_direction,
    read_frame_stamp,
    stamp_block_size,
    stamp_delta,
)

END = object()


async def until(predicate):
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(0.001)


class FakeWS:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.sent = []
        self.closed = False
        self.fail_send = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        msg = await self.incoming.get()
        if msg is END:
            raise StopAsyncIteration
        return msg

    async def send(self, msg):
        self.sent.append(json.loads(msg))
        if self.fail_send:
            raise OSError("simulated failure")

    async def close(self):
        self.closed = True

    def message(self, msg):
        self.incoming.put_nowait(json.dumps(msg))


class FakeRoom:
    instances: ClassVar[list] = []
    connect_gate = None
    connect_started = None

    def __init__(self):
        self.handlers = {}
        self.remote_participants = {}
        self.disconnected = False
        self.joined = False
        self.instances.append(self)

    def on(self, event):
        def decorate(fn):
            self.handlers[event] = fn
            return fn
        return decorate

    def emit(self, event, *args):
        self.handlers[event](*args)

    async def connect(self, url, token, options):
        self.options = options
        if self.connect_started:
            self.connect_started.set()
        if self.connect_gate:
            await self.connect_gate.wait()
        self.joined = True

    async def disconnect(self):
        self.disconnected = True


class FakeStream:
    instances: ClassVar[list] = []

    def __init__(self, track, **kwargs):
        self.queue = asyncio.Queue()
        self.kwargs = kwargs
        self.track = track
        self.closed = False
        self.instances.append(self)

    def __aiter__(self):
        return self

    async def __anext__(self):
        value = await self.queue.get()
        if value is END:
            raise StopAsyncIteration
        return NS(frame=value)

    async def aclose(self):
        self.closed = True


def publication(source, sid="test"):
    return NS(source=source, sid=sid, set_subscribed=lambda value: None)


class URLTests(unittest.TestCase):
    def test_urls(self):
        cases = {
            "localhost:3002": ("ws://localhost:3002/", "http://localhost:3002/api/viewer-credentials"),
            "[::1]:3002/prefix/": ("ws://[::1]:3002/prefix/", "http://[::1]:3002/prefix/api/viewer-credentials"),
            "wss://[2001:4860::1]:443/rig": ("wss://[2001:4860::1]:443/rig/", "https://[2001:4860::1]:443/rig/api/viewer-credentials"),
            "example.com:3002": ("wss://example.com:3002/", "https://example.com:3002/api/viewer-credentials"),
            "https://example.com/base": ("wss://example.com/base/", "https://example.com/base/api/viewer-credentials"),
            "192.168.1.4:3002": ("ws://192.168.1.4:3002/", "http://192.168.1.4:3002/api/viewer-credentials"),
        }
        for value, expected in cases.items():
            control, credentials = _parse_server(value)
            self.assertEqual((control.split("?")[0], credentials.split("?")[0]), expected)
            self.assertIn("stream=live%2Fstream", credentials)

    def test_rejects_unsafe_input(self):
        for value in ("ws://public.example:3002", "http://8.8.8.8", "ws://0.0.0.0", "wss://user:pass@host", "host?secret=key", "host#x", "host?", "host#", "ftp://host", "host:99999", "::1", "", "host\n", "host\\evil", "wss://host:0", "wss://%65xample.com"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                _parse_server(value)
        self.assertTrue(_parse_server("ws://public.example", True)[0].startswith("ws:"))

    def test_auth_required(self):
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(ValueError):
            WizardClient("localhost:3002")
        with patch.dict(os.environ, {"WIZARD_SHARED_SECRET": "env-key"}):
            self.assertEqual(WizardClient("localhost")._secret, "env-key")
            self.assertEqual(WizardClient("localhost", shared_secret="override")._secret, "override")
        for secret in ("", "key\n", "a b"):
            with self.assertRaises(ValueError):
                WizardClient("localhost", shared_secret=secret)

    def test_ws_redirect_never_followed(self):
        error = RuntimeError("redirect")
        self.assertIs(_NoRedirectConnect.process_redirect(None, error), error)

    def test_official_sdk_synthetic_conversion(self):
        frame = rtc.VideoFrame(2, 1, rtc.VideoBufferType.RGBA, bytes([255, 0, 0, 255, 0, 0, 255, 255]))
        bgr = _video_bgr(frame)
        np.testing.assert_array_equal(bgr, [[[0, 0, 255], [255, 0, 0]]])
        self.assertTrue(bgr.flags.c_contiguous)
        bgr[0, 0, 2] = 0
        self.assertEqual(frame.data[0], 255)
        audio = rtc.AudioFrame(np.array([0, 16384, -16384, 0], dtype=np.int16).tobytes(), 48000, 1, 4)
        self.assertAlmostEqual(_audio_level(audio), 0.35355339, places=6)

    def test_watcher_unknown_audio_not_silence(self):
        from stream_watcher import analyze
        frame = np.full((2, 2, 3), 100, dtype=np.uint8)
        self.assertIn("audio is unavailable", analyze(frame, None))
        self.assertIn("silent", analyze(frame, 0.0))
        self.assertIn("loud", analyze(frame, 0.5))


# ---------------------------------------------------------------------------------------------
# Frame stamps and directions (docs/frame-stamp.md), consistent with server/frontend/frame-stamp.js
# and projection-math.js.

STAMPS = (0, 0x12345678, 0xFFFFFFFF, 0x80000001, 3141592653, 1796345239011 % 2**32)


def camera_scene(width, height, seed=1):
    """Busy, coloured, camera-like BGR background."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:height, 0:width].astype(np.float32)
    base = 110 + 60 * np.sin(x / 37 + seed) * np.cos(y / 23 + seed)
    img = np.stack([base + 30 * np.sin(x / 11), base, base + 30 * np.cos(y / 13)], axis=2)
    img += rng.normal(0, 12, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


def codec(img, quality=30):
    """JPEG round trip (8x8 DCT, 4:2:0 chroma): the closest offline stand-in for H.264 damage."""
    import cv2
    ok, data = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, quality])
    assert ok
    return cv2.imdecode(data, cv2.IMREAD_UNCHANGED)


class FrameStampTests(unittest.TestCase):
    def test_spec_vectors_and_block_size(self):
        self.assertEqual(crc8(b"123456789"), 0xF4)
        for stamp, crc in ((0, 0x00), (0x12345678, 0x1C), (0xFFFFFFFF, 0xDE)):
            self.assertEqual(crc8(stamp.to_bytes(4, "big")), crc)
        self.assertEqual([stamp_block_size(h) for h in (960, 1328, 832, 640, 720, 480, 270, 240, 210, 209)],
                         [16, 22, 14, 11, 12, 8, 5, 4, 4, 0])  # 270 -> 5: half up, not banker's
        self.assertEqual(stamp_delta(0xFFFFFF00, 0x40), 0x140)

    def test_bit_layout(self):
        img = draw_frame_stamp(np.zeros((960, 1920), np.uint8), 0x12345678)
        rows = ["".join("1" if img[r * 16 + 8, c * 16 + 8] else "0" for c in range(8)) for r in range(6)]
        self.assertEqual(rows, ["10101010", "00010010", "00110100", "01010110", "01111000", "00011100"])
        self.assertEqual(int(img[96:, :].max()), 0)
        self.assertEqual(int(img[:, 128:].max()), 0)

    def test_round_trip_through_jpeg_blur_and_downscales(self):
        import cv2
        for (w, h) in ((1920, 960), (2656, 1328)):
            for stamp in STAMPS:
                img = draw_frame_stamp(camera_scene(w, h, stamp & 0xFF), stamp)
                self.assertEqual(read_frame_stamp(img), stamp)
                self.assertEqual(read_frame_stamp(cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)), stamp)
                damaged = codec(cv2.GaussianBlur(img, (0, 0), 1.5), 25)
                self.assertEqual(read_frame_stamp(damaged), stamp)
                self.assertEqual(read_frame_stamp(cv2.cvtColor(damaged, cv2.COLOR_BGR2GRAY)), stamp)
                for scale in (3 / 4, 1 / 2, 3 / 8, 1 / 4):
                    small = cv2.resize(damaged, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA)
                    if stamp_block_size(small.shape[0]):
                        self.assertEqual(read_frame_stamp(codec(small, 40)), stamp, (w, h, scale))
                corner = img[:6 * stamp_block_size(h), :8 * stamp_block_size(h)]
                self.assertEqual(read_frame_stamp(corner, frame_height=h), stamp)

    def test_never_guesses(self):
        for seed in range(300):
            self.assertIsNone(read_frame_stamp(camera_scene(128, 96, seed + 1), frame_height=960))
        rng = np.random.default_rng(5)
        accepted = 0
        for _ in range(300):  # valid sync row, random data: CRC-8 lets ~1/256 through
            values = [255, 0] * 4 + list(rng.choice([0, 255], 40))
            accepted += decode_stamp_blocks(values) is not None
        self.assertLess(accepted, 6)
        img = draw_frame_stamp(camera_scene(1920, 960), 0x12345678)
        flipped = img.copy()
        flipped[16:32, 0:16] = 255
        self.assertIsNone(read_frame_stamp(flipped))
        self.assertIsNone(read_frame_stamp((100 + img.astype(np.uint16) * 30 // 255).astype(np.uint8)))  # gap 30 < 40
        self.assertIsNone(read_frame_stamp(255 - img))
        self.assertIsNone(read_frame_stamp(draw_frame_stamp(camera_scene(400, 200), 7, block_size=3)))

    def test_python_and_js_readers_agree(self):
        """Same files through both readers: stamped, degraded, downscaled, damaged and unstamped."""
        import cv2
        bun, repo = shutil.which("bun"), Path(__file__).resolve().parent.parent
        if not bun:
            self.skipTest("bun not installed")
        rng = np.random.default_rng(11)
        cases = []
        with tempfile.TemporaryDirectory() as tmp:
            for i in range(24):
                w, h = ((1920, 960), (2656, 1328), (1440, 720), (960, 480), (720, 360))[i % 5]
                stamp = int(rng.integers(0, 2**32))
                img = camera_scene(w, h, i)
                expected = None
                if i % 6 != 5:
                    draw_frame_stamp(img, stamp)
                    expected = stamp
                if i % 3 == 1:
                    img = codec(cv2.GaussianBlur(img, (0, 0), 1.2), 30)
                if i % 6 == 4:  # damage one data block: CRC must catch it
                    b = stamp_block_size(h)
                    img[2 * b:3 * b, 3 * b:4 * b] = 255 - img[2 * b:3 * b, 3 * b:4 * b]
                    expected = None
                grey = i % 4 == 3
                path = Path(tmp) / f"f{i}.{'pgm' if grey else 'ppm'}"
                cv2.imwrite(str(path), cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if grey else img)
                cases.append((str(path), expected))
            run = subprocess.run([bun, str(repo / "server/tools/read-frame-stamps.ts"), *[p for p, _ in cases]],
                                 capture_output=True, text=True, timeout=60, cwd=repo / "server")
            self.assertEqual(run.returncode, 0, run.stderr)
            js = json.loads(run.stdout)
            for path, expected in cases:
                python = read_frame_stamp(cv2.imread(path, cv2.IMREAD_UNCHANGED))
                self.assertEqual((path, python), (path, expected))
                self.assertEqual((path, js[path]), (path, python))


class DirectionTests(unittest.TestCase):
    def test_lens_axes_and_orientation(self):
        w, h = 1920, 960
        self.assertEqual(pixel_to_direction(480, 480, w, h), (0.0, 0.0))     # front lens centre
        self.assertEqual(pixel_to_direction(1440, 480, w, h), (180.0, 0.0))  # back lens centre
        yaw, pitch = pixel_to_direction(600, 400, w, h)  # right of and above the front centre
        self.assertGreater(yaw, 0)
        self.assertGreater(pitch, 0)
        yaw, _ = pixel_to_direction(1560, 480, w, h)  # right in the back image = left of the camera's back
        self.assertLess(yaw, 0)
        self.assertIsNone(pixel_to_direction(20, 20, w, h))  # stamp corner: outside both lenses
        x, _ = direction_to_pixel(90, 0, w, h)  # 90° of a 200° lens: 0.9 of the radius
        self.assertAlmostEqual(x, 480 + 0.9 * 480)

    def test_round_trip_matches_projection_math(self):
        rng = np.random.default_rng(3)
        for w, h in ((1920, 960), (2656, 1328)):
            for _ in range(500):
                yaw, pitch = rng.uniform(-180, 180), rng.uniform(-89, 89)
                px = direction_to_pixel(yaw, pitch, w, h)
                if px is None:
                    continue
                back = pixel_to_direction(*px, w, h)
                vec = lambda q, p: np.array([math.cos(math.radians(p)) * math.sin(math.radians(q)), math.sin(math.radians(p)),  # noqa: E731
                                             math.cos(math.radians(p)) * math.cos(math.radians(q))])
                self.assertLess(np.linalg.norm(vec(yaw, pitch) - vec(*back)), 1e-9)
        # Same numbers as directionToPackedUV([sin 30°, 0, cos 30°]) in projection-math.js: u = .25 + 30/100 * .25.
        x, y = direction_to_pixel(30, 0, 1920, 960)
        self.assertAlmostEqual(x / 1920, 0.25 + 0.3 * 0.25)
        self.assertAlmostEqual(y, 480)

class AsyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.ws = FakeWS()
        self.connector = AsyncMock(return_value=self.ws)
        self.ws_patch = patch("wozway._NoRedirectConnect", self.connector)
        self.ws_patch.start()
        self.addCleanup(self.ws_patch.stop)
        self.client = WizardClient("localhost:3002", shared_secret="test-secret", sensor_queue_size=2)
        self.addAsyncCleanup(self.client.aclose)

    async def enter(self):
        await self.client.__aenter__()
        return self.client

    def mock_media(self):
        FakeRoom.instances = []
        FakeRoom.connect_gate = FakeRoom.connect_started = None
        FakeStream.instances = []
        for name, value in (("Room", FakeRoom), ("VideoStream", FakeStream), ("AudioStream", FakeStream)):
            p = patch.object(rtc, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.client._credentials = AsyncMock(return_value=("ws://localhost:7880", "fake-token"))

    async def start_media(self):
        self.mock_media()
        await self.enter()
        self.assertIsNone(self.client.video_frame())
        await until(lambda: self.client.media_connected)
        return FakeRoom.instances[-1]

    async def test_control_auth_heartbeat_queue_shutdown(self):
        client = await self.enter()
        self.assertTrue(client.connected)
        kwargs = self.connector.call_args.kwargs
        self.assertEqual(kwargs["additional_headers"], {"Authorization": "Bearer test-secret"})
        self.assertIsNone(kwargs["proxy"])
        self.assertIsNone(client._media_task)
        self.assertNotIn("test-secret", client.uri)
        self.ws.incoming.put_nowait("not json")
        self.ws.message([])
        self.ws.message({"type": "ping"})
        for i in range(4):
            self.ws.message({"type": "sensor_update", "data": {"n": i}})
        await until(lambda: client._sensor_queue.qsize() == 2)
        self.assertEqual(self.ws.sent[0]["type"], "pong")
        updates = client.sensor_updates()
        self.assertEqual(await anext(updates), {"n": 2})
        self.assertEqual(await anext(updates), {"n": 3})
        waiting = asyncio.create_task(anext(updates))
        await asyncio.sleep(0)
        await client.aclose()
        with self.assertRaises(StopAsyncIteration):
            await waiting
        self.assertFalse(client.connected)
        self.assertTrue(self.ws.closed)
        self.assertTrue(client._control_task.done())
        with self.assertRaises(RuntimeError):
            client.video_frame()

    async def test_send_analysis_one_attempt_and_server_errors(self):
        client = await self.enter()
        await client.send_analysis("hands-v1", [{"points": [(12.5, -3.0)], "color": "#ff4d4d"}], frame=3141592653,
                                   data={"score": 0.9}, at=1796345239011)
        self.assertEqual(self.ws.sent[-1], {"type": "analysis", "source": "hands-v1", "kind": "frame", "frame": 3141592653,
                                            "at": 1796345239011, "shapes": [{"points": [[12.5, -3.0]], "color": "#ff4d4d"}],
                                            "data": {"score": 0.9}})
        await client.send_analysis("hands-v1", kind="event", name="picked_up")
        self.assertEqual(self.ws.sent[-1]["kind"], "event")
        self.assertIsNone(self.ws.sent[-1]["frame"])
        self.assertGreater(self.ws.sent[-1]["at"], 1.7e12)  # epoch milliseconds, not seconds
        with self.assertRaises(ValueError):
            await client.send_analysis("big", data={"s": "x" * 17000})
        self.ws.message({"type": "error", "message": "Invalid analysis: source must match\x07", "timestamp": 1})
        await until(lambda: client.last_error is not None)
        self.assertEqual(client.last_error, "Invalid analysis: source must match")
        self.ws.fail_send = True
        sent = len(self.ws.sent)
        with self.assertRaises(ConnectionError):
            await client.send_analysis("hands-v1")
        self.assertEqual(len(self.ws.sent), sent + 1)  # one attempt, no retry
        self.ws.fail_send = False
        self.ws.incoming.put_nowait(END)
        await until(lambda: not client.connected)
        with self.assertRaises(ConnectionError):
            await client.send_analysis("hands-v1")

    async def test_latest_frame_carries_its_stamp_and_frames_skips_backlog(self):
        room = await self.start_media()
        room.emit("track_subscribed", "camera-track", publication(rtc.TrackSource.SOURCE_CAMERA), NS(identity="phone"))
        await until(lambda: FakeStream.instances)
        stream = FakeStream.instances[0]

        def send(stamp):
            rgb = draw_frame_stamp(np.full((256, 512, 3), 90, np.uint8), stamp) if stamp is not None else np.full((256, 512, 3), 90, np.uint8)
            stream.queue.put_nowait(rtc.VideoFrame(512, 256, rtc.VideoBufferType.RGB24, rgb.tobytes()))

        send(1000)
        await until(lambda: self.client.latest_frame() is not None)
        first = self.client.latest_frame()
        self.assertEqual(first.stamp, 1000)
        self.assertIs(self.client.latest_frame(), first)  # same frame: no re-read, no copy
        self.assertFalse(first.image.flags.writeable)
        self.assertTrue(self.client.video_frame().flags.writeable)  # video_frame() still hands out a copy
        frames = self.client.frames(timeout=1)
        self.assertEqual((await anext(frames)).stamp, 1000)
        waiting = asyncio.create_task(anext(frames))
        await asyncio.sleep(0.01)
        self.assertFalse(waiting.done())
        send(1033)
        self.assertEqual((await waiting).stamp, 1033)
        for stamp in (1066, 1100, None):  # arrive while the caller is busy: only the latest is yielded
            send(stamp)
        await until(lambda: self.client._video_seq == 5)
        latest = await anext(frames)
        self.assertEqual((latest.seq, latest.stamp), (5, None))
        self.client._video_at = time.monotonic() - 10  # stale: nothing new within the timeout
        with self.assertRaises(StopAsyncIteration):
            await anext(frames)
        stream.queue.put_nowait(END)

    async def test_control_reconnect_no_speech_replay(self):
        client = await self.enter()
        # Mock-only mutation; never sent to a server.
        await client.speak("mock payload")
        self.ws.incoming.put_nowait(END)
        await until(lambda: not client.connected)
        with self.assertRaises(ConnectionError):
            await client.speak("must not queue")
        second = FakeWS()
        self.connector.return_value = second
        await until(lambda: client.connected)
        self.assertEqual(len(self.ws.sent), 1)
        self.assertEqual(second.sent, [])
        second.fail_send = True
        with self.assertRaises(ConnectionError):
            await client.speak("ambiguous mock send")
        self.assertEqual(len(second.sent), 1)

    async def test_reconnect_backoff_cap(self):
        client = self.client
        client._entered = True
        client._initial = asyncio.get_running_loop().create_future()
        client._initial.set_result(None)  # Exercise post-startup retries.
        self.connector.side_effect = OSError("offline")
        delays = []
        async def fake_sleep(delay):
            delays.append(delay)
            if len(delays) == 7:
                raise asyncio.CancelledError
        with patch("wozway.asyncio.sleep", fake_sleep), self.assertRaises(asyncio.CancelledError):
            await client._control_loop()
        self.assertEqual(delays, [0.5, 1, 2, 4, 8, 8, 8])
        self.assertFalse(client.connected)

    async def test_initial_failure(self):
        self.connector.side_effect = OSError("no network")
        with self.assertRaises(ConnectionError):
            await self.enter()
        self.assertTrue(self.client._control_task.done())
        self.assertFalse(self.client._entered)

    async def test_pending_media_task_cancelled_before_start(self):
        self.mock_media()
        client = await self.enter()
        client.audio_rms()
        await client.aclose()
        self.assertTrue(client._media_task.done())
        self.assertEqual(FakeRoom.instances, [])

    async def test_phone_only_samples_freshness_track_end(self):
        room = await self.start_media()
        self.assertFalse(room.options.auto_subscribe)
        camera = publication(rtc.TrackSource.SOURCE_CAMERA)
        mic = publication(rtc.TrackSource.SOURCE_MICROPHONE, "mic")
        screen = publication(rtc.TrackSource.SOURCE_SCREENSHARE, "screen")
        phone, wizard = NS(identity="phone"), NS(identity="wizard-other")
        room.emit("track_subscribed", "ignored", camera, wizard)
        room.emit("track_subscribed", "ignored", screen, phone)
        await asyncio.sleep(0)
        self.assertEqual(FakeStream.instances, [])
        room.emit("track_subscribed", "camera-track", camera, phone)
        room.emit("track_subscribed", "mic-track", mic, phone)
        await until(lambda: len(FakeStream.instances) == 2)
        video, audio = FakeStream.instances
        self.assertEqual(video.kwargs["capacity"], 1)
        self.assertEqual(audio.kwargs["capacity"], 1)
        video.queue.put_nowait(rtc.VideoFrame(1, 1, rtc.VideoBufferType.RGB24, bytes([50, 100, 150])))
        audio.queue.put_nowait(rtc.AudioFrame(bytes(8), 48000, 1, 4))
        await until(lambda: self.client.video_frame() is not None and self.client.audio_rms() is not None)
        frame = self.client.video_frame()
        np.testing.assert_array_equal(frame, [[[150, 100, 50]]])
        frame[:] = 0
        self.assertEqual(self.client.video_frame()[0, 0, 0], 150)
        self.assertEqual(self.client.audio_rms(), 0.0)  # actual silence, not missing audio
        self.client._video_at = self.client._audio_at = time.monotonic() - 10
        self.assertIsNone(self.client.video_frame())
        self.assertIsNone(self.client.audio_rms())
        video.queue.put_nowait(END)
        audio.queue.put_nowait(END)
        await until(lambda: video.closed and audio.closed)
        self.assertIsNone(self.client._video)
        self.assertIsNone(self.client._audio)
        await self.client.aclose()
        self.assertTrue(room.disconnected)

    async def test_unsubscribe_and_control_disconnect_clear_media(self):
        room = await self.start_media()
        pub, phone = publication(rtc.TrackSource.SOURCE_CAMERA), NS(identity="phone")
        room.emit("track_subscribed", "track", pub, phone)
        await until(lambda: FakeStream.instances)
        stream = FakeStream.instances[0]
        stream.queue.put_nowait(rtc.VideoFrame(1, 1, rtc.VideoBufferType.RGB24, bytes(3)))
        await until(lambda: self.client.video_frame() is not None)
        room.emit("track_unsubscribed", "track", pub, phone)
        self.assertIsNone(self.client.video_frame())
        await until(lambda: stream.closed)
        self.client._audio, self.client._audio_at = 0.5, time.monotonic()
        self.ws.incoming.put_nowait(END)
        await until(lambda: not self.client.connected)
        self.assertIsNone(self.client.audio_rms())
        await until(lambda: room.disconnected)

    async def test_media_reconnect_and_cleared_state(self):
        room = await self.start_media()
        self.client._audio, self.client._audio_at = 0.5, time.monotonic()
        room.emit("reconnecting")
        self.assertFalse(self.client.media_connected)
        self.assertIsNone(self.client.audio_rms())
        await until(lambda: len(FakeRoom.instances) == 2 and self.client.media_connected)
        self.assertTrue(room.disconnected)
        self.assertEqual(self.client._credentials.await_count, 2)

    async def test_join_pending_sdk_connect_before_close(self):
        self.mock_media()
        FakeRoom.connect_gate, FakeRoom.connect_started = asyncio.Event(), asyncio.Event()
        await self.enter()
        self.client.audio_rms()
        await FakeRoom.connect_started.wait()
        closing = asyncio.create_task(self.client.aclose())
        second_close = asyncio.create_task(self.client.aclose())
        await asyncio.sleep(0.01)
        self.assertFalse(closing.done())
        FakeRoom.connect_gate.set()
        await asyncio.gather(closing, second_close)
        room = FakeRoom.instances[0]
        self.assertTrue(room.joined and room.disconnected)
        self.assertTrue(self.client._media_task.done())
        self.assertFalse(self.client.media_connected)

    async def test_cancel_pending_credential_fetch(self):
        self.mock_media()
        began, ended = asyncio.Event(), asyncio.Event()
        async def pending():
            began.set()
            try:
                await asyncio.Event().wait()
            finally:
                ended.set()
        self.client._credentials = pending
        await self.enter()
        self.client.video_frame()
        await began.wait()
        await self.client.aclose()
        self.assertTrue(ended.is_set())
        self.assertTrue(FakeRoom.instances[0].disconnected)

    async def test_credential_wall_deadline_cancels_http(self):
        ended = asyncio.Event()
        async def handler(request):
            try:
                await asyncio.Event().wait()
            finally:
                ended.set()
        original_client, original_timeout = httpx.AsyncClient, asyncio.timeout
        def client_factory(**kwargs):
            return original_client(**kwargs, transport=httpx.MockTransport(handler))
        def short_deadline(seconds):
            self.assertEqual(seconds, 10)
            return original_timeout(0.01)
        with (
            patch.object(httpx, "AsyncClient", client_factory),
            patch("wozway.asyncio.timeout", short_deadline),
            self.assertRaises(TimeoutError),
        ):
            await self.client._credentials()
        self.assertTrue(ended.is_set())

    async def test_phone_departure_and_old_room_events(self):
        room = await self.start_media()
        phone = NS(identity="phone")
        self.client._audio, self.client._audio_at = 0.2, time.monotonic()
        room.emit("participant_disconnected", phone)
        self.assertIsNone(self.client.audio_rms())
        room.emit("disconnected", "network")
        await until(lambda: len(FakeRoom.instances) == 2 and self.client.media_connected)
        self.client._audio, self.client._audio_at = 0.3, time.monotonic()
        room.emit("participant_disconnected", phone)
        room.emit("disconnected", "late old-room event")
        self.assertEqual(self.client.audio_rms(), 0.3)

    async def test_http_credentials_auth_bounds_no_redirect_proxy(self):
        captured = []
        response = {"url": "wss://media.example/rtc", "token": "fake", "room": "live/stream"}
        status = 200
        body = None
        def handler(request):
            captured.append(request)
            return httpx.Response(status, json=response) if body is None else httpx.Response(status, content=body)
        original = httpx.AsyncClient
        def client_factory(**kwargs):
            self.assertEqual(kwargs, {"trust_env": False, "follow_redirects": False, "timeout": 5})
            return original(**kwargs, transport=httpx.MockTransport(handler))
        with patch.object(httpx, "AsyncClient", client_factory):
            self.assertEqual(await self.client._credentials(), ("wss://media.example/rtc", "fake"))
            self.assertEqual(captured[0].headers["Authorization"], "Bearer test-secret")
            self.assertNotIn("test-secret", str(captured[0].url))
            for status in (302, 401, 500):
                before = len(captured)
                with self.assertRaises(ValueError):
                    await self.client._credentials()
                self.assertEqual(len(captured), before + 1)
            status = 200
            body = b" " * (64 * 1024 + 1)
            with self.assertRaisesRegex(ValueError, "too large"):
                await self.client._credentials()
            body = None
            for url in ("ws://public.example", "wss://user:pass@media.example", "wss://media.example?token=x"):
                response["url"] = url
                with self.assertRaises(ValueError):
                    await self.client._credentials()


if __name__ == "__main__":
    unittest.main(verbosity=2)
