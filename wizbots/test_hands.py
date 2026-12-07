# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26,<3", "opencv-python>=4.9,<6", "websockets>=15,<16"]
# ///
"""Offline tests for hands.py's geometry: it must agree with wozway.py and with the console's projection-math.js.
Run: uv run --no-project --script test_hands.py  (the JS cross-check needs bun)."""

import importlib.util
import json
import math
import random
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import hands  # noqa: E402
from wozway import direction_to_pixel, pixel_to_direction  # noqa: E402


def unit(yaw, pitch):
    q, p = math.radians(yaw), math.radians(pitch)
    return np.array([math.cos(p) * math.sin(q), math.sin(p), math.cos(p) * math.cos(q)])


class Geometry(unittest.TestCase):
    def test_vectorized_lens_model_matches_the_scalar_one(self):
        rnd = random.Random(7)
        for _ in range(2000):
            yaw, pitch = rnd.uniform(-180, 180), rnd.uniform(-89, 89)
            x, y = hands.directions_to_packed(unit(yaw, pitch)[None, :], 1920, 960)
            expected = direction_to_pixel(yaw, pitch, 1920, 960)
            if expected is None:
                self.assertTrue(np.isnan(x[0]))
            else:
                self.assertAlmostEqual(float(x[0]), expected[0], places=6)
                self.assertAlmostEqual(float(y[0]), expected[1], places=6)

    def test_angles_round_trip_through_the_packed_frame(self):
        rnd = random.Random(3)
        for _ in range(500):
            yaw, pitch = rnd.uniform(-180, 180), rnd.uniform(-80, 80)
            x, y = hands.directions_to_packed(unit(yaw, pitch)[None, :], 1920, 960)
            back = pixel_to_direction(float(x[0]), float(y[0]), 1920, 960)
            self.assertLess(float(np.linalg.norm(unit(*back) - unit(yaw, pitch))), 1e-9)

    def test_view_centre_looks_along_mount_times_look(self):
        v = hands.View("t", 30, 10, 90, 640, 480, (0, 0, 90))
        yaw, pitch = v.to_directions(320, 240)
        expected = hands.rotation_matrix(0, 0, 90) @ hands.rotation_matrix(30, 10) @ [0, 0, 1]
        got = unit(float(yaw), float(pitch))
        self.assertLess(np.linalg.norm(got - expected), 1e-9)
        # A pixel's direction lands back on that pixel of the view after reprojection.
        d = unit(*map(float, v.to_directions(100, 400)))
        local = v.rotation.T @ d
        sx, sy = local[0] / local[2], local[1] / local[2]
        t = math.tan(math.radians(45))
        self.assertAlmostEqual((sx / t + 1) / 2 * 640, 100, places=6)
        self.assertAlmostEqual((1 - sy / (t * 480 / 640)) / 2 * 480, 400, places=6)

    def test_render_samples_the_expected_lens(self):
        packed = np.zeros((960, 1920, 3), np.uint8)
        packed[:, :960] = (0, 0, 255)   # left circle = front lens: red
        packed[:, 960:] = (255, 0, 0)   # right circle = back lens: blue
        front = hands.View("front", 0, 0, 100, 64, 48).render(packed)
        back = hands.View("back", 180, 0, 100, 64, 48).render(packed)
        self.assertEqual(tuple(front[24, 32]), (0, 0, 255))
        self.assertEqual(tuple(back[24, 32]), (255, 0, 0))

    @unittest.skipUnless(shutil.which("bun"), "bun not installed")
    def test_rotation_and_lens_agree_with_the_console(self):
        cases = [(0, 0, 0), (30, -20, 10), (-150, 45, 90), (180, 0, -90), (12.5, 80, 33)]
        dirs = [(10, 5), (-100, -30), (170, 20), (0, 89), (90, 0)]
        js = f"""
            import {{ rotationMatrix, directionToPackedUV }} from '{(HERE.parent / 'server/frontend/projection-math.js').as_posix()}';
            const vec = (y, p) => {{ const q = y * Math.PI / 180, r = p * Math.PI / 180; return [Math.cos(r) * Math.sin(q), Math.sin(r), Math.cos(r) * Math.cos(q)]; }};
            console.log(JSON.stringify({{ m: {json.dumps(cases)}.map(c => rotationMatrix(...c)),
                uv: {json.dumps(dirs)}.map(([y, p]) => directionToPackedUV(vec(y, p))) }}));"""
        out = json.loads(subprocess.run(["bun", "-e", js], capture_output=True, text=True, check=True, cwd=HERE).stdout)
        for case, m in zip(cases, out["m"]):
            R = hands.rotation_matrix(*case)
            for v in (np.array([1.0, 0, 0]), np.array([0, 1.0, 0]), np.array([0.2, -0.3, 0.93])):
                js_v = [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]]
                self.assertLess(np.linalg.norm(R @ v - js_v), 1e-12)
        for (yaw, pitch), uv in zip(dirs, out["uv"]):
            x, y = hands.directions_to_packed(unit(yaw, pitch)[None, :], 1920, 960)
            if uv["valid"]:
                self.assertAlmostEqual(float(x[0]), uv["u"] * 1920, places=6)
                self.assertAlmostEqual(float(y[0]), (1 - uv["v"]) * 960, places=6)

    @unittest.skipUnless(shutil.which("bun"), "bun not installed")
    def test_auto_level_matches_the_console(self):
        ups = [[0, 1, 0], [0.99, 0.1, 0.05], [-0.2, 0.3, 0.93], [0.05, 0.02, 0.998], [0.7, -0.7, 0.14]]
        js = f"""
            import {{ cameraLevelBasis }} from '{(HERE.parent / "server/frontend/camera-up.js").as_posix()}';
            let prev = null; const out = [];
            for (const up of {json.dumps(ups)}) {{ prev = cameraLevelBasis(up, prev); out.push(prev); }}
            console.log(JSON.stringify(out));"""
        out = json.loads(subprocess.run(["bun", "-e", js], capture_output=True, text=True, check=True, cwd=HERE).stdout)
        prev = None
        for up, js_basis in zip(ups, out):
            prev = hands.level_basis(up, prev)
            m = js_basis["matrix"]  # column-major, as uploaded to WebGL
            self.assertLess(np.abs(prev[0] - np.array(m).reshape(3, 3).T).max(), 1e-12)
            self.assertEqual(prev[1], js_basis["alternate"])

    def test_set_mount_relevels_the_view(self):
        v = hands.View("t", 0, 0, 90, 64, 48)
        packed = np.zeros((960, 1920, 3), np.uint8); packed[:, :960] = (0, 0, 255); packed[:, 960:] = (255, 0, 0)
        self.assertEqual(tuple(v.render(packed)[24, 32]), (0, 0, 255))
        v.set_mount(hands.rotation_matrix(180, 0, 0))  # now looking out of the back lens
        self.assertEqual(tuple(v.render(packed)[24, 32]), (255, 0, 0))


