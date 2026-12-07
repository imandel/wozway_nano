# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["mediapipe>=0.10.20", "opencv-python>=4.9,<6", "numpy>=1.26,<3", "websockets>=15,<16",
#                 "livekit>=1.1.18,<2", "httpx>=0.28,<1", "onnxruntime>=1.17,<2",
#                 "pyobjc-framework-Vision>=10; sys_platform == 'darwin'"]
# ///
"""
hands.py: hand keypoints and named gestures on WozWay 360° video, from a recording or the live stream.

The packed dual-fisheye frame is reprojected into ordinary perspective views (by default the console's Front and Back,
with the same lens model and rotation conventions as server/frontend/projection-math.js). MediaPipe's Gesture
Recognizer (Apache 2.0) runs on each view: 21 keypoints per hand and a gesture (Thumb_Up, Open_Palm, Pointing_Up,
Victory, ILoveYou, Thumb_Down, Closed_Fist). Keypoints are mapped back to camera directions, so the console draws them
in any view (docs/frame-stamp.md §3). A gesture held for --hold seconds becomes an event and, with --speak, a question
spoken in the car.

    uv run hands.py file clip.mp4 --out out/ --start 120 --seconds 60 --mount 0,0,-90   # offline: results + review video
    WIZARD_SHARED_SECRET=… uv run hands.py live --server https://wozway.farlab.me [--speak]

--backend picks the keypoint model (same 21 keypoints, messages and overlays for all):
  auto       (default) vision on macOS when PyObjC Vision is installed, rtmw when onnxruntime is installed, else mediapipe.
  vision     macOS Vision hand pose + face boxes (Apple SDK, macOS only): ~13 ms/view, mostly on the Neural Engine/GPU
             (~1/5 of MediaPipe's CPU time); best on close/near-lens hands, misses many hands under ~30 px. Rule gestures,
             none at a face. Sides are the person's own left/right.
  rtmw       YOLOX-tiny person detector + RTMW-l whole-body (OpenMMLab, Apache 2.0; ONNX via onnxruntime, models
             downloaded once to ~/.cache/wozway). Finds hands with body context: hands at the view edge, on the wheel,
             small or partly hidden; sides are the person's own left/right. Gestures from the rule classifier
             (classify_gesture), and none while the hand touches the face. ~70 ms/view on an M2 CPU (~5x MediaPipe).
  mediapipe  MediaPipe Gesture Recognizer: its own gesture classifier, per-view tracking.

--mount yaw,pitch,roll levels the camera (degrees, the console's Manual alignment convention); a camera on its side
needs roll ±90. Views: --view name:yaw:pitch:fov (repeatable; defaults front:0:0:110 and back:180:0:110).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import statistics
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from wozway import read_frame_stamp  # noqa: E402

MODEL_URL = ("https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/"
             "float16/latest/gesture_recognizer.task")
MODEL_PATH = Path.home() / ".cache" / "wozway" / "gesture_recognizer.task"
SOURCE = "hands"
LENS_FOV = 200.0
# Finger chains of MediaPipe's 21-point hand (wrist 0; thumb 1-4; index 5-8; middle 9-12; ring 13-16; pinky 17-20).
CHAINS = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [0, 17, 18, 19, 20], [5, 9, 13, 17]]
COLORS = {"Left": "#33d1ff", "Right": "#ff5fd2"}
# Questions for the demo bot. Closed_Fist is left out: a hand on the wheel reads as a fist all the time.
DEFAULT_PROMPTS = {
    "Thumb_Up": "I saw a thumbs up. Is now a good time to talk?",
    "Thumb_Down": "Thumbs down, got it. I'll stay quiet for a while.",
    "Open_Palm": "Hi there! Want me to tell you what's around you?",
    "Pointing_Up": "What are you pointing at?",
    "Victory": "Peace! Should I remember this spot?",
    "ILoveYou": "Love you too. Should I save this moment?",
}


# ---- Rotations and the lens model: the conventions of server/frontend/projection-math.js ---------------------------

def rotation_matrix(yaw=0.0, pitch=0.0, roll=0.0):
    """3x3 matrix R with R @ v == transformRay(rotationMatrix(yaw, pitch, roll), v) in projection-math.js."""
    q, p, r = (math.radians(a) for a in (yaw, pitch, roll))
    cq, sq, cp, sp, cr, sr = math.cos(q), math.sin(q), math.cos(p), math.sin(p), math.cos(r), math.sin(r)
    column_major = [cq * cr - sq * sp * sr, cp * sr, -sq * cr - cq * sp * sr,
                    -cq * sr - sq * sp * cr, cp * cr, sq * sr - cq * sp * cr, sq * cp, sp, cq * cp]
    return np.array(column_major, dtype=np.float64).reshape(3, 3).T


def directions_to_packed(d, width, height, prefer_rear=None, lens_fov=LENS_FOV):
    """Unit directions (..., 3) to packed-frame pixel coordinates (x, y), NaN outside the lenses.
    Same model as directionToPackedUV / wozway.direction_to_pixel; `prefer_rear` mirrors the console's
    preferred-lens rule (use that lens while the direction is within its field), None = nearest lens."""
    dx, dy, dz = d[..., 0], d[..., 1], d[..., 2]
    half = math.radians(lens_fov / 2)
    rear = dz < 0
    theta = np.arccos(np.clip(np.abs(dz), 0, 1))
    if prefer_rear is not None:
        preferred = np.arccos(np.clip(-dz if prefer_rear else dz, -1, 1))
        use = preferred <= half
        rear = np.where(use, prefer_rear, rear)
        theta = np.where(use, preferred, theta)
    radius = theta / half
    n = np.hypot(dx, dy)
    safe = np.where(n > 1e-12, n, 1.0)
    lu = np.where(n > 1e-12, np.where(rear, -dx, dx) / safe * radius, 0.0)
    lv = np.where(n > 1e-12, dy / safe * radius, 0.0)
    cx = np.where(rear, 0.75, 0.25)
    u = cx + lu * 0.25
    v = 0.5 + lv * 0.25 * (width / height)
    ok = (radius <= 1) & (u >= 0) & (u <= 1) & (v >= 0) & (v <= 1)
    return np.where(ok, u * width, np.nan), np.where(ok, (1 - v) * height, np.nan)


def level_basis(up, previous=None):
    """The console's auto-level mount (cameraLevelBasis in camera-up.js) as a 3x3 matrix: columns right, up, heading in
    the camera frame, so Front looks along the lens axis made horizontal. `previous` is the last result (for the same
    hysteresis and sign continuity). Returns (matrix, alternate) or None for an unusable vector."""
    up = np.asarray(up, dtype=np.float64)
    if up.shape != (3,) or not np.all(np.isfinite(up)) or np.linalg.norm(up) < 1e-6:
        return None
    up = up / np.linalg.norm(up)
    horizontal = lambda axis: np.asarray(axis, dtype=np.float64) - up * float(np.dot(axis, up))  # noqa: E731
    lens = horizontal([0, 0, 1])
    alternate = np.linalg.norm(lens) < (0.45 if previous is not None and previous[1] else 0.3)
    heading = horizontal([1, 0, 0]) if alternate else lens
    heading = heading / np.linalg.norm(heading)
    if previous is not None and float(np.dot(heading, previous[0][:, 2])) < 0:
        heading = -heading
    right = np.cross(up, heading)
    return np.column_stack([right, up, heading]), bool(alternate)


def direction_angles(d):
    """Unit direction(s) (..., 3) to (yaw, pitch) degrees: yaw 0 front lens axis, +yaw right, +pitch up."""
    d = np.asarray(d, dtype=np.float64)
    return np.degrees(np.arctan2(d[..., 0], d[..., 2])), np.degrees(np.arcsin(np.clip(d[..., 1], -1, 1)))


@dataclass
class View:
    name: str
    yaw: float
    pitch: float
    fov: float
    width: int = 640
    height: int = 512
    mount: tuple = (0.0, 0.0, 0.0)
    _maps: dict = field(default_factory=dict, repr=False)

    def __post_init__(self):
        self._tan = math.tan(math.radians(self.fov) / 2)
        self.set_mount(rotation_matrix(*self.mount))

    def set_mount(self, matrix):
        """The level/mount rotation (3x3, the console's `mount` uniform). Drops cached remaps."""
        self.mount_matrix = np.asarray(matrix, dtype=np.float64)
        # The console's shader: d = mount * look * ray.
        self.rotation = self.mount_matrix @ rotation_matrix(self.yaw, self.pitch)
        self.prefer_rear = bool((self.rotation @ [0, 0, 1])[2] < 0)
        self._maps = {}

    def rays(self, x, y):
        """View pixel coordinates (top-left origin) to unit rays in the view frame (+y up, +z forward)."""
        sx = (np.asarray(x, dtype=np.float64) / self.width * 2 - 1) * self._tan
        sy = (1 - np.asarray(y, dtype=np.float64) / self.height * 2) * self._tan * self.height / self.width
        r = np.stack([sx, sy, np.ones_like(sx)], axis=-1)
        return r / np.linalg.norm(r, axis=-1, keepdims=True)

    def render(self, packed):
        """This view of a packed frame (BGR), via a cached remap per source size."""
        h, w = packed.shape[:2]
        if (w, h) not in self._maps:
            gx, gy = np.meshgrid(np.arange(self.width) + 0.5, np.arange(self.height) + 0.5)
            d = self.rays(gx, gy) @ self.rotation.T
            mx, my = directions_to_packed(d, w, h, self.prefer_rear)
            self._maps[(w, h)] = (np.nan_to_num(mx - 0.5, nan=-1).astype(np.float32),
                                  np.nan_to_num(my - 0.5, nan=-1).astype(np.float32))
        mx, my = self._maps[(w, h)]
        return cv2.remap(packed, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)

    def to_directions(self, x, y):
        """View pixel coordinates to camera-frame (yaw, pitch) degrees."""
        return direction_angles(self.rays(x, y) @ self.rotation.T)


# ---- Keypoint backends ---------------------------------------------------------------------------------------------
# Each backend maps a view image (BGR) to raw hands: dicts with kp (21, 2) view pixels in MediaPipe's keypoint order,
# score, side, side_score, gesture, gesture_score (gesture "" = classify from the keypoints with classify_gesture).

BACKENDS = ("mediapipe", "rtmw", "vision")
CACHE = Path.home() / ".cache" / "wozway"
_OPENMMLAB = "https://download.openmmlab.com/mmpose/v1/projects/"
_MIRROR = "https://huggingface.co/Tau-J/RTMPose/resolve/main/"  # rtmlib's mirror of the same files
RTMW_MODELS = {  # (cache name, zip path under _OPENMMLAB / _MIRROR)
    "person": ("yolox_tiny_8xb8-300e_humanart-6f3252f9.onnx", "rtmposev1/onnx_sdk/yolox_tiny_8xb8-300e_humanart-6f3252f9.zip"),
    "pose": ("rtmw-dw-l-m_simcc-cocktail14_270e-256x192_20231122.onnx",
             "rtmw/onnx_sdk/rtmw-dw-l-m_simcc-cocktail14_270e-256x192_20231122.zip"),
}


def ensure_model(path=MODEL_PATH):
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".part")
        urllib.request.urlretrieve(MODEL_URL, tmp)
        tmp.rename(path)
    return path


