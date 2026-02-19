"""
wozway.py — Minimal WizBot client.

Connects as a wizard, yields sensor messages, sends speak commands.
Optionally reads video frames and audio from the RTSP stream (only
connects if you call video_frame() or audio_rms()).

The server argument can be:
    "localhost:3002"        — direct backend connection (ws://)
    "192.168.1.100:3002"   — direct backend connection (ws://)
    "wozway.example.com"   — via Caddy reverse proxy (wss://)

Usage:
    from wozway import WizardClient

    async with WizardClient("localhost:3002") as client:
        async for data in client.sensor_updates():
            frame = client.video_frame()
            rms = client.audio_rms()
            if something_interesting(data, frame):
                await client.speak("Hello!")
"""

import asyncio
import json
import threading
import time as _time

import websockets

try:
    import cv2
    _HAS_CV2 = True
except ImportError:
    _HAS_CV2 = False

try:
    import av
    import numpy as np
    _HAS_AV = True
except ImportError:
    _HAS_AV = False

STREAM_PATH = "live/stream"
RTSP_PATH = "live/stream_web"
RTSP_PORT = 8554
PING_INTERVAL = 10  # seconds


def _parse_server(server: str):
    """Derive WebSocket URI and RTSP URL from a server address.

    If a port is present, assume direct backend (ws://).
    If no port, assume domain behind Caddy (wss://).
    """
    if ":" in server:
        host = server.split(":")[0]
        ws_uri = f"ws://{server}/?stream={STREAM_PATH}&type=wizard"
        rtsp_url = f"rtsp://{host}:{RTSP_PORT}/{RTSP_PATH}"
    else:
        ws_uri = f"wss://{server}/?stream={STREAM_PATH}&type=wizard"
        rtsp_url = f"rtsp://{server}:{RTSP_PORT}/{RTSP_PATH}"
    return ws_uri, rtsp_url


class WizardClient:
    def __init__(self, server: str):
        self.uri, self.rtsp_url = _parse_server(server)
        self.ws = None
        self._video = None
        self._audio = None
        self._sensor_queue = asyncio.Queue()
        self._reader_task = None
        self._ping_task = None

    async def __aenter__(self):
        self.ws = await websockets.connect(self.uri)
        print(f"Connected to {self.uri}")
        self._reader_task = asyncio.create_task(self._read_loop())
        self._ping_task = asyncio.create_task(self._ping_loop())
        return self

    async def __aexit__(self, *exc):
        for task in (self._reader_task, self._ping_task):
            if task:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        if self._video:
            self._video.stop()
        if self._audio:
            self._audio.stop()
        if self.ws:
            await self.ws.close()

    async def _ping_loop(self):
        """Send periodic pings to keep the connection alive."""
        try:
            while True:
                await asyncio.sleep(PING_INTERVAL)
                await self.ws.send(json.dumps({
                    "type": "ping",
                    "timestamp": int(_time.time() * 1000),
                }))
        except (asyncio.CancelledError, websockets.ConnectionClosed):
            pass

    async def _read_loop(self):
        """Background task that reads all messages and queues sensor updates."""
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                if msg.get("type") == "sensor_update" and "data" in msg:
                    await self._sensor_queue.put(msg["data"])
        except websockets.ConnectionClosed:
            pass

    async def sensor_updates(self):
        """Yields parsed sensor data dicts as they arrive."""
        while True:
            data = await self._sensor_queue.get()
            yield data

    async def speak(self, text: str):
        """Send a TTS speak command to the device."""
        await self.ws.send(json.dumps({
            "type": "command",
            "action": "speak",
            "text": text,
        }))
        print(f"  speak: {text}")

    def video_frame(self):
        """Returns the latest video frame as a numpy array, or None.
        Starts the RTSP video reader on first call."""
        if not _HAS_CV2:
            raise ImportError("opencv-python is required for video_frame()")
        if self._video is None:
            self._video = _VideoReader(self.rtsp_url)
            self._video.start()
        return self._video.get()

    def audio_rms(self):
        """Returns current audio RMS level (0.0-1.0), or 0.0.
        Starts the PyAV audio reader on first call."""
        if not _HAS_AV:
            raise ImportError("av and numpy are required for audio_rms()")
        if self._audio is None:
            self._audio = _AudioReader(self.rtsp_url)
            self._audio.start()
        return self._audio.get()


class _VideoReader:
    def __init__(self, url):
        self.url = url
        self._frame = None
        self._lock = threading.Lock()
        self._running = False

    def start(self):
        self._running = True
        threading.Thread(target=self._loop, daemon=True).start()

    def stop(self):
        self._running = False

    def _loop(self):
        import time
        cap = cv2.VideoCapture(self.url)
        if not cap.isOpened():
            print(f"Failed to open video: {self.url}")
            return
        print(f"Video stream opened")
        while self._running:
            ret, frame = cap.read()
            if not ret:
                time.sleep(1)
                cap.release()
                cap = cv2.VideoCapture(self.url)
                continue
            with self._lock:
                self._frame = frame
        cap.release()

    def get(self):
        with self._lock:
            return self._frame.copy() if self._frame is not None else None


class _AudioReader:
    def __init__(self, url):
        self.url = url
        self._rms = 0.0
        self._lock = threading.Lock()
        self._running = False

    def start(self):
        self._running = True
        threading.Thread(target=self._loop, daemon=True).start()

    def stop(self):
        self._running = False

    def _loop(self):
        try:
            container = av.open(self.url, options={"rtsp_transport": "tcp"})
        except av.error.FileNotFoundError:
            print(f"Failed to open audio: {self.url}")
            return

        audio_stream = next((s for s in container.streams if s.type == "audio"), None)
        if audio_stream is None:
            print("No audio stream found")
            container.close()
            return

        print("Audio reader started")

        for packet in container.demux(audio_stream):
            if not self._running:
                break
            for frame in packet.decode():
                samples = frame.to_ndarray().flatten().astype(np.float32)
                if frame.format.name in ("s16", "s16p"):
                    samples /= 32768.0
                rms = float(np.sqrt(np.mean(samples ** 2)))
                with self._lock:
                    self._rms = rms

        container.close()

    def get(self):
        with self._lock:
            return self._rms