class Trigger(unittest.TestCase):
    def hand(self, gesture, score=0.9):
        return hands.Hand("front", "Right", 0.9, gesture, score, [(0, 0)] * 21, [(0, 0)] * 21, 0.1)

    def feed(self, trigger, start, seconds, make, fps=30):
        """Frames from start to start+seconds; returns [(t, fired)] for frames that fired."""
        fired = []
        for i in range(int(seconds * fps)):
            t = start + i / fps
            g = trigger.update(make(i), t)
            if g:
                fired.append((round(t, 2), g))
        return fired

    def test_a_held_gesture_fires_once_after_the_hold_then_cools_down(self):
        t = hands.GestureTrigger({"Thumb_Up": "q?"}, hold_s=0.6, cooldown_s=20, global_s=8)
        fired = self.feed(t, 0, 3, lambda i: [self.hand("Thumb_Up")])
        self.assertEqual(len(fired), 1)
        self.assertTrue(0.45 <= fired[0][0] <= 0.65, fired)  # about the hold, not before
        self.assertEqual(self.feed(t, 10, 3, lambda i: [self.hand("Thumb_Up")]), [])  # within the 20 s cooldown
        self.assertEqual(len(self.feed(t, 25, 3, lambda i: [self.hand("Thumb_Up")])), 1)

    def test_one_dropped_frame_does_not_reset_the_hold(self):
        t = hands.GestureTrigger({"Thumb_Up": "q?"}, hold_s=0.6)
        self.assertEqual(len(self.feed(t, 0, 1.5, lambda i: [] if i % 5 == 4 else [self.hand("Thumb_Up")])), 1)

    def test_weak_or_sparse_readings_and_unprompted_gestures_never_fire(self):
        for make in (lambda i: [self.hand("Thumb_Up", 0.55)],                       # relaxed hand, ~0.5 scores
                     lambda i: [self.hand("Thumb_Up")] if i % 2 else [],            # present half the time
                     lambda i: [self.hand("Closed_Fist")]):                         # no prompt for a fist
            self.assertEqual(self.feed(hands.GestureTrigger({"Thumb_Up": "q?"}, hold_s=0.6), 0, 3, make), [])