def rtmw_model_path(kind, download=True):
    """Path of an RTMW-backend ONNX file: ~/.cache/wozway, or rtmlib's cache; downloaded (zip -> end2end.onnx) if
    missing and `download`, else None."""
    import zipfile
    name, zip_path = RTMW_MODELS[kind]
    for p in (CACHE / name, Path.home() / ".cache" / "rtmlib" / "hub" / "checkpoints" / name):
        if p.exists():
            return p
    if not download:
        return None
    CACHE.mkdir(parents=True, exist_ok=True)
    tmp = CACHE / (name + ".zip.part")
    for base in (_OPENMMLAB, _MIRROR):
        try:
            urllib.request.urlretrieve(base + zip_path, tmp)
            break
        except OSError as e:
            error = e
    else:
        raise RuntimeError(f"could not download {zip_path}: {error}")
    with zipfile.ZipFile(tmp) as z:
        member = next(m for m in z.namelist() if m.endswith(".onnx"))
        (CACHE / (name + ".part")).write_bytes(z.read(member))
    (CACHE / (name + ".part")).rename(CACHE / name)
    tmp.unlink()
    return CACHE / name


class MediaPipeBackend:
    """MediaPipe Gesture Recognizer in VIDEO mode (per-view tracking state: one instance per view)."""
    per_view = True

    def __init__(self, model=None, num_hands=2, min_score=0.5):
        from mediapipe.tasks.python import BaseOptions, vision
        options = vision.GestureRecognizerOptions(
            base_options=BaseOptions(model_asset_path=str(model or ensure_model())),
            running_mode=vision.RunningMode.VIDEO, num_hands=num_hands,
            min_hand_detection_confidence=min_score, min_hand_presence_confidence=min_score,
            min_tracking_confidence=min_score)
        self.recognizer = vision.GestureRecognizer.create_from_options(options)

    def __call__(self, img, ts_ms):
        import mediapipe as mp
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        result = self.recognizer.recognize_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), ts_ms)
        h, w = img.shape[:2]
        out = []
        for i, landmarks in enumerate(result.hand_landmarks):
            side = result.handedness[i][0] if result.handedness and i < len(result.handedness) else None
            gesture = result.gestures[i][0] if result.gestures and i < len(result.gestures) and result.gestures[i] else None
            out.append({"kp": np.array([[lm.x * w, lm.y * h] for lm in landmarks]), "score": float(side.score) if side else 0.0,
                        "side": side.category_name if side else "?", "side_score": float(side.score) if side else 0.0,
                        "gesture": gesture.category_name if gesture else "None",
                        "gesture_score": float(gesture.score) if gesture else 0.0})
        return out


