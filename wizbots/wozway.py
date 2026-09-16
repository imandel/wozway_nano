"""Authenticated WizBot control and lazy, phone-only LiveKit latest samples.

Use inside ``async with WizardClient(server)`` on one asyncio event loop.
See README.md for transport policy, dependencies, and delivery semantics.
"""

import asyncio
import ipaddress
import json
import os
import time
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
        self.ws = None
        self._control_task = self._media_task = self._close_task = None
        self._control_ready = asyncio.Event()
        self._media_reset = asyncio.Event()
        self._video = self._audio = None
        self._video_at = self._audio_at = 0.0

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

    def _drain_sensors(self):
        while not self._sensor_queue.empty():
            self._sensor_queue.get_nowait()

    def _disconnected(self):
        self.connected = self.media_connected = False
        self._control_ready.clear()
        self._media_reset.set()
        self._clear_media()
        self._drain_sensors()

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

    async def speak(self, text: str):
        """One immediate attempt, never queued or retried; failure can be ambiguous."""
        ws = self.ws
        if not self._entered or not self.connected or ws is None:
            raise ConnectionError("Wizard disconnected; speech was not queued")
        try:
            await asyncio.wait_for(ws.send(json.dumps({"type": "command", "action": "speak", "text": text})), 5)
        except Exception:  # noqa: BLE001 - never retry ambiguous sends or expose connection details
            raise ConnectionError("Speech delivery unknown; do not retry this mutation") from None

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
                        self._video, self._video_at = _video_bgr(event.frame), time.monotonic()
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