def synthetic_hand(fingers="11111", thumb="out", rotate=0.0, scale=1.0, offset=(300.0, 300.0), spread=1.0):
    """21 view keypoints (y down) of a hand pointing up, palm to the camera. `fingers`: index..pinky as 1 extended /
    0 curled (the first character is ignored: the thumb is `thumb`: out | up | tucked). Then rotated (degrees, + is
    clockwise on screen), scaled and moved; `spread` fans the extended fingers apart."""
    kp = np.zeros((21, 2))
    mcps = {5: (-12, -40), 9: (-3, -42), 13: (6, -40), 17: (14, -36)}
    fan = {5: -6 * spread, 9: 2 * spread, 13: 5 * spread, 17: 8 * spread}
    for k, (finger, mcp) in enumerate(mcps.items()):
        mx, my = mcp
        if fingers[k + 1] == "1":
            s = fan[finger]
            chain = [(mx, my), (mx + s * 0.4, my - 14), (mx + s * 0.7, my - 24), (mx + s, my - 32)]
        else:  # folded: PIP a little above the knuckle, the tip back down toward the palm
            chain = [(mx, my), (mx, my - 9), (mx + 1, my - 2), (mx + 1, my + 4)]
        kp[finger:finger + 4] = chain
    kp[1:5] = {"out": [(-14, -10), (-24, -18), (-30, -26), (-36, -34)],
               "up": [(-8, -14), (-12, -34), (-13, -52), (-14, -70)],
               "tucked": [(-12, -12), (-16, -22), (-10, -30), (-2, -32)]}[thumb]
    a = math.radians(rotate)
    rot = np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]])
    return (kp @ rot.T) * scale + np.asarray(offset)


class Gestures(unittest.TestCase):
    def label(self, kp):
        return hands.classify_gesture(kp)[0]

    def test_canonical_hands(self):
        self.assertEqual(self.label(synthetic_hand("11111", "out")), "Open_Palm")
        self.assertEqual(self.label(synthetic_hand("00000", "up")), "Thumb_Up")
        self.assertEqual(self.label(synthetic_hand("00000", "up", rotate=180)), "Thumb_Down")
        self.assertEqual(self.label(synthetic_hand("01000", "tucked")), "Pointing_Up")
        self.assertEqual(self.label(synthetic_hand("01100", "tucked", spread=2.5)), "Victory")
        self.assertNotEqual(self.label(synthetic_hand("01100", "tucked", spread=0.2)), "Victory")  # two fingers together
        self.assertEqual(self.label(synthetic_hand("01001", "out")), "ILoveYou")
        self.assertEqual(self.label(synthetic_hand("00000", "tucked")), "Closed_Fist")

    def test_scale_and_position_do_not_matter(self):
        for fingers, thumb, expected in (("11111", "out", "Open_Palm"), ("00000", "up", "Thumb_Up"), ("01100", "tucked", "Victory")):
            for scale, offset in ((0.4, (20, 30)), (3.0, (600, 100))):
                self.assertEqual(self.label(synthetic_hand(fingers, thumb, scale=scale, offset=offset, spread=2.5)), expected)

    def test_direction_rules(self):
        # an open hand lying sideways (a relaxed hand on the lap or wheel) is not a shown palm
        self.assertNotEqual(self.label(synthetic_hand("11111", "out", rotate=90)), "Open_Palm")
        # a sideways thumb on a fist is neither up nor down; an index pointing down is not Pointing_Up
        self.assertNotIn(self.label(synthetic_hand("00000", "up", rotate=90)), ("Thumb_Up", "Thumb_Down"))
        self.assertNotEqual(self.label(synthetic_hand("01000", "tucked", rotate=180)), "Pointing_Up")
        # an open palm seen edge-on (knuckle line collapsed) is not a shown palm either
        edge_on = synthetic_hand("11111", "out")
        edge_on[:, 0] = 300 + (edge_on[:, 0] - 300) * 0.25
        self.assertNotEqual(self.label(edge_on), "Open_Palm")

    def test_scores_are_bounded(self):
        for f in ("11111", "00000", "01000", "01100", "10101"):
            label, score = hands.classify_gesture(synthetic_hand(f, "out"))
            self.assertTrue(0.0 <= score <= 1.0)
            self.assertEqual(label == "None", score < 0.5)


