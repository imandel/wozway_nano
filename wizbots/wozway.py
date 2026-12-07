"""Authenticated WizBot control and lazy, phone-only LiveKit latest samples.

Use inside ``async with WizardClient(server)`` on one asyncio event loop.
See README.md for transport policy, dependencies, and delivery semantics.
"""

import asyncio
import ipaddress
import json
import math
import os
import time
from typing import NamedTuple
from urllib.parse import urlencode, urlsplit, urlunsplit

from websockets.asyncio.client import connect

STREAM_PATH = "live/stream"
PHONE_IDENTITY = "phone"  # server/index.ts publisher identity
_STOP = object()


class _NoRedirectConnect(connect):
    # websockets follows redirects by default, including forwarding custom headers.
    def process_redirect(self, exc):
        return exc


def _local_host(host):
    if host.lower() == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or any(address in ipaddress.ip_network(net) for net in (
        "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10",
    ))


def _base_url(server, allow_insecure=False):
    """No userinfo/query/fragment; explicit ports never imply public cleartext."""
    if not isinstance(server, str) or not server or any(c.isspace() or ord(c) < 32 for c in server):
        raise ValueError("Invalid server URL")
    if any(c in server for c in ("?", "#", "\\")):
        raise ValueError("Server URL must not contain query, fragment, or backslash")
    explicit = "://" in server
    try:
        parts = urlsplit(server if explicit else "//" + server)
        host, port = parts.hostname, parts.port
    except ValueError:
        raise ValueError("Invalid server host/port (bracket IPv6 addresses)") from None
    if not host or parts.username is not None or parts.password is not None or "%" in parts.netloc:
        raise ValueError("Server URL requires a host, without credentials or zone escapes")
    scheme = parts.scheme if explicit else ("ws" if _local_host(host) else "wss")
    scheme = {"http": "ws", "https": "wss"}.get(scheme, scheme)
    if scheme not in ("ws", "wss") or port == 0:
        raise ValueError("Expected an HTTP(S) or WS(S) server with a valid port")
    if scheme == "ws" and not (_local_host(host) or allow_insecure):
        raise ValueError("Public cleartext refused; use TLS or allow_insecure=True for debugging")
    return urlunsplit((scheme, parts.netloc, parts.path.rstrip("/"), "", ""))


def _parse_server(server, allow_insecure=False):
    base = _base_url(server, allow_insecure)
    parts = urlsplit(base)
    control = base + "/?" + urlencode({"stream": STREAM_PATH, "type": "wizard"})
    http_base = urlunsplit(("https" if parts.scheme == "wss" else "http", parts.netloc, parts.path, "", ""))
    credentials = http_base + "/api/viewer-credentials?" + urlencode({"stream": STREAM_PATH})
    return control, credentials


def _video_bgr(frame):
    """Owned, contiguous BGR numpy image; no reference to SDK frame memory."""
    import numpy as np
    from livekit import rtc
    if frame.type == rtc.VideoBufferType.RGB24:
        return np.frombuffer(frame.data, dtype=np.uint8).reshape(frame.height, frame.width, 3)[:, :, ::-1].copy()
    bgra = frame if frame.type == rtc.VideoBufferType.BGRA else frame.convert(rtc.VideoBufferType.BGRA)
    return np.frombuffer(bgra.data, dtype=np.uint8).reshape(bgra.height, bgra.width, 4)[:, :, :3].copy()


# ---------------------------------------------------------------------------------------------
# Frame stamps (docs/frame-stamp.md). Bit-identical to server/frontend/frame-stamp.js: integer luma
# (77R + 150G + 29B + 128) >> 8, integer block sums, threshold compared without division.

STAMP_COLUMNS, STAMP_ROWS, STAMP_MIN_GAP = 8, 6, 40


def stamp_block_size(height):
    """Block size in pixels for a frame of this height; 0 when no stamp is readable (height < 210)."""
    b = math.floor(height / 60 + 0.5)  # round half up (Python's round() is banker's: never use it here)
    return b if b >= 4 else 0