def _session(path):
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.log_severity_level = 3
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


def simcc_decode(simcc_x, simcc_y, centre, size, input_wh, split=2.0):
    """RTMPose/RTMW SimCC outputs (N, K, Wx), (N, K, Wy) of crops around `centre` (N, 2) with `size` (N, 2) (w, h in
    view pixels) -> keypoints (N, K, 2) in view pixels and scores (N, K) (mean of the two axis maxima)."""
    x = simcc_x.argmax(-1) / split / input_wh[0]
    y = simcc_y.argmax(-1) / split / input_wh[1]
    kp = np.stack([x, y], -1) * size[:, None, :] + (centre - size / 2)[:, None, :]
    return kp, 0.5 * (simcc_x.max(-1) + simcc_y.max(-1))


def crop_frames(boxes, input_wh, padding=1.25):
    """Person boxes (N, 4) xyxy -> crop centres (N, 2) and sizes (N, 2) at the model's aspect ratio, padded."""
    boxes = np.asarray(boxes, np.float64).reshape(-1, 4)
    centre = (boxes[:, :2] + boxes[:, 2:]) / 2
    size = (boxes[:, 2:] - boxes[:, :2]) * padding
    aspect = input_wh[0] / input_wh[1]
    wide = size[:, 0] > size[:, 1] * aspect
    size = np.where(wide[:, None], np.stack([size[:, 0], size[:, 0] / aspect], -1), np.stack([size[:, 1] * aspect, size[:, 1]], -1))
    return centre, size


# COCO-WholeBody indices: nose, eyes, ears 0-4; left hand 91-111, right hand 112-132 (the person's own sides).
WB_HANDS = (("Left", 91), ("Right", 112))


class RTMWBackend:
    """YOLOX-tiny person detector (416) + RTMW-l whole-body (256x192, 133 keypoints), onnxruntime CPU. Stateless."""
    per_view = False
    MEAN, STD = np.array([123.675, 116.28, 103.53], np.float32), np.array([58.395, 57.12, 57.375], np.float32)
    INPUT_WH = (192, 256)

    def __init__(self, min_score=0.4, person_score=0.3, max_people=6):
        self.det = _session(rtmw_model_path("person"))
        self.pose = _session(rtmw_model_path("pose"))
        self.min_score, self.person_score, self.max_people = min_score, person_score, max_people

    def people(self, img):
        """Person boxes (n, 5) xyxy + score. YOLOX takes raw BGR, top-left letterboxed to 416 with 114 padding."""
        h, w = img.shape[:2]
        ratio = min(416 / h, 416 / w)
        canvas = np.full((416, 416, 3), 114, np.uint8)
        canvas[:int(h * ratio), :int(w * ratio)] = cv2.resize(img, (int(w * ratio), int(h * ratio)), interpolation=cv2.INTER_LINEAR)
        dets = self.det.run(None, {"input": canvas.astype(np.float32).transpose(2, 0, 1)[None]})[0][0]
        dets = dets[dets[:, 4] > self.person_score].copy()
        dets[:, :4] /= ratio
        return nested_boxes_removed(dets)[: self.max_people]

    def whole_body(self, img, boxes):
        """133 keypoints (n, 133, 2) and scores (n, 133) per person box (RGB, ImageNet mean/std). One run per person:
        on the M2's CPU a batch of 2 took ~2.6x a single run."""
        centre, size = crop_frames(boxes[:, :4], self.INPUT_WH)
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        batch = []
        for (cx, cy), (bw, _) in zip(centre, size):
            s = self.INPUT_WH[0] / bw
            m = np.array([[s, 0, self.INPUT_WH[0] / 2 - s * cx], [0, s, self.INPUT_WH[1] / 2 - s * cy]], np.float32)
            crop = cv2.warpAffine(rgb, m, self.INPUT_WH, flags=cv2.INTER_LINEAR)
            batch.append(((crop.astype(np.float32) - self.MEAN) / self.STD).transpose(2, 0, 1))
        runs = [self.pose.run(None, {"input": x[None]}) for x in batch]
        simcc_x, simcc_y = np.concatenate([r[0] for r in runs]), np.concatenate([r[1] for r in runs])
        return simcc_decode(simcc_x, simcc_y, centre, size, self.INPUT_WH)

    def __call__(self, img, ts_ms=None):
        people = self.people(img)
        if not len(people):
            return []
        kps, scores = self.whole_body(img, people)
        out = []
        for kp, sc in zip(kps, scores):
            for side, start in WB_HANDS:
                hk, hs = kp[start:start + 21], sc[start:start + 21]
                score = float(hs.mean())
                if score < self.min_score:
                    continue
                # A hand at the face (chin, mouth, glasses: thinking, eating, a finger on the lips) shows no gesture.
                out.append({"kp": hk, "score": score, "side": side, "side_score": score,
                            "gesture": "None" if touches_face(hk, kp, sc) else "", "gesture_score": 0.0})
        return unique_hands(out)


