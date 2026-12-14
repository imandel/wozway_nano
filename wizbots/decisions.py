# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["httpx>=0.28,<1", "numpy>=1.26,<3", "opencv-python>=4.9,<6", "websockets>=15,<16", "livekit>=1.1.18,<2"]
# ///
"""
decisions.py: the scene-questions WizBot. Many closed questions about the live 360° video at once ("is now a good time
to talk?", PPE, which procedure step, what is the person holding, …), answered with calibrated probabilities by a
decision model, about twice a second. Hands and gestures are the hands WizBot's job (hands.py); this one answers what
simple perception models can't. Question sets are JSON files in questions/ (driving, factory, demo) or your own.

Backends: Gemini Decision 1 (Google's API, GEMINI_API_KEY) or Decision 3.0 (open weights, vllm-sr/d3*, self-hosted on
a GPU next to the rig server with `vllm serve vllm-sr/d3-flash`; --backend d3 --d3-url http://host:8000).

Each call sends one image (two views cut from the 360° frame, side by side, as the console's Both view) or a short
video clip, plus the question set, and gets probabilities back, with no generated text. Requests are pipelined: a new one starts every --interval
seconds on the newest frame, with up to --inflight in flight, so answers keep coming even when one call is slow.

    GEMINI_API_KEY=… uv run decisions.py bench clip.mp4 --at 1032 --mount 0,0,90 --questions driving   # latency matrix
    GEMINI_API_KEY=… uv run decisions.py replay clip.mp4 --start 1000 --seconds 60 --mount 0,0,90 --out out/
    GEMINI_API_KEY=… WIZARD_SHARED_SECRET=… uv run decisions.py live --server https://wozway.farlab.me

replay plays the recording in real time (as if live) and logs, per answer, the video time of the frame it judged and
how stale it was when it arrived. live does the same on the stream and draws the answers in the console.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import re
import statistics
import sys
import threading
import time
from collections import deque
from pathlib import Path

import cv2
import httpx
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from hands import View, event_name, level_basis  # noqa: E402  (same views and levelling as the console)

ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions"
MODEL = "gemini-decision-1"
SOURCE = "decisions"
QUESTION_DIR = Path(__file__).resolve().parent / "questions"
VALID_TONES = ("good", "alert", "neutral")


def load_question_set(name_or_path):
    """A question set: {context, views, questions or fields, optional tones, optional triggers} from questions/<name>.json or a path."""
    path = Path(name_or_path)
    if not path.suffix:
        path = QUESTION_DIR / f"{name_or_path}.json"
    spec = json.loads(path.read_text())
    keys = set((spec.get("questions") or {}).keys()) | set((spec.get("fields") or {}).keys())
    if not keys:
        raise SystemExit(f"{path}: no questions or fields")
    spec.setdefault("context", "")
    spec.setdefault("views", ["front:0:0:110", "back:180:0:110"])
    spec.setdefault("questions", {})
    spec.setdefault("fields", {})
    spec["tones"] = {k: v for k, v in (spec.get("tones") or {}).items() if k in keys and v in VALID_TONES}
    spec.setdefault("triggers", [])
    spec["name"] = path.stem
    return spec


def clairic_fields(qset):
    """Return Clairic `fields` directly if declared, or convert closed `questions` (noul/choice/score)."""
    if qset.get("fields"):
        return qset["fields"]
    out = {}
    for k, q in (qset.get("questions") or {}).items():
        t = q.get("type")
        inst = q.get("instructions", "")
        if t == "noul":
            out[k] = {"type": "boolean", "nullable": False, "instructions": inst}
        elif t == "choice":
            out[k] = {"type": "enum", "enum": list((q.get("criteria") or {}).keys()), "nullable": False, "instructions": inst}
        elif t == "score":
            levels = len(q.get("criteria") or [])
            out[k] = {"type": "estimate", "min": 0, "max": max(1, levels - 1), "step": 1, "instructions": inst}
    return out


# ---- Declarative triggers over calibrated answers ------------------------------------------------------------------
# Configured per question set (JSON `triggers`), not hardcoded to one demo:
#   {"name": "good_time", "when": {"good_time": ">=0.7"}, "after": {"good_time": "<=0.4", "within_s": 30},
#    "hold_s": 1.2, "cooldown_s": 25, "prompt": "Looks like you have a moment — what were you working on?"}
# Condition strings: ">=0.7", ">0.7", "<=0.35", "<0.35" (noul or score); "==opt", "!=opt" with optional "@0.6" min confidence (choice).

_NUM_COND = re.compile(r"^(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)$")
_CHOICE_COND = re.compile(r"^(==|!=)\s*([^@]+?)(?:@(\d+(?:\.\d+)?))?$")


def match_condition(answer, expr):
    if not isinstance(answer, dict) or not isinstance(expr, str):
        return False
    kind = answer.get("type")
    m = _NUM_COND.match(expr.strip())
    if m and kind in ("noul", "score", "number", "estimate"):
        val_raw = answer.get("noul") if kind == "noul" else (answer.get("score") if kind == "score" else answer.get("value"))
        if not isinstance(val_raw, (int, float)):
            return False
        op, target, val = m.group(1), float(m.group(2)), float(val_raw)
        return {">=": val >= target, "<=": val <= target, ">": val > target, "<": val < target}[op]
    m = _CHOICE_COND.match(expr.strip())
    if m and kind in ("choice", "enum", "boolean", "text"):
        op, opt, min_conf = m.group(1), m.group(2).strip(), float(m.group(3)) if m.group(3) else 0.0
        if min_conf and float(answer.get("confidence", 0.0)) < min_conf:
            return False
        raw = answer.get("choice") if kind == "choice" else answer.get("value")
        val_str = "null" if raw is None else (str(raw).lower() if kind == "boolean" else str(raw))
        return (val_str == opt) if op == "==" else (val_str != opt)
    return False


def match_all(answers, conds):
    return bool(conds) and all(k in answers and match_condition(answers[k], expr) for k, expr in conds.items())


def format_prompt(template, answers):
    """Fill simple `{question_key}` placeholders with the chosen option (underscores -> spaces); unknown keys left safe."""
    if not template:
        return None
    def repl(m):
        key = m.group(1)
        a = (answers or {}).get(key)
        if not isinstance(a, dict):
            return m.group(0)
        if a.get("type") == "choice":
            return str(a.get("choice", "")).replace("_", " ")
        if a.get("type") == "noul":
            return f"{round(float(a['noul']) * 100)}%"
        if a.get("type") == "score":
            return f"{float(a['score']):.1f}"
        if a.get("type") in ("number", "estimate", "text", "enum") and a.get("value") is not None:
            return str(a["value"]).replace("_", " ")
        return m.group(0)
    return re.sub(r"\{([A-Za-z0-9_-]+)\}", repl, template)


class TriggerEngine:
    """Evaluates declarative triggers over a stream of (t, answers) with hold-window hysteresis and transition guards."""

    def __init__(self, specs, global_cooldown_s=8.0):
        self.specs = list(specs or [])
        self.global_cooldown_s = global_cooldown_s
        self.history = []            # [(t, answers)] kept for max window needed
        self.max_window = max([float(s.get("hold_s", 1.2)) for s in self.specs] +
                              [float((s.get("after") or {}).get("within_s", 0.0)) + 2.0 for s in self.specs] + [5.0])
        self.fired_at = {}           # trigger name -> t
        self.last_any = -1e9

    def update(self, answers, t):
        """Feed one answer dict at monotonic/video time `t` (s). Returns list of fired dicts {name, prompt}."""
        if not self.specs or not answers:
            return []
        self.history.append((t, answers))
        cutoff = t - self.max_window
        while len(self.history) > 1 and self.history[0][0] < cutoff:
            self.history.pop(0)
        fired = []
        for s in self.specs:
            name = event_name("trigger", s.get("name", "event"))
            when = s.get("when") or {}
            if not match_all(answers, when):
                continue
            cooldown = float(s.get("cooldown_s", 25.0))
            if t - self.fired_at.get(name, -1e9) < cooldown or t - self.last_any < self.global_cooldown_s:
                continue
            hold_s = float(s.get("hold_s", 1.2))
            presence = float(s.get("presence", 0.7))
            start_idx = next((i for i, (rt, _) in enumerate(self.history) if t - rt <= hold_s + 1e-6), len(self.history))
            recent = self.history[start_idx:]
            min_samples = max(1, int(s.get("min_samples", 2 if hold_s > 0 else 1)))
            if len(recent) < min_samples:
                continue
            prev_matched = start_idx > 0 and match_all(self.history[start_idx - 1][1], when)
            span = hold_s if prev_matched else (t - recent[0][0])
            if hold_s > 0 and span < hold_s * 0.6 - 1e-6:
                continue
            hits = sum(1 for _, ra in recent if match_all(ra, when))
            if hits < presence * len(recent):
                continue
            after = s.get("after")
            if after:
                within = float(after.get("within_s", 30.0))
                after_conds = {k: v for k, v in after.items() if k != "within_s"}
                # Require `after` to have been seen earlier (before this trigger's last firing) within `within_s`.
                since = max(t - within, self.fired_at.get(name, -1e9))
                if not any(rt > since and rt < recent[0][0] + 1e-6 and match_all(ra, after_conds) for rt, ra in self.history):
                    continue
            self.fired_at[name] = self.last_any = t
            fired.append({"name": name, "prompt": format_prompt(s.get("prompt"), answers)})
            break  # at most one trigger per answer tick
        return fired


def hud_answers(answers, qset):
    """Compact structured answers for the console HUD (well under server's 8 KB data limit, preserving field order)."""
    out = {}
    questions = qset.get("questions") or {}
    fields = qset.get("fields") or {}
    order = list(fields.keys()) + [k for k in questions if k not in fields] + [x for x in (answers or {}) if x not in fields and x not in questions]
    for k in order:
        a = (answers or {}).get(k)
        if not isinstance(a, dict):
            continue
        kind = a.get("type")
        conf = round(float(a["confidence"]), 3) if isinstance(a.get("confidence"), (int, float)) else None
        if kind == "noul" and isinstance(a.get("noul"), (int, float)):
            out[k] = {"type": "noul", "noul": round(float(a["noul"]), 3), "confidence": conf or 0}
        elif kind == "choice" and isinstance(a.get("choice"), str):
            out[k] = {"type": "choice", "choice": a["choice"][:40], "confidence": conf or 0}
        elif kind == "enum" and isinstance(a.get("value"), str):
            out[k] = {"type": "choice", "choice": a["value"][:40], **({"confidence": conf} if conf is not None else {})}
        elif kind == "score" and isinstance(a.get("score"), (int, float)):
            levels = len(questions.get(k, {}).get("criteria") or [])
            max_level = max(1, levels - 1) if levels else max(1, len(a.get("probabilities") or {}) - 1)
            out[k] = {"type": "score", "score": round(float(a["score"]), 3), "max": max_level, "confidence": conf or 0}
        elif kind == "number" and isinstance(a.get("value"), (int, float)):
            unit = fields.get(k, {}).get("unit")
            out[k] = {"type": "number", "value": a["value"], **({"unit": unit} if unit else {}), **({"confidence": conf} if conf is not None else {})}
        elif kind == "estimate" and isinstance(a.get("value"), (int, float)):
            unit = fields.get(k, {}).get("unit")
            out[k] = {"type": "estimate", "value": a["value"],
                      **({"p10": a["p10"]} if isinstance(a.get("p10"), (int, float)) else {}),
                      **({"p90": a["p90"]} if isinstance(a.get("p90"), (int, float)) else {}),
                      **({"unit": unit} if unit else {})}
        elif kind == "boolean" and isinstance(a.get("value"), bool):
            out[k] = {"type": "boolean", "value": a["value"], **({"confidence": conf} if conf is not None else {})}
        elif kind == "text" and isinstance(a.get("value"), str) and a["value"].strip():
            out[k] = {"type": "text", "value": a["value"].strip()[:64], **({"confidence": conf} if conf is not None else {})}
        elif kind == "list" and isinstance(a.get("value"), list):
            items = [str(x).strip() for x in a["value"] if isinstance(x, str) and x.strip()][:5]
            if items:
                out[k] = {"type": "list", "value": items}
    return out


def both_image(packed, views, quality=85):
    """The cabin and road views side by side, JPEG bytes."""
    img = np.hstack([v.render(packed) for v in views])
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, quality])
    return buf.tobytes(), img