def crc8(data):
    """CRC-8/SMBUS: poly 0x07, init 0, no reflection, no final XOR."""
    crc = 0
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc


def _stamp_window(pitch):
    size = max(2, math.floor(pitch / 2))
    return math.floor((pitch - size) / 2), size


def stamp_pitches(height):
    """Grid pitches to try: the block size, then the exact height/60 when it is not whole (a downscaled
    stream keeps the source block size scaled: 2656x1328 has b = 22, i.e. 5.5 px at 664x332)."""
    b, exact = stamp_block_size(height), height / 60
    return [] if not b else [b, exact] if abs(exact - b) >= 0.1 else [b]


def decode_stamp_blocks(values, area=1):
    """48 block sums (row-major, row 0 = sync) over `area` pixels each -> stamp or None."""
    values = [int(v) for v in values]
    whites, blacks = values[0:8:2], values[1:8:2]
    if min(whites) - max(blacks) < STAMP_MIN_GAP * area:
        return None
    twice = sum(whites) + sum(blacks)  # block is white when 8*v > sum: v > (mean white + mean black) / 2
    if any((8 * v > twice) != (c % 2 == 0) for c, v in enumerate(values[:8])):
        return None
    bits = [1 if 8 * v > twice else 0 for v in values[8:48]]
    stamp = int("".join(map(str, bits[:32])), 2)
    crc = int("".join(map(str, bits[32:])), 2)
    return stamp if crc8(stamp.to_bytes(4, "big")) == crc else None


def read_frame_stamp(image, frame_height=None, block_size=None):
    """Stamp (int, uint32) of a packed frame, or None. Never guesses.

    `image`: H×W×3 BGR (as video_frame()/latest_frame() return), H×W×4 BGRA, or H×W grey uint8.
    It may also be just the top-left corner (≥ 8b × 6b) if `frame_height` is given.
    """
    import numpy as np
    pitches = [block_size] if block_size else stamp_pitches(frame_height or image.shape[0])
    if not pitches:
        return None
    extent = math.ceil(STAMP_COLUMNS * max(pitches))
    region = np.asarray(image[:extent, :extent])
    if region.ndim == 3 and region.shape[2] >= 3:  # BGR(A) -> integer luma
        region = region.astype(np.int32)
        luma = (29 * region[:, :, 0] + 150 * region[:, :, 1] + 77 * region[:, :, 2] + 128) >> 8
    else:
        luma = region.reshape(region.shape[0], region.shape[1]).astype(np.int32)
    for pitch in pitches:
        offset, size = _stamp_window(pitch)
        rows = [math.floor(r * pitch) + offset for r in range(STAMP_ROWS)]
        cols = [math.floor(c * pitch) + offset for c in range(STAMP_COLUMNS)]
        if pitch < 2 or rows[-1] + size > luma.shape[0] or cols[-1] + size > luma.shape[1]:
            continue
        # Integer prefix sums: each block's window sum in O(1), identical to the JS reader's sums.
        table = np.zeros((luma.shape[0] + 1, luma.shape[1] + 1), np.int64)
        table[1:, 1:] = luma.cumsum(0).cumsum(1)
        r0, c0 = np.array(rows)[:, None], np.array(cols)[None, :]
        sums = table[r0 + size, c0 + size] - table[r0, c0 + size] - table[r0 + size, c0] + table[r0, c0]
        stamp = decode_stamp_blocks(sums.reshape(-1).tolist(), size * size)
        if stamp is not None:
            return stamp
    return None


def draw_frame_stamp(image, stamp, block_size=None):
    """Test/simulation writer: draw `stamp` into the image's top-left corner, in place; returns image."""
    b = block_size or stamp_block_size(image.shape[0])
    if b < 1:
        raise ValueError("Frame too small for a stamp")
    stamp &= 0xFFFFFFFF
    bits = [1, 0] * 4 + [int(c) for c in f"{stamp:032b}{crc8(stamp.to_bytes(4, 'big')):08b}"]
    for i, bit in enumerate(bits):
        r, c = divmod(i, STAMP_COLUMNS)
        image[r * b:(r + 1) * b, c * b:(c + 1) * b] = 255 if bit else 0
    return image