def nested_boxes_removed(dets, overlap=0.85):
    """Person boxes (n, 5) xyxy + score, strongest first, with a box mostly inside (or around) a stronger one merged
    into it (union, so the crop still reaches the lap): the detector often adds an upper-body box inside a person's
    box, which would mean one person, two RTMW runs and every hand twice."""
    dets = np.asarray(dets, dtype=np.float64).reshape(-1, 5)
    area = lambda b: max(float((b[2] - b[0]) * (b[3] - b[1])), 1e-6)  # noqa: E731
    kept = []
    for d in dets[np.argsort(-dets[:, 4])]:
        for k in kept:
            inter = max(0.0, min(d[2], k[2]) - max(d[0], k[0])) * max(0.0, min(d[3], k[3]) - max(d[1], k[1]))
            if inter / min(area(d), area(k)) >= overlap:
                k[:4] = [min(d[0], k[0]), min(d[1], k[1]), max(d[2], k[2]), max(d[3], k[3])]
                break
        else:
            kept.append(d.copy())
    return np.array(kept).reshape(-1, 5)


def touches_face(hand_kp, body_kp, body_scores, min_score=0.3):
    """A thumb, index or middle fingertip within 1.5 eye distances of the nose, eyes or ears (COCO-WholeBody 0-4)."""
    if body_scores[1] < min_score or body_scores[2] < min_score:
        return False
    face = body_kp[:5][body_scores[:5] >= min_score]
    eye = float(np.linalg.norm(body_kp[1] - body_kp[2]))
    tips = np.asarray(hand_kp)[[4, 8, 12]]
    return bool(np.min(np.linalg.norm(tips[:, None] - face[None], axis=-1)) < 1.5 * max(eye, 1.0))


def unique_hands(raw):
    """Drop repeats of one hand (two person boxes on one person give RTMW the same hand twice): a hand whose keypoint
    box centre is within 0.35 x its size of a stronger hand's."""
    kept = []
    for r in sorted(raw, key=lambda r: -r["score"]):
        lo, hi = r["kp"].min(0), r["kp"].max(0)
        c, s = (lo + hi) / 2, float(np.max(hi - lo))
        if all(np.linalg.norm(c - kc) > 0.35 * max(s, ks) for _, kc, ks in kept):
            kept.append((r, c, s))
    return [r for r, _, _ in kept]


_VISION_JOINTS = ["VNHLKWRI", "VNHLKTCMC", "VNHLKTMP", "VNHLKTIP", "VNHLKTTIP", "VNHLKIMCP", "VNHLKIPIP", "VNHLKIDIP",
                  "VNHLKITIP", "VNHLKMMCP", "VNHLKMPIP", "VNHLKMDIP", "VNHLKMTIP", "VNHLKRMCP", "VNHLKRPIP", "VNHLKRDIP",
                  "VNHLKRTIP", "VNHLKPMCP", "VNHLKPPIP", "VNHLKPDIP", "VNHLKPTIP"]  # MediaPipe order


class VisionBackend:
    """macOS Vision VNDetectHumanHandPoseRequest (Apple SDK; Neural Engine). Stateless; macOS 11+ only. Faces come from
    VNDetectFaceRectanglesRequest in the same pass, so a hand at a face (chin, lips) gets no gesture, as with rtmw."""
    per_view = False

    def __init__(self, max_hands=2, min_score=0.3, faces=True):
        import Quartz  # noqa: F401
        import Vision  # noqa: F401
        self.max_hands, self.min_score, self.faces = max_hands, min_score, faces

    def __call__(self, img, ts_ms=None):
        import Quartz
        import Vision
        h, w = img.shape[:2]
        data = cv2.cvtColor(img, cv2.COLOR_BGR2RGBA).tobytes()
        cg = Quartz.CGImageCreate(w, h, 8, 32, w * 4, Quartz.CGColorSpaceCreateDeviceRGB(), Quartz.kCGImageAlphaNoneSkipLast,
                                  Quartz.CGDataProviderCreateWithData(None, data, len(data), None), None, False,
                                  Quartz.kCGRenderingIntentDefault)
        request = Vision.VNDetectHumanHandPoseRequest.alloc().init()
        request.setMaximumHandCount_(self.max_hands)
        face_request = Vision.VNDetectFaceRectanglesRequest.alloc().init() if self.faces else None
        Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg, {}).performRequests_error_(
            [request] + ([face_request] if face_request else []), None)
        faces = []
        for f in (face_request.results() or []) if face_request else []:
            (fx, fy), (fw, fh) = f.boundingBox().origin, f.boundingBox().size  # normalised, origin bottom-left
            faces.append((fx * w, (1 - fy - fh) * h, (fx + fw) * w, (1 - fy) * h))
        out = []
        for obs in request.results() or []:
            points, _ = obs.recognizedPointsForGroupKey_error_(Vision.VNHumanHandPoseObservationJointsGroupNameAll, None)
            kp, conf = np.zeros((21, 2)), np.zeros(21)
            for j, name in enumerate(_VISION_JOINTS):
                p = points.get(name)
                if p is not None and p.confidence() > 0:
                    kp[j] = (p.location().x * w, (1 - p.location().y) * h)  # Vision: normalised, origin bottom-left
                    conf[j] = p.confidence()
            if (conf > 0).sum() < 6 or conf.mean() < self.min_score:
                continue
            kp[conf == 0] = kp[conf > 0].mean(0)
            side = {1: "Right", -1: "Left"}.get(int(obs.chirality()), "?") if hasattr(obs, "chirality") else "?"
            out.append({"kp": kp, "score": float(conf.mean()), "side": side, "side_score": float(conf.mean()),
                        "gesture": "None" if any(at_face_box(kp, f) for f in faces) else "", "gesture_score": 0.0})
        return out