def media_block(data, mime, resolution, extra=None):
    block = {"type": "video" if mime.startswith("video/") else "image", "data": base64.b64encode(data).decode(),
             "mime_type": mime, "resolution": resolution}
    block.update(extra or {})
    return block


class Decider:
    """One keep-alive HTTP client per backend.
    - gemini: GEMINI_API_KEY (never printed or logged)
    - clairic: Cloudflare Workers AI (@cf/cloudflare/clairic-flash) via wozway-front /_rig/ai (WIZARD_SHARED_SECRET)
      or directly via CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN
    - d3: a vLLM server's /v1/systemone (Decision 3.0; keep on a private network)."""

    def __init__(self, qset, backend="gemini", d3_url=None, d3_model="vllm-sr/d3-flash",
                 clairic_url="https://wozway.farlab.me/_rig/ai", clairic_model="@cf/cloudflare/clairic-flash", timeout=20.0):
        self.qset, self.backend, self.d3_model, self.clairic_model = qset, backend, d3_model, clairic_model
        if backend == "gemini":
            key = os.environ.get("GEMINI_API_KEY")
            if not key:
                raise SystemExit("Set GEMINI_API_KEY (the Keychain item 'WozWay Gemini API key')")
            self.url, headers = ENDPOINT, {"x-goog-api-key": key, "Content-Type": "application/json"}
        elif backend == "clairic":
            cf_tok, cf_acc = os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID")
            rig_key = os.environ.get("WIZARD_SHARED_SECRET")
            if clairic_url and rig_key:
                self.url, headers = clairic_url, {"Authorization": "Bearer " + rig_key, "Content-Type": "application/json"}
            elif cf_tok and cf_acc:
                self.url = f"https://api.cloudflare.com/client/v4/accounts/{cf_acc}/ai/run/{clairic_model}"
                headers = {"Authorization": "Bearer " + cf_tok, "Content-Type": "application/json"}
            else:
                raise SystemExit("Clairic requires WIZARD_SHARED_SECRET (for /_rig/ai) or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID")
            timeout = min(timeout, 6.0)  # never stall a live stream on a preview spike
        elif backend == "d3":
            if not d3_url:
                raise SystemExit("--d3-url is required for --backend d3 (e.g. http://gpu-host:8000)")
            self.url, headers = d3_url.rstrip("/") + "/v1/systemone", {"Content-Type": "application/json"}
        else:
            raise SystemExit(f"Unknown backend {backend}")
        self.client = httpx.AsyncClient(timeout=timeout, headers=headers)

    def body(self, blocks, questions):
        if self.backend == "gemini":
            return {"model": MODEL, "input": [{"type": "text", "text": self.qset["context"] + "\n"}] + blocks, "questions": questions}
        if self.backend == "clairic":
            images = [f"data:{b['mime_type']};base64,{b['data']}" for b in blocks if b["type"] == "image"]
            fields = questions if (questions and all(v.get("type") not in ("noul", "choice", "score") for v in questions.values())) else clairic_fields(self.qset)
            return {"model": self.clairic_model, "state": self.qset["context"], "fields": fields, **({"images": images} if images else {})}
        # Decision 3.0 (vLLM /v1/systemone): media as data URLs, read before the text; videos at 2 fps.
        images = [f"data:{b['mime_type']};base64,{b['data']}" for b in blocks if b["type"] == "image"]
        videos = [f"data:{b['mime_type']};base64,{b['data']}" for b in blocks if b["type"] == "video"]
        return {"model": self.d3_model, "state": self.qset["context"], "questions": questions,
                **({"images": images} if images else {}), **({"videos": videos} if videos else {})}

    async def decide(self, blocks, questions=None):
        body = self.body(blocks, questions or (clairic_fields(self.qset) if self.backend == "clairic" else self.qset["questions"]))
        t0 = time.perf_counter()
        try:
            r = await self.client.post(self.url, content=json.dumps(body))
        except httpx.HTTPError as e:
            return None, (time.perf_counter() - t0) * 1000, type(e).__name__
        ms = (time.perf_counter() - t0) * 1000
        if r.status_code != 200:
            try:
                err = r.json().get("error", {})
                err = err if isinstance(err, dict) else {"message": err}
                message = f"{r.status_code} {err.get('code', '')}: {str(err.get('message', ''))[:200]}"
            except ValueError:
                message = f"{r.status_code}: {r.text[:200]}"
            return None, ms, message
        j = r.json()
        # Direct Cloudflare REST API wraps the result in {"success": true, "result": {...}}.
        if "result" in j and isinstance(j["result"], dict) and "answers" in j["result"]:
            j = j["result"]
        if "usage" in j and "total_input_tokens" not in j["usage"]:
            j["usage"]["total_input_tokens"] = j["usage"].get("input_tokens")
        return j, ms, None

    async def aclose(self):
        await self.client.aclose()