def stamp_delta(from_stamp, to_stamp):
    """Forward distance on the 32-bit stamp clock, ms. Stamps are the phone's clock: compare them only
    with each other, never with this machine's time."""
    return (to_stamp - from_stamp) % 4294967296


# ---------------------------------------------------------------------------------------------
# Pixel <-> direction, the default lens model of server/frontend/projection-math.js
# (directionToPackedUV and packedUVToDirection): two 200° equidistant lenses side by side, circles
# centred at (W/4, H/2) and (3W/4, H/2) with radius W/4. Directions are (yaw, pitch) degrees in the
# camera frame: yaw 0 / pitch 0 = front lens axis, +yaw = right, yaw 180 = back lens, +pitch = up.
# Pixel coordinates are continuous: (0, 0) is the image's top-left corner; pixel (col, row) has its
# centre at (col + 0.5, row + 0.5).

DEFAULT_LENS_FOV = 200.0


def _lenses(geometry):
    return geometry or ({"cx": 0.25, "cy": 0.5, "radius": 0.25}, {"cx": 0.75, "cy": 0.5, "radius": 0.25})


def pixel_to_direction(x, y, width, height, *, lens_fov=DEFAULT_LENS_FOV, geometry=None):
    """(yaw, pitch) degrees seen at pixel (x, y) of a packed width×height frame, or None outside both lenses."""
    u, v, aspect = x / width, 1.0 - y / height, width / height
    best = None
    for right, lens in enumerate(_lenses(geometry)):
        lu, lv = (u - lens["cx"]) / lens["radius"], (v - lens["cy"]) / (lens["radius"] * aspect)
        radius = math.hypot(lu, lv)
        if radius <= 1 and (best is None or radius < best[3]):
            best = (bool(right), lu, lv, radius)
    if best is None:
        return None
    rear, lu, lv, radius = best
    theta = radius * math.radians(lens_fov / 2)
    if radius < 1e-12:
        return (180.0, 0.0) if rear else (0.0, 0.0)
    s, sign = math.sin(theta), -1.0 if rear else 1.0
    dx, dy, dz = sign * lu / radius * s, lv / radius * s, sign * math.cos(theta)
    return math.degrees(math.atan2(dx, dz)), math.degrees(math.asin(max(-1.0, min(1.0, dy))))


def direction_to_pixel(yaw, pitch, width, height, *, lens_fov=DEFAULT_LENS_FOV, geometry=None):
    """Pixel (x, y) where direction (yaw, pitch) appears in a packed frame, or None outside the lenses."""
    q, p = math.radians(yaw), math.radians(pitch)
    dx, dy, dz = math.cos(p) * math.sin(q), math.sin(p), math.cos(p) * math.cos(q)
    rear = dz < 0
    theta = math.acos(min(1.0, abs(dz)))
    radius = theta / math.radians(lens_fov / 2)
    n = math.hypot(dx, dy)
    lu = ((-dx if rear else dx) / n * radius) if n else 0.0
    lv = (dy / n * radius) if n else 0.0
    lens = _lenses(geometry)[1 if rear else 0]
    u = lens["cx"] + lu * lens["radius"]
    v = lens["cy"] + lv * lens["radius"] * (width / height)
    if radius > 1 or not (0 <= u <= 1 and 0 <= v <= 1):
        return None
    return u * width, (1.0 - v) * height


class StampedFrame(NamedTuple):
    """A received video frame with the stamp read from its pixels (None if it has none)."""
    image: object       # H×W×3 BGR uint8 numpy array, READ-ONLY (shared; .copy() to modify)
    stamp: int | None   # docs/frame-stamp.md: phone-clock ms mod 2^32, unique per frame
    seq: int            # increments per received frame (detect repeats)
    received_at: float  # time.monotonic() at arrival