def at_face_box(hand_kp, face, margin=0.25):
    """A thumb, index or middle fingertip inside a face box (x0, y0, x1, y1, view pixels) grown by `margin` per side."""
    x0, y0, x1, y1 = face
    mx, my = (x1 - x0) * margin, (y1 - y0) * margin
    tips = np.asarray(hand_kp)[[4, 8, 12]]
    return bool(np.any((tips[:, 0] > x0 - mx) & (tips[:, 0] < x1 + mx) & (tips[:, 1] > y0 - my) & (tips[:, 1] < y1 + my)))


def resolve_backend(name, *, platform=None, has_module=None):
    """Turn 'auto' into a concrete backend name: vision on macOS, rtmw elsewhere, falling back to mediapipe."""
    if name != "auto":
        return name
    plat = sys.platform if platform is None else platform
    if has_module is None:
        import importlib.util
        has_module = lambda mod: importlib.util.find_spec(mod) is not None  # noqa: E731
    if plat == "darwin" and has_module("Vision"):
        return "vision"
    if has_module("onnxruntime"):
        return "rtmw"
    return "mediapipe"


def make_backend(name, num_hands=2, min_score=None):
    name = resolve_backend(name)
    if name == "mediapipe":
        return MediaPipeBackend(num_hands=num_hands, min_score=0.5 if min_score is None else min_score)
    if name == "rtmw":
        return RTMWBackend(min_score=0.4 if min_score is None else min_score)
    if name == "vision":
        return VisionBackend(max_hands=num_hands, min_score=0.3 if min_score is None else min_score)
    raise ValueError(f"unknown backend {name!r} (one of auto, {', '.join(BACKENDS)})")


def event_name(prefix, label):
    """Valid analysis event name matching server/validation.ts (^[a-z0-9][a-z0-9._-]{0,39}$)."""
    import re
    raw = f"{prefix}.{label}".lower()
    cleaned = re.sub(r"[^a-z0-9._-]+", "_", raw).strip("._-")
    return (cleaned or "event")[:40]


# ---- Gestures from keypoints (any backend) -------------------------------------------------------------------------
# Soft rules over 21 2D keypoints (image y down). Each finger gets an extension e in [0, 1]: its tip is farther from the
# wrist than its PIP joint, and it is straight. A gesture's score is the minimum over its conditions (extended -> e,
# curled -> 1 - e, direction -> soft angle test), so one wrong finger caps it; the best gesture wins at >= 0.5.

GESTURE_FINGERS = {"index": (5, 6, 7, 8), "middle": (9, 10, 11, 12), "ring": (13, 14, 15, 16), "pinky": (17, 18, 19, 20)}


def _soft(x, at, width):
    return 1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, (x - at) / width))))


def _cos(a, b):
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    return float(a @ b) / (na * nb) if na > 1e-6 and nb > 1e-6 else 0.0


def classify_gesture(kp):
    """(gesture, score) from 21 view keypoints (x, y) with y down, MediaPipe's labels; ("None", best score) if no
    gesture reaches 0.5."""
    kp = np.asarray(kp, dtype=np.float64)
    w, up = kp[0], np.array([0.0, -1.0])
    palm = max(float(np.linalg.norm(kp[9] - w)), 0.5 * float(np.linalg.norm(kp[5] - w) + np.linalg.norm(kp[17] - w)), 1e-6)
    e = {}
    for name, (mcp, pip, dip, tip) in GESTURE_FINGERS.items():
        ratio = float(np.linalg.norm(kp[tip] - w)) / max(float(np.linalg.norm(kp[pip] - w)), 1e-6)
        e[name] = 0.5 * _soft(ratio, 1.12, 0.06) + 0.5 * _soft(_cos(kp[pip] - kp[mcp], kp[tip] - kp[dip]), 0.45, 0.15)
    # thumb: straight at the IP joint, tip away from the index and middle knuckles (a tucked thumb lies across them)
    away = min(float(np.linalg.norm(kp[4] - kp[5])), float(np.linalg.norm(kp[4] - kp[9]))) / palm
    e["thumb"] = 0.5 * _soft(_cos(kp[3] - kp[2], kp[4] - kp[3]), 0.5, 0.15) + 0.5 * _soft(away, 0.55, 0.08)
    curled = min(1 - e["index"], 1 - e["middle"], 1 - e["ring"], 1 - e["pinky"])
    thumb_up = _cos(kp[4] - kp[2], up)
    thumb_vs_fingers = float(kp[4, 1] - kp[[6, 10, 14, 18], 1].mean()) / palm  # > 0: thumb tip below the folded fingers
    knuckles = max(float(np.linalg.norm(kp[5] - kp[17])), 1e-6)
    scores = {
        "Thumb_Up": min(e["thumb"], curled, _soft(thumb_up, 0.6, 0.1), _soft(-thumb_vs_fingers, 0.3, 0.1)),
        "Thumb_Down": min(e["thumb"], curled, _soft(-thumb_up, 0.6, 0.1), _soft(thumb_vs_fingers, 0.3, 0.1)),
        # a shown palm: knuckle line not collapsed (not a relaxed hand seen edge-on), fingers not crossed, pointing up
        "Open_Palm": min(e["index"], e["middle"], e["ring"], e["pinky"], _soft(e["thumb"], 0.35, 0.08),
                         _soft(knuckles / palm, 0.55, 0.06), _soft(float(np.linalg.norm(kp[8] - kp[20])) / knuckles, 0.8, 0.08),
                         _soft(_cos(kp[12] - w, up), 0.4, 0.12)),
        "Pointing_Up": min(e["index"], 1 - e["middle"], 1 - e["ring"], 1 - e["pinky"], _soft(_cos(kp[8] - kp[5], up), 0.5, 0.1)),
        "Victory": min(e["index"], e["middle"], 1 - e["ring"], 1 - e["pinky"],
                       _soft(float(np.linalg.norm(kp[8] - kp[12])) / palm, 0.35, 0.08)),
        "ILoveYou": min(e["thumb"], e["index"], 1 - e["middle"], 1 - e["ring"], e["pinky"]),
        "Closed_Fist": min(curled, 1 - e["thumb"]),
    }
    best = max(scores, key=scores.get)
    return (best if scores[best] >= 0.5 else "None"), round(scores[best], 3)