def compact(answers):
    """{key: value} summary for terminal logs."""
    out = {}
    for k, a in (answers or {}).items():
        if not isinstance(a, dict):
            continue
        t = a.get("type")
        if t == "noul":
            out[k] = round(a["noul"], 2)
        elif t == "choice":
            out[k] = f"{a['choice']} {a['confidence']:.2f}"
        elif t == "score":
            out[k] = round(a["score"], 2)
        elif t in ("number", "boolean", "text", "enum", "estimate", "list"):
            if a.get("value") is not None:
                out[k] = a["value"]
    return out


def pct(values):
    if not values:
        return None
    s = sorted(values)
    return {"p50": round(s[len(s) // 2]), "p90": round(s[int(len(s) * 0.9)]), "min": round(s[0]), "max": round(s[-1]), "n": len(s)}


def parse_mount(text):
    return [float(x) for x in text.split(",")]


def make_views(mount, specs=("cabin:0:-15:110", "road:180:0:110"), size=(640, 512)):
    views = []
    for spec in specs:
        name, yaw, pitch, fov = spec.split(":")
        views.append(View(name, float(yaw), float(pitch), float(fov), size[0], size[1], tuple(mount)))
    return views


def setup(args):
    qset = load_question_set(args.questions)
    # Clairic bills every 32x32 pixel patch and doesn't downscale: 320x256/view = 160 tokens (~480 ms p50).
    size = (320, 256) if args.backend == "clairic" else (640, 512)
    views = make_views(args.mount if args.mount != "auto" else [0.0, 0.0, 0.0], args.view or qset["views"], size=size)
    return qset, views, Decider(qset, args.backend, args.d3_url, args.d3_model, args.clairic_url, args.clairic_model)


def read_frame(path, t):
    cap = cv2.VideoCapture(path)
    cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
    ok, frame = cap.read()
    cap.release()
    if not ok:
        raise SystemExit(f"No frame at {t}s in {path}")
    return frame


def clip_bytes(path, t, seconds, height=512, fps=8):
    """A short H.264 clip of the Both view would need re-rendering per frame; for the latency comparison a re-encoded
    excerpt of the packed video at modest size is enough."""
    import subprocess
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        dst = Path(tmp) / "clip.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-ss", str(t), "-t", str(seconds), "-i", path, "-vf", f"scale=-2:{height},fps={fps}",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-an", "-movflags", "+faststart", str(dst)], check=True)
        return dst.read_bytes()


# ---- bench: latency matrix on one moment --------------------------------------------------------------------------

async def run_bench(args):
    qset, views, d = setup(args)
    jpeg, _ = both_image(read_frame(args.video, args.at), views)
    first = next(iter(qset["questions"]))
    one = {first: qset["questions"][first]}
    n = len(qset["questions"])
    rows = []
    try:
        await d.decide([media_block(jpeg, "image/jpeg", "low")], one)  # warm the connection
        plan = [("image low, 1 question", [media_block(jpeg, "image/jpeg", "low")], one),
                (f"image low, {n} questions", [media_block(jpeg, "image/jpeg", "low")], None),
                (f"image medium, {n} questions", [media_block(jpeg, "image/jpeg", "medium")], None),
                (f"image high, {n} questions", [media_block(jpeg, "image/jpeg", "high")], None)]
        for seconds in (2, 4):
            data = clip_bytes(args.video, max(0, args.at - seconds), seconds)
            plan.append((f"video {seconds}s (1 fps default), {n} questions", [media_block(data, "video/mp4", "low")], None))
            plan.append((f"video {seconds}s at 4 fps, {n} questions", [media_block(data, "video/mp4", "low", {"processing": {"type": "static", "fps": 4}})], None))
        for name, blocks, questions in plan:
            lat, errors, last = [], [], None
            for _ in range(args.repeat):
                j, ms, err = await d.decide(blocks, questions)
                if err:
                    errors.append(err)
                    continue
                lat.append(ms)
                last = j
            usage = (last or {}).get("usage", {})
            row = {"case": name, "latency_ms": pct(lat), "tokens": usage.get("total_input_tokens"), "answers": compact((last or {}).get("answers")),
                   "errors": errors[:1]}
            rows.append(row)
            print(json.dumps(row), flush=True)
    finally:
        await d.aclose()
    if args.out:
        Path(args.out).mkdir(parents=True, exist_ok=True)
        Path(args.out, f"bench-{args.backend}-{qset['name']}-{Path(args.video).stem}-{int(args.at)}.json").write_text(json.dumps(rows, indent=1))


# ---- replay / live: pipelined, near-real-time decisions -----------------------------------------------------------

class FrameSource:
    """Plays a recording in real time on a thread and keeps only the newest frame (like a live subscriber)."""

    def __init__(self, path, start, seconds):
        self.cap = cv2.VideoCapture(path)
        self.cap.set(cv2.CAP_PROP_POS_MSEC, start * 1000)
        self.fps = self.cap.get(cv2.CAP_PROP_FPS) or 30
        self.start, self.seconds = start, seconds
        self.latest, self.done = None, False
        self.lock = threading.Lock()
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        t0, n = time.monotonic(), 0
        while not self.done:
            ok, frame = self.cap.read()
            if not ok or n / self.fps >= self.seconds:
                break
            t = self.start + n / self.fps
            n += 1
            lag = (n / self.fps) - (time.monotonic() - t0)
            if lag > 0:
                time.sleep(lag)
            with self.lock:
                self.latest = (t, frame, None)
        self.done = True

    def get(self):
        with self.lock:
            return self.latest


def encode_clip(images, fps):
    """Both-view frames (BGR, same size) to H.264 MP4 bytes."""
    import subprocess
    import tempfile
    h, w = images[0].shape[:2]
    with tempfile.TemporaryDirectory() as tmp:
        dst = Path(tmp) / "clip.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", str(fps), "-i", "-",
                        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(dst)],
                       input=b"".join(i.tobytes() for i in images), check=True)
        return dst.read_bytes()


async def pipeline(decider, views, next_frame, on_answer, interval, inflight, seconds, clip_seconds=0.0, clip_fps=4):
    """Every `interval` s, judge the newest frame, with at most `inflight` requests outstanding. With `clip_seconds`,
    each request carries the last clip_seconds of Both views sampled at clip_fps as a short H.264 clip instead."""
    sem, tasks, started = asyncio.Semaphore(inflight), set(), time.monotonic()
    history = deque(maxlen=max(1, int(round(clip_seconds * clip_fps)))) if clip_seconds else None
    last_sample = [0.0, None]

    async def one(frame_info, sent_at, clip):
        try:
            t, packed, stamp = frame_info
            if clip:
                img = clip[-1]
                data = await asyncio.to_thread(encode_clip, clip, clip_fps)
                block = media_block(data, "video/mp4", "low", {"processing": {"type": "static", "fps": clip_fps}})
            else:
                jpeg, img = await asyncio.to_thread(both_image, packed, views)
                block = media_block(jpeg, "image/jpeg", "medium")
            j, ms, err = await decider.decide([block])
            await on_answer(t, stamp, sent_at, time.monotonic(), ms, j, err, img)
        finally:
            sem.release()

    last_t, next_request = None, 0.0
    while time.monotonic() - started < seconds:
        frame_info = next_frame()
        if frame_info is None:
            if getattr(next_frame, "done", lambda: False)():
                break
            await asyncio.sleep(0.05)
            continue
        now = time.monotonic()
        if history is not None and frame_info[0] != last_sample[1] and now - last_sample[0] >= 1 / clip_fps:
            last_sample[:] = [now, frame_info[0]]
            _, img = await asyncio.to_thread(both_image, frame_info[1], views)
            history.append(img)
        if frame_info[0] == last_t or now < next_request or sem.locked() or (history is not None and len(history) < history.maxlen):
            await asyncio.sleep(0.01)  # nothing new, not yet time, all slots busy, or the first clip isn't full: never queue
            continue
        await sem.acquire()
        last_t, next_request = frame_info[0], now + interval
        task = asyncio.create_task(one(frame_info, now, list(history) if history is not None else None))
        tasks.add(task)
        task.add_done_callback(tasks.discard)
    await asyncio.gather(*tasks, return_exceptions=True)


async def run_replay(args):
    qset, views, d = setup(args)
    source = FrameSource(args.video, args.start, args.seconds)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    stem = f"{Path(args.video).stem}-{int(args.start)}s-{qset['name']}-{args.backend}" + (f"-clip{args.clip_seconds:g}" if args.clip_seconds else "")
    log = (out / f"{stem}_decisions.jsonl").open("w")
    lat, stale, errors, events = [], [], [], []
    triggers = TriggerEngine([] if args.no_triggers else qset.get("triggers"), args.cooldown)
    latest_t = [-1e9]
    t0 = time.monotonic()
    writer = cv2.VideoWriter(str(out / f"{stem}_decisions.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), 4, (views[0].width * len(views), views[0].height)) if args.video_out else None

    async def on_answer(t, stamp, sent_at, got_at, ms, j, err, img):
        video_now = args.start + (got_at - t0)
        row = {"frame_t": round(t, 2), "answered_at_video_t": round(video_now, 2), "staleness_ms": round((video_now - t) * 1000),
               "latency_ms": round(ms), "answers": compact((j or {}).get("answers")), "tokens": (j or {}).get("usage", {}).get("total_input_tokens"),
               "error": err}
        log.write(json.dumps(row) + "\n")
        log.flush()
        if err:
            errors.append(err)
            print(f"  {t:7.2f}s  ERROR {err}", flush=True)
            return
        lat.append(ms)
        stale.append(row["staleness_ms"])
        if t < latest_t[0]:
            return  # pipelined reply arrived after a newer frame was already answered
        latest_t[0] = t
        fired = triggers.update(j.get("answers"), t)
        for ev in fired:
            events.append({"t": round(t, 2), **ev})
            log.write(json.dumps({"event": ev["name"], "t": round(t, 2), "prompt": ev["prompt"]}) + "\n")
            print(f"  {t:7.2f}s  EVENT {ev['name']}" + (f" -> \"{ev['prompt']}\"" if ev["prompt"] else ""), flush=True)
        print(f"  {t:7.2f}s  +{row['staleness_ms']:4d} ms  {row['answers']}", flush=True)
        if writer is not None:
            frame = img.copy()
            lines = [f"t={t:.1f}s (+{row['staleness_ms']} ms)"] + [f"{k}: {v}" for k, v in row["answers"].items()]
            if events and t - events[-1]["t"] < 4:
                lines.append(f"EVENT: {events[-1]['name']} {events[-1].get('prompt') or ''}")
            for i, text in enumerate(lines):
                y = 22 + 20 * i
                cv2.putText(frame, text, (8, y), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 0, 0), 4, cv2.LINE_AA)
                cv2.putText(frame, text, (8, y), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1, cv2.LINE_AA)
            writer.write(frame)

    def next_frame():
        return source.get()
    next_frame.done = lambda: source.done  # type: ignore[attr-defined]
    try:
        await pipeline(d, views, next_frame, on_answer, args.interval, args.inflight, args.seconds + 5, args.clip_seconds)
    finally:
        source.done = True
        await d.aclose()
        log.close()
        if writer is not None:
            writer.release()
    summary = {"video": args.video, "questions": qset["name"], "backend": args.backend, "start": args.start, "seconds": args.seconds, "interval": args.interval, "inflight": args.inflight, "clip_seconds": args.clip_seconds,
               "answers": len(lat), "answers_per_s": round(len(lat) / args.seconds, 2), "latency_ms": pct(lat),
               "staleness_ms": pct(stale), "events": events, "errors": len(errors), "first_error": errors[0] if errors else None,
               "log": str(out / f"{stem}_decisions.jsonl")}
    (out / f"{stem}_decisions_summary.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps(summary, indent=1))


async def run_live(args):
    from wozway import WizardClient
    qset, views, d = setup(args)
    source = event_name(SOURCE, qset["name"]).replace(".", "-")
    triggers = TriggerEngine([] if args.no_triggers else qset.get("triggers"), args.cooldown)
    level = None
    lat, stale = [], []
    latest_frame_t = [-1e9]
    async with WizardClient(args.server) as client:
        print(f"Watching {args.server} ({args.backend}, questions={qset['name']}); sending as '{source}'"
              + (" and speaking on triggers" if args.speak else ""), flush=True)
        state = {"latest": None}

        async def pump():
            async for f in client.frames():
                state["latest"] = (f.received_at, f.image, f.stamp)

        pump_task = asyncio.create_task(pump())

        def next_frame():
            nonlocal level
            up = client.camera_up() if args.mount == "auto" else None
            basis = level_basis(up, level) if up is not None else None
            if basis is not None and (level is None or np.abs(basis[0] - level[0]).max() > 0.02):
                level = basis
                for v in views:
                    v.set_mount(basis[0])
                print(f"  levelled from camera up {np.round(up, 3).tolist()}" + (" (side axis)" if basis[1] else ""), flush=True)
            return state["latest"]

        async def on_answer(received_at, stamp, sent_at, got_at, ms, j, err, img):
            if err:
                print(f"  ERROR {err}", flush=True)
                return
            lat.append(ms)
            stale.append((got_at - received_at) * 1000)
            if received_at < latest_frame_t[0]:
                return  # a newer frame was already answered; never move the HUD or triggers backward
            latest_frame_t[0] = received_at
            a = compact(j.get("answers"))
            print(f"  +{stale[-1]:4.0f} ms  {a}", flush=True)
            payload = {"answers": hud_answers(j.get("answers"), qset), "latency_ms": round(ms)}
            if qset.get("tones"):
                payload["tones"] = qset["tones"]
            # Structured answers go in `data` for the console's Decisions HUD (never expired by the 200 ms spatial
            # shape window). Pass --shapes only if you also want raw canvas labels.
            shapes = [{"label": f"{k} {v}"[:80], "at": [0.0, 40.0 - 5.0 * i]} for i, (k, v) in enumerate(list(a.items())[:12])] if args.shapes else []
            try:
                await client.send_analysis(source, shapes, frame=stamp, data=payload)
            except ConnectionError:
                pass
            for ev in triggers.update(j.get("answers"), got_at):
                print(f"  EVENT {ev['name']}" + (f" -> \"{ev['prompt']}\"" if ev["prompt"] else ""), flush=True)
                try:
                    await client.send_analysis(source, [], frame=stamp, kind="event", name=ev["name"],
                                               data={"prompt": ev["prompt"], "answers": a})
                    if args.speak and ev["prompt"]:
                        await client.speak(ev["prompt"])
                except ConnectionError:
                    print("  event/speech not delivered (connection); not retried", flush=True)

        try:
            await pipeline(d, views, next_frame, on_answer, args.interval, args.inflight, args.seconds or 1e9, args.clip_seconds)
        finally:
            pump_task.cancel()
            await d.aclose()
    print(json.dumps({"answers": len(lat), "latency_ms": pct(lat), "staleness_ms": pct(stale)}, indent=1))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="mode", required=True)
    b = sub.add_parser("bench")
    b.add_argument("video")
    b.add_argument("--at", type=float, required=True)
    b.add_argument("--repeat", type=int, default=5)
    b.add_argument("--mount", type=parse_mount, default=[0.0, 0.0, 0.0])
    b.add_argument("--out", default="decisions-out")
    r = sub.add_parser("replay")
    r.add_argument("video")
    r.add_argument("--start", type=float, default=0.0)
    r.add_argument("--seconds", type=float, default=60.0)
    r.add_argument("--out", default="decisions-out")
    r.add_argument("--video-out", action="store_true")
    r.add_argument("--mount", type=parse_mount, default=[0.0, 0.0, 0.0])
    lv = sub.add_parser("live")
    lv.add_argument("--server", default="https://wozway.farlab.me")
    lv.add_argument("--seconds", type=float, default=0.0)
    lv.add_argument("--mount", type=lambda s: s if s == "auto" else parse_mount(s), default="auto")
    lv.add_argument("--speak", action="store_true", help="speak a trigger's prompt on the phone when it fires")
    lv.add_argument("--shapes", action="store_true", help="also send raw floating labels in shapes (HUD uses data.answers)")
    for p in (b, r, lv):
        p.add_argument("--questions", default="driving", help="question set: room, worn, driving, factory, pickup, demo, or a JSON path")
        p.add_argument("--view", action="append", help="name:yaw:pitch:fov, overrides the question set's views")
        p.add_argument("--backend", choices=["gemini", "clairic", "d3"], default="gemini")
        p.add_argument("--clairic-url", default="https://wozway.farlab.me/_rig/ai", help="Clairic endpoint (default: wozway-front /_rig/ai)")
        p.add_argument("--clairic-model", default="@cf/cloudflare/clairic-flash", help="Clairic model ID")
        p.add_argument("--d3-url", help="Decision 3.0 server (vllm serve vllm-sr/d3-flash), e.g. http://gpu-host:8000")
        p.add_argument("--d3-model", default="vllm-sr/d3-flash")
    for p in (r, lv):
        p.add_argument("--interval", type=float, default=0.5, help="seconds between requests")
        p.add_argument("--inflight", type=int, default=3, help="max concurrent requests")
        p.add_argument("--clip-seconds", type=float, default=0.0, help="send the last N s as a 4 fps clip instead of one image")
        p.add_argument("--cooldown", type=float, default=8.0, help="global cooldown (s) between any two trigger events")
        p.add_argument("--no-triggers", action="store_true", help="evaluate questions only; do not fire triggers")
    args = ap.parse_args()
    asyncio.run({"bench": run_bench, "replay": run_replay, "live": run_live}[args.mode](args))


if __name__ == "__main__":
    main()