class Backends(unittest.TestCase):
    def test_simcc_decode_maps_bins_back_to_view_pixels(self):
        # one crop 192x256 (input) covering a 96x128 px region centred at (500, 300): bin = 2 x input pixel
        sx, sy = np.zeros((1, 2, 384)), np.zeros((1, 2, 512))
        sx[0, 0, 192], sy[0, 0, 256] = 0.9, 0.7   # input centre -> region centre
        sx[0, 1, 0], sy[0, 1, 0] = 0.5, 0.5       # input top-left -> region top-left
        kp, score = hands.simcc_decode(sx, sy, np.array([[500.0, 300.0]]), np.array([[96.0, 128.0]]), (192, 256))
        np.testing.assert_allclose(kp[0, 0], [500, 300])
        np.testing.assert_allclose(kp[0, 1], [452, 236])
        np.testing.assert_allclose(score[0], [0.8, 0.5])

    def test_crop_frames_pad_and_keep_the_model_aspect(self):
        centre, size = hands.crop_frames([[100, 100, 200, 400], [0, 0, 300, 100]], (192, 256))
        np.testing.assert_allclose(centre, [[150, 250], [150, 50]])
        np.testing.assert_allclose(size[:, 0] / size[:, 1], 0.75)
        np.testing.assert_allclose(size[0], [281.25, 375])   # tall box: height x 1.25, width from the aspect
        np.testing.assert_allclose(size[1], [375, 500])      # wide box: width x 1.25

    def test_analyzer_with_a_keypoint_backend_classifies_and_maps_hands(self):
        v = hands.View("front", 0, 0, 100, 640, 480)
        palm, fist = synthetic_hand("11111", "out", offset=(200, 300)), synthetic_hand("00000", "up", offset=(450, 300))
        raw = [{"kp": palm, "score": 0.9, "side": "Left", "side_score": 0.9, "gesture": "", "gesture_score": 0.0},
               {"kp": fist, "score": 0.8, "side": "Right", "side_score": 0.8, "gesture": "", "gesture_score": 0.0},
               {"kp": fist + 50, "score": 0.3, "side": "Right", "side_score": 0.3, "gesture": "None", "gesture_score": 0.0}]
        analyzer = hands.HandAnalyzer([v], num_hands=2, backend=lambda img, ts: raw)
        found, _ = analyzer.process(np.zeros((960, 1920, 3), np.uint8), 0)
        self.assertEqual(sorted(h.gesture for h in found), ["Open_Palm", "Thumb_Up"])  # the weakest third is capped
        h = next(h for h in found if h.gesture == "Open_Palm")
        yaw, pitch = v.to_directions(palm[:, 0], palm[:, 1])
        self.assertAlmostEqual(h.kp[0][0], round(float(yaw[0]), 3))
        self.assertAlmostEqual(h.kp[0][1], round(float(pitch[0]), 3))
        self.assertGreaterEqual(h.gesture_score, 0.5)
        data = hands.hand_data(h)
        self.assertEqual(set(data), {"view", "side", "side_score", "gesture", "gesture_score", "kp"})
        self.assertTrue(any(s.get("label", "").startswith("Open Palm") for s in hands.overlay_shapes(found)))

    @unittest.skipUnless(importlib.util.find_spec("onnxruntime") and all(hands.rtmw_model_path(k, download=False) for k in hands.RTMW_MODELS),
                         "onnxruntime or the RTMW models missing (uv run hands.py file ... --backend rtmw fetches them)")
    def test_rtmw_backend_runs_on_an_empty_view(self):
        backend = hands.RTMWBackend()
        self.assertEqual(backend(np.zeros((512, 640, 3), np.uint8)), [])
        self.assertEqual(backend.people(np.zeros((512, 640, 3), np.uint8)).shape[1], 5)

    @unittest.skipUnless(sys.platform == "darwin", "macOS Vision only")
    def test_vision_backend_runs_on_an_empty_view(self):
        try:
            backend = hands.VisionBackend()
        except ImportError:
            self.skipTest("pyobjc-framework-Vision not installed")
        self.assertEqual(backend(np.zeros((512, 640, 3), np.uint8)), [])

    def test_repeated_hands_are_dropped(self):
        palm = synthetic_hand("11111", "out", offset=(200, 300))
        raw = [{"kp": palm, "score": 0.6}, {"kp": palm + 3, "score": 0.8}, {"kp": palm + 200, "score": 0.5}]
        kept = hands.unique_hands(raw)
        self.assertEqual([r["score"] for r in kept], [0.8, 0.5])

    def test_a_fingertip_in_a_face_box_is_flagged(self):
        face = (270, 160, 330, 240)
        self.assertTrue(hands.at_face_box(synthetic_hand("01000", "tucked", offset=(305, 300)), face))   # index tip at the chin
        self.assertFalse(hands.at_face_box(synthetic_hand("11111", "out", offset=(450, 300)), face))

    def test_nested_person_boxes_are_dropped(self):
        person, upper_body, neighbour = [100, 50, 300, 450, 0.9], [120, 60, 290, 250, 0.95], [280, 80, 480, 470, 0.6]
        kept = hands.nested_boxes_removed(np.array([person, upper_body, neighbour]))
        self.assertEqual(kept[:, 4].tolist(), [0.95, 0.6])   # strongest first; the nested pair becomes one box
        np.testing.assert_allclose(kept[0, :4], [100, 50, 300, 450])  # their union, so the crop still reaches the lap
        self.assertEqual(hands.nested_boxes_removed(np.zeros((0, 5))).shape, (0, 5))

    def test_a_hand_at_the_face_is_flagged(self):
        body = np.zeros((133, 2)); scores = np.ones(133)
        body[0], body[1], body[2], body[3], body[4] = (300, 200), (290, 190), (310, 190), (280, 195), (320, 195)
        finger_on_lips = synthetic_hand("01000", "tucked", offset=(305, 262))   # index tip at about (293, 210)
        waving = synthetic_hand("11111", "out", offset=(450, 300))
        self.assertTrue(hands.touches_face(finger_on_lips, body, scores))
        self.assertFalse(hands.touches_face(waving, body, scores))
        scores[1] = 0.1  # no face seen: never flagged
        self.assertFalse(hands.touches_face(finger_on_lips, body, scores))

    def test_unknown_backend_is_an_error(self):
        with self.assertRaises(ValueError):
            hands.make_backend("nope")

    def test_auto_backend_picks_vision_on_mac_and_rtmw_elsewhere(self):
        self.assertEqual(hands.resolve_backend("auto", platform="darwin", has_module=lambda m: m == "Vision"), "vision")
        self.assertEqual(hands.resolve_backend("auto", platform="darwin", has_module=lambda m: m == "onnxruntime"), "rtmw")
        self.assertEqual(hands.resolve_backend("auto", platform="linux", has_module=lambda m: True), "rtmw")
        self.assertEqual(hands.resolve_backend("auto", platform="linux", has_module=lambda m: False), "mediapipe")
        self.assertEqual(hands.resolve_backend("mediapipe", platform="darwin", has_module=lambda m: True), "mediapipe")

    def test_event_names_match_server_validation(self):
        for gesture in hands.DEFAULT_PROMPTS:
            name = hands.event_name("gesture", gesture)
            self.assertRegex(name, r"^[a-z0-9][a-z0-9._-]{0,39}$")
        self.assertEqual(hands.event_name("gesture", "Thumb_Up"), "gesture.thumb_up")


class Shapes(unittest.TestCase):
    def test_overlay_fits_the_analysis_limits(self):
        h = hands.Hand("front", "Left", 0.9, "Thumb_Up", 0.91, [(i, -i) for i in range(21)], [(0, 0)] * 21, 0.1)
        shapes = hands.overlay_shapes([h, h])
        self.assertLessEqual(len(shapes), 64)
        self.assertTrue(all(len(s.get("line", s.get("points", []))) <= 64 for s in shapes))
        self.assertTrue(any(s.get("label") == "Thumb Up 0.91" for s in shapes))


if __name__ == "__main__":
    unittest.main()