def _audio_level(frame):
    import numpy as np
    samples = np.frombuffer(frame.data, dtype=np.int16).astype(np.float32) / 32768.0
    return float(np.sqrt(np.mean(samples * samples))) if samples.size else None


class WizardClient:
    def __init__(self, server: str, *, shared_secret=None, allow_insecure=False,
                 sensor_queue_size=32, sample_max_age=2.0):
        self.uri, self.credentials_url = _parse_server(server, allow_insecure)
        secret = shared_secret if shared_secret is not None else os.environ.get("WIZARD_SHARED_SECRET")
        if not isinstance(secret, str) or not secret or not secret.isascii() or any(ord(c) <= 32 or ord(c) == 127 for c in secret):
            raise ValueError("Set WIZARD_SHARED_SECRET or pass a nonempty shared_secret (no whitespace)")
        if sensor_queue_size < 1 or not 0 < sample_max_age < float("inf"):
            raise ValueError("Queue size and sample freshness must be positive and bounded")
        self._secret = secret
        self._allow_insecure = allow_insecure
        self._max_age = sample_max_age
        self._sensor_queue = asyncio.Queue(maxsize=sensor_queue_size)
        self._entered = False
        self._used = False
        self.connected = False
        self.media_connected = False
        self.media_error = None  # sanitized error category; never tokens or response bodies
        self._device_state, self._device_state_at = None, 0.0  # latest device_state the server relayed
        self.ws = None
        self._control_task = self._media_task = self._close_task = None
        self._control_ready = asyncio.Event()
        self._media_reset = asyncio.Event()
        self._video = self._audio = None
        self._video_at = self._audio_at = 0.0
        self._video_seq = 0
        self._stamped = None  # StampedFrame cache for the current _video
        self._frame_event = asyncio.Event()
        self.last_error = None  # last server error message (e.g. a rejected analysis), sanitized

    async def __aenter__(self):
        if self._used or self._close_task is not None:
            raise RuntimeError("WizardClient is single-use")
        self._used = self._entered = True
        self._loop = asyncio.get_running_loop()
        self._initial = self._loop.create_future()
        self._control_task = asyncio.create_task(self._control_loop())
        try:
            await self._initial
        except BaseException:
            await self.aclose()
            raise
        return self

    async def __aexit__(self, *exc):
        await self.aclose()

    async def aclose(self):
        # Concurrent/repeated closes must not interrupt SDK cleanup a second time.
        if self._close_task is None:
            self._entered = False
            self._disconnected()
            self._close_task = asyncio.create_task(self._close())
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await asyncio.shield(self._close_task)
            raise

    async def _close(self):
        tasks = [t for t in (self._control_task, self._media_task) if t is not None]
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._drain_sensors()
        self._sensor_queue.put_nowait(_STOP)

    def _clear_media(self):
        self._video = self._audio = None
        self._video_at = self._audio_at = 0.0
        self._stamped = None

    def _drain_sensors(self):
        while not self._sensor_queue.empty():
            self._sensor_queue.get_nowait()

    def _disconnected(self):
        self.connected = self.media_connected = False
        self._control_ready.clear()
        self._media_reset.set()
        self._clear_media()
        self._drain_sensors()
        self._frame_event.set()  # wake frames() so it notices

    async def _control_loop(self):
        delay = 0.5
        while self._entered:
            ws = None
            started = time.monotonic()
            try:
                ws = await _NoRedirectConnect(
                    self.uri, additional_headers={"Authorization": "Bearer " + self._secret},
                    proxy=None, open_timeout=10, close_timeout=3, ping_interval=10,
                    ping_timeout=10, max_size=256 * 1024, max_queue=16,
                )
                self.ws = ws
                self.connected = True
                self._control_ready.set()
                if not self._initial.done():
                    self._initial.set_result(None)
                async for raw in ws:
                    try:
                        msg = json.loads(raw)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(msg, dict):
                        continue
                    if msg.get("type") == "ping":
                        await asyncio.wait_for(ws.send(json.dumps({"type": "pong", "timestamp": int(time.time() * 1000)})), 5)
                    elif msg.get("type") == "sensor_update" and isinstance(msg.get("data"), dict):
                        if self._sensor_queue.full():
                            self._sensor_queue.get_nowait()
                        self._sensor_queue.put_nowait(msg["data"])
                    elif msg.get("type") == "device_state":
                        self._device_state, self._device_state_at = msg, time.monotonic()
                    elif msg.get("type") == "error" and isinstance(msg.get("message"), str):
                        self.last_error = "".join(c for c in msg["message"][:200] if c.isprintable())
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - reconnect across network errors without logging secrets
                if not self._initial.done():
                    self._initial.set_exception(ConnectionError("Wizard control connection failed (check URL/key)"))
                    return
            finally:
                self.ws = None
                self._disconnected()
                if ws is not None:
                    await ws.close()
            if time.monotonic() - started > 30:
                delay = 0.5
            await asyncio.sleep(delay)
            delay = min(delay * 2, 8.0)

    async def sensor_updates(self):
        """Bounded drop-oldest sensor updates; terminates on client close."""
        while self._entered:
            data = await self._sensor_queue.get()
            if data is _STOP:
                self._sensor_queue.put_nowait(_STOP)
                return
            yield data

    def device_state(self, max_age=5.0):
        """The phone's latest device_state as the server relayed it (camera, stream, session, cameraUp, …), or None
        when none has arrived within `max_age` seconds. A dict; treat it as read-only."""
        if self._device_state is None or time.monotonic() - self._device_state_at > max_age:
            return None
        return self._device_state

    def camera_up(self, max_age=3.0):
        """The camera's level estimate (unit "up" vector in the camera frame, as the console uses it), or None when the
        phone hasn't reported a fresh one. Status "ready" or "moving" (held during motion), as in camera-up.js."""
        cam = (self.device_state(max_age) or {}).get("cameraUp")
        if not isinstance(cam, dict) or cam.get("status") not in ("ready", "moving"):
            return None
        up = cam.get("up")
        if not (isinstance(up, list) and len(up) == 3 and all(isinstance(v, (int, float)) and math.isfinite(v) for v in up)):
            return None
        n = math.sqrt(sum(v * v for v in up))
        return [v / n for v in up] if abs(n - 1) < 0.01 else None

    async def speak(self, text: str):
        """One immediate attempt, never queued or retried; failure can be ambiguous."""
        ws = self.ws
        if not self._entered or not self.connected or ws is None:
            raise ConnectionError("Wizard disconnected; speech was not queued")
        try:
            await asyncio.wait_for(ws.send(json.dumps({"type": "command", "action": "speak", "text": text})), 5)
        except Exception:  # noqa: BLE001 - never retry ambiguous sends or expose connection details
            raise ConnectionError("Speech delivery unknown; do not retry this mutation") from None

    async def send_analysis(self, source, shapes=(), *, frame=None, kind="frame", data=None, name=None, at=None):
        """Send one analysis result (docs/frame-stamp.md §3) to the consoles: one immediate attempt,
        never queued or retried, like speak(). `frame` is the analyzed frame's stamp (StampedFrame.stamp)
        or None; shapes use (yaw, pitch) directions, e.g. {"points": [(12.5, -3.0)], "color": "#ff4d4d"}.
        The server checks the rest and answers a bad message with an error (see last_error)."""
        message = {"type": "analysis", "source": source, "kind": kind, "frame": frame,
                   "at": int(time.time() * 1000) if at is None else at, "shapes": list(shapes)}
        if name is not None:
            message["name"] = name
        if data is not None:
            message["data"] = data
        text = json.dumps(message, separators=(",", ":"), allow_nan=False)
        if len(text.encode()) > 16 * 1024:
            raise ValueError("Analysis message exceeds 16 KB")
        ws = self.ws
        if not self._entered or not self.connected or ws is None:
            raise ConnectionError("Wizard disconnected; analysis was not queued")
        try:
            await asyncio.wait_for(ws.send(text), 5)
        except Exception:  # noqa: BLE001 - never retry or expose connection details
            raise ConnectionError("Analysis delivery unknown") from None

    def latest_frame(self):
        """Latest fresh frame with its stamp (StampedFrame), or None. The image is shared and read-only
        (no copy per call); the stamp is read once per frame. Starts media lazily."""
        self._ensure_media()
        if not (self.media_connected and self._video is not None and time.monotonic() - self._video_at <= self._max_age):
            return None
        if self._stamped is None or self._stamped.seq != self._video_seq:
            self._stamped = StampedFrame(self._video, read_frame_stamp(self._video), self._video_seq, self._video_at)
        return self._stamped

    async def frames(self, timeout=None):
        """Async iterator of new StampedFrames, latest only: frames that arrive while the caller is busy
        are skipped, never queued. Ends on client close or after `timeout` s without a frame."""
        seq = None
        while self._entered:
            frame = self.latest_frame()
            if frame is not None and frame.seq != seq:
                seq = frame.seq
                yield frame
                continue
            self._frame_event.clear()
            try:
                await asyncio.wait_for(self._frame_event.wait(), timeout)
            except TimeoutError:
                return

    def _ensure_media(self):
        if not self._entered or asyncio.get_running_loop() is not self._loop:
            raise RuntimeError("Read media only inside an entered client on its asyncio loop")
        if self._media_task is None:
            # Fail usefully before launching an unsupervised retry loop without deps.
            import httpx  # noqa: F401
            import numpy  # noqa: F401
            from livekit import rtc  # noqa: F401
            self._media_task = asyncio.create_task(self._media_loop())

    def video_frame(self):
        """Latest fresh BGR numpy frame (owned copy), or None. Starts media lazily."""
        self._ensure_media()
        if self.media_connected and self._video is not None and time.monotonic() - self._video_at <= self._max_age:
            return self._video.copy()
        return None

    def audio_rms(self):
        """Latest fresh normalized PCM RMS, or None (unknown, not silence)."""
        self._ensure_media()
        if self.media_connected and time.monotonic() - self._audio_at <= self._max_age:
            return self._audio
        return None

    async def _credentials(self):
        import httpx
        # Reject compression and cap streamed bytes under a total wall deadline.
        async with (
            asyncio.timeout(10),
            httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=5) as client,
            client.stream("GET", self.credentials_url, headers={
                "Authorization": "Bearer " + self._secret, "Accept-Encoding": "identity",
            }) as response,
        ):
            if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                raise ValueError("Compressed credential responses are not accepted")
            if response.status_code != 200:
                raise ValueError("Credential request failed")
            body = bytearray()
            async for chunk in response.aiter_bytes(chunk_size=4096):
                body.extend(chunk)
                if len(body) > 64 * 1024:
                    raise ValueError("Credential response too large")
        data = json.loads(body)
        if not isinstance(data, dict) or data.get("room") != STREAM_PATH or not isinstance(data.get("token"), str) or not 0 < len(data["token"]) <= 16384:
            raise ValueError("Invalid viewer credentials")
        url = _base_url(data.get("url"), self._allow_insecure)
        return url, data["token"]

    async def _media_loop(self):
        delay = 0.5
        while self._entered:
            await self._control_ready.wait()
            self._media_reset.clear()
            started = time.monotonic()
            try:
                await self._media_session()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - isolate SDK/network failures, redact details
                self.media_error = type(exc).__name__
            if time.monotonic() - started > 30:
                delay = 0.5
            await asyncio.sleep(delay)
            delay = min(delay * 2, 8.0)

    async def _media_session(self):
        from livekit import rtc
        room = rtc.Room()
        readers = set()
        active = {}
        accepting = True
        connecting = None

        def eligible(publication, participant):
            return participant.identity == PHONE_IDENTITY and publication.source in (
                rtc.TrackSource.SOURCE_CAMERA, rtc.TrackSource.SOURCE_MICROPHONE,
            )

        def clear_kind(kind):
            if kind == "video":
                self._video, self._video_at = None, 0.0
            else:
                self._audio, self._audio_at = None, 0.0

        async def consume(track, kind):
            stream = None
            try:
                stream = (rtc.VideoStream(track, capacity=1, format=rtc.VideoBufferType.BGRA)
                          if kind == "video" else rtc.AudioStream(track, capacity=1))
                async for event in stream:
                    if not accepting or self._media_reset.is_set() or not self.connected:
                        break
                    if kind == "video":
                        image = _video_bgr(event.frame)
                        image.flags.writeable = False  # shared by latest_frame(); video_frame() copies
                        self._video, self._video_at = image, time.monotonic()
                        self._video_seq += 1
                        self._frame_event.set()
                    else:
                        self._audio, self._audio_at = _audio_level(event.frame), time.monotonic()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - SDK exceptions are intentionally sanitized
                self.media_error = type(exc).__name__
            finally:
                if active.get(kind, (None, None))[1] is asyncio.current_task():
                    active.pop(kind, None)
                    clear_kind(kind)
                if stream is not None:
                    await stream.aclose()

        @room.on("track_published")
        def published(publication, participant):
            if accepting and self.connected and not self._media_reset.is_set() and eligible(publication, participant):
                publication.set_subscribed(True)

        @room.on("track_subscribed")
        def subscribed(track, publication, participant):
            if not accepting or self._media_reset.is_set() or not eligible(publication, participant):
                return
            kind = "video" if publication.source == rtc.TrackSource.SOURCE_CAMERA else "audio"
            previous = active.get(kind)
            if previous:
                if previous[0] == publication.sid:
                    return
                previous[1].cancel()
            clear_kind(kind)
            task = asyncio.create_task(consume(track, kind))
            active[kind] = (publication.sid, task)
            readers.add(task)
            task.add_done_callback(readers.discard)
            # Consume any close exception as well; no token-bearing SDK logs.
            task.add_done_callback(lambda t: None if t.cancelled() else t.exception())

        @room.on("track_unsubscribed")
        def unsubscribed(track, publication, participant):
            if not accepting or not eligible(publication, participant):
                return
            kind = "video" if publication.source == rtc.TrackSource.SOURCE_CAMERA else "audio"
            previous = active.get(kind)
            if previous and previous[0] == publication.sid:
                active.pop(kind)
                previous[1].cancel()
                clear_kind(kind)

        @room.on("track_unpublished")
        def unpublished(publication, participant):
            unsubscribed(None, publication, participant)

        @room.on("participant_disconnected")
        def participant_left(participant):
            if accepting and participant.identity == PHONE_IDENTITY:
                for _, task in active.values():
                    if not task.cancelling():
                        task.cancel()
                active.clear()
                self._clear_media()

        @room.on("disconnected")
        @room.on("reconnecting")
        def interrupted(*args):
            nonlocal accepting
            if not accepting:
                return
            accepting = False
            self.media_connected = False
            self._clear_media()
            self._media_reset.set()

        try:
            url, token = await self._credentials()
            if self._media_reset.is_set() or not self.connected:
                return
            # Don't cancel Room.connect: the native join may complete after Python
            # cancellation, leaking a room. Shield, then join it before disconnect.
            connecting = asyncio.create_task(room.connect(url, token, rtc.RoomOptions(auto_subscribe=False, connect_timeout=10)))
            await asyncio.shield(connecting)
            if self._media_reset.is_set() or not self.connected:
                return
            self.media_connected = True
            self.media_error = None
            for participant in room.remote_participants.values():
                for publication in participant.track_publications.values():
                    published(publication, participant)
            await self._media_reset.wait()
        finally:
            accepting = False
            self.media_connected = False
            self._clear_media()
            if connecting is not None:
                await asyncio.gather(connecting, return_exceptions=True)
            for task in readers:
                if not task.cancelling():
                    task.cancel()
            await asyncio.gather(*readers, return_exceptions=True)
            await room.disconnect()