# ---- The analyzer --------------------------------------------------------------------------------------------------

@dataclass
class Hand:
    view: str
    side: str
    side_score: float
    gesture: str
    gesture_score: float
    kp: list            # 21 (yaw, pitch)
    kp_view: list       # 21 (x, y) in the view image
    centrality: float   # wrist distance from the view centre, 0 = centre, 1 = edge


class HandAnalyzer:
    """One keypoint backend over the views (MediaPipe: one instance per view, for its tracking state); not thread-safe,
    call from one thread. `backend` is a name from BACKENDS or a callable (img, ts_ms) -> raw hands shared by the views."""

    def __init__(self, views, model=None, num_hands=2, min_score=None, backend="auto"):
        self.views, self.num_hands = views, num_hands
        self.backend_name = resolve_backend(backend) if isinstance(backend, str) else "custom"
        if self.backend_name == "mediapipe":
            ms = 0.5 if min_score is None else min_score
            self.detectors = {v.name: MediaPipeBackend(model, num_hands, ms) for v in views}
        else:
            shared = make_backend(self.backend_name, num_hands, min_score) if isinstance(backend, str) else backend
            self.detectors = {v.name: shared for v in views}
        self.timing = {"render": [], "model": []}
        self._last_ts = -1

    def process(self, packed, ts_ms):
        """Hands in one packed frame. `ts_ms` must increase (MediaPipe VIDEO mode)."""
        ts_ms = max(int(ts_ms), self._last_ts + 1)
        self._last_ts = ts_ms
        hands, images = [], {}
        for v in self.views:
            t0 = time.perf_counter()
            img = v.render(packed)
            images[v.name] = img
            t1 = time.perf_counter()
            raw = self.detectors[v.name](img, ts_ms)
            t2 = time.perf_counter()
            self.timing["render"].append((t1 - t0) * 1000)
            self.timing["model"].append((t2 - t1) * 1000)
            for r in sorted(raw, key=lambda r: -r["score"])[: self.num_hands]:
                xs, ys = r["kp"][:, 0], r["kp"][:, 1]
                if r["gesture"]:
                    gesture, gesture_score = r["gesture"], r["gesture_score"]
                else:
                    gesture, gesture_score = classify_gesture(r["kp"])
                    gesture_score = gesture_score if gesture != "None" else 0.0
                yaw, pitch = v.to_directions(xs, ys)
                hands.append(Hand(v.name, r["side"], r["side_score"], gesture, gesture_score,
                                  [(round(float(a), 3), round(float(b), 3)) for a, b in zip(yaw, pitch)],
                                  [(float(a), float(b)) for a, b in zip(xs, ys)],
                                  float(math.hypot(xs[0] / v.width * 2 - 1, ys[0] / v.height * 2 - 1))))
        return dedupe(hands), images


def angle_between(a, b):
    (ya, pa), (yb, pb) = a, b
    va = np.array([math.cos(math.radians(pa)) * math.sin(math.radians(ya)), math.sin(math.radians(pa)), math.cos(math.radians(pa)) * math.cos(math.radians(ya))])
    vb = np.array([math.cos(math.radians(pb)) * math.sin(math.radians(yb)), math.sin(math.radians(pb)), math.cos(math.radians(pb)) * math.cos(math.radians(yb))])
    return math.degrees(math.acos(max(-1.0, min(1.0, float(va @ vb)))))


def dedupe(hands, within_deg=8.0):
    """One hand seen by two overlapping views: keep the view where its wrist is most central."""
    kept = []
    for h in sorted(hands, key=lambda h: h.centrality):
        if all(angle_between(h.kp[0], k.kp[0]) > within_deg for k in kept):
            kept.append(h)
    return kept


def overlay_shapes(hands):
    shapes = []
    for h in hands:
        color = COLORS.get(h.side, "#ffcc00")
        for chain in CHAINS:
            shapes.append({"line": [list(h.kp[i]) for i in chain], "color": color, "width": 3})
        shapes.append({"points": [list(p) for p in h.kp], "color": color, "size": 4})
        label = h.gesture.replace("_", " ") if h.gesture != "None" else "hand"
        tip = max(h.kp, key=lambda p: p[1])  # the highest keypoint, so the label sits above the hand
        shapes.append({"label": f"{label} {h.gesture_score:.2f}" if h.gesture != "None" else label, "at": [tip[0], tip[1] + 4]})
    return shapes[:64]


class GestureTrigger:
    """A gesture held for `hold_s` fires once, then not again for `cooldown_s` (and `global_s` after any event).
    Held = present in at least `presence` of the frames of the last `hold_s` seconds, with a mean score of at least
    `min_score`: one dropped frame doesn't reset it, and a relaxed hand MediaPipe half-reads as a gesture
    (scores ~0.5 on driving footage) doesn't fire."""

    def __init__(self, prompts, hold_s=0.6, cooldown_s=20.0, global_s=8.0, min_score=0.6, presence=0.7):
        self.prompts, self.hold_s, self.cooldown_s, self.global_s = prompts, hold_s, cooldown_s, global_s
        self.min_score, self.presence = min_score, presence
        self.history, self.fired, self.last_any = [], {}, -1e9  # history: (t, {gesture: best score})

    def update(self, hands, t):
        best = {}
        for h in hands:
            if h.gesture in self.prompts:
                best[h.gesture] = max(best.get(h.gesture, 0.0), h.gesture_score)
        self.history.append((t, best))
        while self.history and t - self.history[0][0] > self.hold_s:
            self.history.pop(0)
        if t - self.history[0][0] < self.hold_s * 0.8:  # not enough of a window yet
            return None
        for g in best:
            scores = [s.get(g, 0.0) for _, s in self.history]
            present = [x for x in scores if x > 0]
            if (len(present) >= self.presence * len(scores) and sum(present) / len(present) >= self.min_score
                    and t - self.fired.get(g, -1e9) >= self.cooldown_s and t - self.last_any >= self.global_s):
                self.fired[g], self.last_any = t, t
                return g
        return None


def summary(values):
    if not values:
        return None
    s = sorted(values)
    return {"p50": round(s[len(s) // 2], 1), "p90": round(s[int(len(s) * 0.9)], 1), "max": round(s[-1], 1)}


def parse_views(specs, mount, size):
    views = []
    for spec in specs or ["front:0:0:110", "back:180:0:110"]:
        name, yaw, pitch, fov = spec.split(":")
        views.append(View(name, float(yaw), float(pitch), float(fov), size[0], size[1], mount))
    return views


# ---- Offline: a recording in, results + a review video out ---------------------------------------------------------

def draw_review(images, hands, views, caption):
    panes = []
    for v in views:
        img = images[v.name].copy()
        for h in (h for h in hands if h.view == v.name):
            color = tuple(int(COLORS.get(h.side, "#ffcc00")[i:i + 2], 16) for i in (5, 3, 1))  # BGR
            pts = [(int(x), int(y)) for x, y in h.kp_view]
            for chain in CHAINS:
                cv2.polylines(img, [np.array([pts[i] for i in chain], np.int32)], False, color, 3, cv2.LINE_AA)
            for p in pts:
                cv2.circle(img, p, 4, (255, 255, 255), -1, cv2.LINE_AA)
            if h.gesture != "None":
                top = min(pts, key=lambda p: p[1])
                text = f"{h.gesture.replace('_', ' ')} {h.gesture_score:.2f}"
                cv2.putText(img, text, (top[0] - 60, max(24, top[1] - 14)), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 0, 0), 5, cv2.LINE_AA)
                cv2.putText(img, text, (top[0] - 60, max(24, top[1] - 14)), cv2.FONT_HERSHEY_SIMPLEX, 0.8, color, 2, cv2.LINE_AA)
        cv2.putText(img, v.name, (10, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (255, 255, 255), 2, cv2.LINE_AA)
        panes.append(img)
    out = np.hstack(panes)
    cv2.putText(out, caption, (10, out.shape[0] - 12), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2, cv2.LINE_AA)
    return out


def run_file(args):
    views = parse_views(args.view, tuple(args.mount), tuple(args.size))
    analyzer = HandAnalyzer(views, num_hands=args.num_hands, min_score=args.min_score, backend=args.backend)
    trigger = GestureTrigger(load_prompts(args.prompts), args.hold)
    cap = cv2.VideoCapture(args.video)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    if args.start:
        cap.set(cv2.CAP_PROP_POS_MSEC, args.start * 1000)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    stem = Path(args.video).stem + (f"-{int(args.start)}s" if args.start else "")
    results = (out / f"{stem}_analysis.jsonl").open("w")
    writer, index, analyzed, with_hands, gestures, events = None, 0, 0, 0, {}, []
    t_start = time.perf_counter()
    while True:
        ok, frame = cap.read()
        if not ok or (args.seconds and index / fps >= args.seconds):
            break
        index += 1
        if (index - 1) % args.stride:
            continue
        t = (args.start or 0) + (index - 1) / fps
        hands, images = analyzer.process(frame, t * 1000)
        analyzed += 1
        with_hands += bool(hands)
        for h in hands:
            gestures[h.gesture] = gestures.get(h.gesture, 0) + 1
        stamp = read_frame_stamp(frame)
        message = {"type": "analysis", "source": SOURCE, "kind": "frame", "frame": stamp, "at": int(time.time() * 1000),
                   "shapes": overlay_shapes(hands),
                   "data": {"t": round(t, 3), "frame_index": index - 1, "hands": [hand_data(h) for h in hands]}}
        results.write(json.dumps(message) + "\n")
        fired = trigger.update(hands, t)
        caption = f"{stem}  t={t:7.2f}s  hands={len(hands)}"
        if fired:
            events.append({"t": round(t, 2), "gesture": fired, "prompt": trigger.prompts[fired]})
            results.write(json.dumps({"type": "analysis", "source": SOURCE, "kind": "event", "name": event_name("gesture", fired),
                                      "frame": stamp, "at": int(time.time() * 1000), "shapes": [],
                                      "data": {"t": round(t, 3), "gesture": fired, "prompt": trigger.prompts[fired]}}) + "\n")
            print(f"  event at {t:7.2f}s: {fired} -> \"{trigger.prompts[fired]}\"", flush=True)
        if events and t - events[-1]["t"] < 3:
            caption += f"   BOT: \"{events[-1]['prompt']}\""
        review = draw_review(images, hands, views, caption)
        if writer is None:
            writer = cv2.VideoWriter(str(out / f"{stem}_review.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), fps / args.stride, review.shape[1::-1])
        writer.write(review)
        if analyzed % 150 == 0:
            print(f"  {t:7.1f}s  {analyzed} frames, {with_hands} with hands, model p50 {summary(analyzer.timing['model'])['p50']} ms/view", flush=True)
    cap.release()
    results.close()
    if writer:
        writer.release()
    wall = time.perf_counter() - t_start
    stats = {"video": args.video, "start": args.start, "frames_analyzed": analyzed, "frames_with_hands": with_hands,
             "views": [v.name for v in views], "mount": args.mount, "backend": analyzer.backend_name, "gestures": gestures, "events": events,
             "ms_per_view": {k: summary(v) for k, v in analyzer.timing.items()},
             "ms_per_frame_wall": round(wall / max(analyzed, 1) * 1000, 1), "results": str(out / f"{stem}_analysis.jsonl"),
             "review": str(out / f"{stem}_review.mp4")}
    (out / f"{stem}_stats.json").write_text(json.dumps(stats, indent=1))
    print(json.dumps(stats, indent=1))


def hand_data(h):
    return {"view": h.view, "side": h.side, "side_score": round(h.side_score, 3), "gesture": h.gesture,
            "gesture_score": round(h.gesture_score, 3), "kp": h.kp}


def load_prompts(path):
    return json.loads(Path(path).read_text()) if path else dict(DEFAULT_PROMPTS)


# ---- Live: the stream in, overlays + events (+ speech) out ---------------------------------------------------------

async def run_live(args):
    from wozway import WizardClient
    auto = args.mount == "auto"
    views = parse_views(args.view, (0.0, 0.0, 0.0) if auto else tuple(args.mount), tuple(args.size))
    level = None  # (basis, alternate) as last applied
    worker = ThreadPoolExecutor(max_workers=1)  # MediaPipe always on the same thread
    loop = asyncio.get_running_loop()
    analyzer = await loop.run_in_executor(worker, lambda: HandAnalyzer(
        views, num_hands=args.num_hands, min_score=args.min_score, backend=args.backend))
    trigger = GestureTrigger(load_prompts(args.prompts), args.hold)
    sent = failed = frames = 0
    started = last_report = time.monotonic()
    async with WizardClient(args.server) as client:
        print(f"Watching {args.server} ({analyzer.backend_name}); sending as '{SOURCE}'" + (" and speaking on gestures" if args.speak else ""), flush=True)
        async for f in client.frames():
            if args.seconds and time.monotonic() - started > args.seconds:
                break
            frames += 1
            if auto:
                # Level the views like the console: from the camera's own up vector; re-level only on a real change.
                up = client.camera_up()
                basis = level_basis(up, level) if up is not None else None
                if basis is not None and (level is None or np.degrees(np.arccos(np.clip((np.trace(level[0].T @ basis[0]) - 1) / 2, -1, 1))) > 1.0):
                    level = basis
                    await loop.run_in_executor(worker, lambda: [v.set_mount(basis[0]) for v in views])
                    print(f"  levelled from camera up {np.round(up, 3).tolist()}" + (" (side axis)" if basis[1] else ""), flush=True)
            hands, _ = await loop.run_in_executor(worker, analyzer.process, f.image, (f.received_at - started) * 1000)
            try:
                await client.send_analysis(SOURCE, overlay_shapes(hands), frame=f.stamp,
                                           data={"hands": [hand_data(h) for h in hands]})
                sent += 1
            except ConnectionError:
                failed += 1
            fired = trigger.update(hands, time.monotonic())
            if fired:
                prompt = trigger.prompts[fired]
                print(f"  gesture {fired} -> \"{prompt}\"", flush=True)
                try:
                    await client.send_analysis(SOURCE, [], frame=f.stamp, kind="event", name=event_name("gesture", fired),
                                               data={"gesture": fired, "prompt": prompt})
                    if args.speak:
                        await client.speak(prompt)
                except ConnectionError:
                    print("  event/speech not delivered (connection); not retried", flush=True)
            if time.monotonic() - last_report > 10:
                last_report = time.monotonic()
                print(f"  {frames} frames, {sent} sent, {failed} failed; model p50 {summary(analyzer.timing['model'][-300:])['p50']} ms/view, "
                      f"render p50 {summary(analyzer.timing['render'][-300:])['p50']} ms/view", flush=True)
    worker.shutdown()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="mode", required=True)
    for name in ("file", "live"):
        p = sub.add_parser(name)
        if name == "file":
            p.add_argument("video")
            p.add_argument("--out", default="hands-out")
            p.add_argument("--start", type=float, default=0.0)
            p.add_argument("--stride", type=int, default=1, help="analyse every Nth frame")
        else:
            p.add_argument("--server", default="https://wozway.farlab.me")
            p.add_argument("--speak", action="store_true", help="speak the gesture's question in the car")
        p.add_argument("--seconds", type=float, default=0.0)
        p.add_argument("--view", action="append", help="name:yaw:pitch:fov (repeatable)")
        p.add_argument("--mount", type=lambda s: s if s == "auto" else [float(x) for x in s.split(",")],
                       default="auto" if name == "live" else [0.0, 0.0, 0.0],
                       help="yaw,pitch,roll degrees, or 'auto' (live: level from the camera, as the console does)")
        p.add_argument("--size", type=lambda s: [int(x) for x in s.split("x")], default=[640, 512])
        p.add_argument("--num-hands", type=int, default=2)
        p.add_argument("--backend", choices=("auto", *BACKENDS), default="auto", help="keypoint model (default: auto)")
        p.add_argument("--min-score", type=float, default=None,
                       help="hand presence threshold (default per backend: mediapipe 0.5, rtmw 0.4, vision 0.3)")
        p.add_argument("--hold", type=float, default=0.6, help="seconds a gesture must be held to fire")
        p.add_argument("--prompts", help="JSON {gesture: question} replacing the defaults")
    args = ap.parse_args()
    if args.mode == "file":
        run_file(args)
    else:
        asyncio.run(run_live(args))


if __name__ == "__main__":
    main()
