# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx>=0.28,<1", "numpy>=1.26,<3", "opencv-python>=4.9,<6", "websockets>=15,<16"]
# ///
"""Offline tests for decisions.py: question sets load and fit both backends' limits; request bodies have each backend's
shape; answers from either backend compact the same way. Run: uv run --no-project --script test_decisions.py"""

import asyncio
import json
import os
import shutil
import subprocess
import sys
import time
import unittest
from pathlib import Path

import httpx

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import decisions  # noqa: E402


class QuestionSets(unittest.TestCase):
    def test_every_bundled_set_loads_and_fits_both_backends(self):
        for path in sorted((HERE / "questions").glob("*.json")):
            q = decisions.load_question_set(path.stem)
            self.assertTrue(q["context"] and q["views"], path)
            all_keys = set(q["questions"]) | set(q["fields"])
            self.assertTrue(all_keys, path)
            self.assertLessEqual(len(q["questions"]), 64, path)  # Decision 3.0's per-request limit
            for key, spec in q["questions"].items():
                self.assertRegex(key, r"^[A-Za-z0-9_-]{1,64}$")
                self.assertIn(spec["type"], ("noul", "choice", "score"))
                self.assertTrue(spec["instructions"])
                if spec["type"] == "choice":
                    self.assertTrue(2 <= len(spec["criteria"]) <= 255, key)
                if spec["type"] == "score":
                    self.assertTrue(2 <= len(spec["criteria"]) <= 10, key)  # d3 allows 2-10 levels
            for key, spec in q["fields"].items():
                self.assertRegex(key, r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
                self.assertIn(spec["type"], ("text", "number", "boolean", "enum", "estimate", "list"))
            for v in q["views"]:
                name, *nums = v.split(":")
                self.assertEqual(len(nums), 3, v)
            for tr in q["triggers"]:
                self.assertRegex(decisions.event_name("trigger", tr["name"]), r"^[a-z0-9][a-z0-9._-]{0,39}$")
                for k in tr.get("when", {}):
                    self.assertIn(k, all_keys, (path, tr["name"], k))
                for k in (tr.get("after") or {}):
                    if k != "within_s":
                        self.assertIn(k, all_keys, (path, tr["name"], k))

    def test_gestures_are_not_asked(self):
        for path in (HERE / "questions").glob("*.json"):
            self.assertNotIn("gesture", decisions.load_question_set(path.stem)["questions"])  # the hands WizBot's job


class TriggersAndHud(unittest.TestCase):
    def noul(self, p):
        return {"type": "noul", "noul": p, "confidence": max(p, 1 - p)}

    def choice(self, c, conf=0.9):
        return {"type": "choice", "choice": c, "confidence": conf}

    def test_conditions_handle_noul_choice_and_score(self):
        self.assertTrue(decisions.match_condition(self.noul(0.75), ">=0.7"))
        self.assertFalse(decisions.match_condition(self.noul(0.65), ">=0.7"))
        self.assertTrue(decisions.match_condition(self.choice("phone", 0.8), "==phone@0.6"))
        self.assertFalse(decisions.match_condition(self.choice("phone", 0.4), "==phone@0.6"))
        self.assertTrue(decisions.match_condition(self.choice("tool", 0.8), "!=nothing@0.5"))
        self.assertTrue(decisions.match_condition({"type": "score", "score": 2.4, "confidence": 0.7}, ">=2.0"))

    def test_transition_trigger_requires_prior_state_hold_and_cooldown(self):
        spec = [{"name": "good_time_ready", "when": {"good_time": ">=0.7"},
                 "after": {"good_time": "<=0.4", "within_s": 20}, "hold_s": 1.0, "cooldown_s": 15,
                 "prompt": "Finished with {object}?"}]
        eng = decisions.TriggerEngine(spec, global_cooldown_s=5)
        # Always high with no prior busy state -> never fires.
        for i in range(6):
            self.assertEqual(eng.update({"good_time": self.noul(0.85), "object": self.choice("nothing")}, i * 0.5), [])
        # Drop to busy, then return to good_time and hold for >=1 s -> fires once with formatted prompt.
        eng.update({"good_time": self.noul(0.25), "object": self.choice("cup_or_bottle")}, 5.0)
        self.assertEqual(eng.update({"good_time": self.noul(0.82), "object": self.choice("cup_or_bottle")}, 6.0), [])
        self.assertEqual(eng.update({"good_time": self.noul(0.85), "object": self.choice("cup_or_bottle")}, 6.5), [])
        fired = eng.update({"good_time": self.noul(0.88), "object": self.choice("cup_or_bottle")}, 7.1)
        self.assertEqual(fired, [{"name": "trigger.good_time_ready", "prompt": "Finished with cup or bottle?"}])
        # Still held -> cooldown blocks repeat.
        self.assertEqual(eng.update({"good_time": self.noul(0.9), "object": self.choice("cup_or_bottle")}, 8.0), [])
        # After cooldown, must see busy again before firing a second time.
        self.assertEqual(eng.update({"good_time": self.noul(0.9), "object": self.choice("cup_or_bottle")}, 25.0), [])
        eng.update({"good_time": self.noul(0.2), "object": self.choice("tool")}, 26.0)
        eng.update({"good_time": self.noul(0.8), "object": self.choice("tool")}, 27.0)
        self.assertEqual(len(eng.update({"good_time": self.noul(0.85), "object": self.choice("tool")}, 28.0)), 1)

    def test_hud_answers_are_compact_and_keep_score_max(self):
        qset = decisions.load_question_set("factory")
        raw = {k: ({"type": "noul", "noul": 0.72345, "confidence": 0.72345} if s["type"] == "noul"
                   else {"type": "choice", "choice": next(iter(s["criteria"])), "confidence": 0.88,
                         "probabilities": {c: 0.1 for c in s["criteria"]}} if s["type"] == "choice"
                   else {"type": "score", "score": 1.4, "confidence": 0.6, "legend": {str(i): v for i, v in enumerate(s["criteria"])}})
               for k, s in qset["questions"].items()}
        slim = decisions.hud_answers(raw, qset)
        self.assertEqual(list(slim.keys()), list(qset["questions"].keys()))
        self.assertEqual(slim["clutter"]["max"], 3)  # 4 levels -> 0..3
        self.assertNotIn("legend", slim["clutter"])
        self.assertLess(len(json.dumps({"answers": slim, "tones": qset["tones"]})), 4096)

    @unittest.skipUnless(shutil.which("bun"), "bun not installed")
    def test_live_hud_and_trigger_messages_pass_server_validation(self):
        qset = decisions.load_question_set("worn")
        raw = {
            "interruptible": {"type": "noul", "noul": 0.84, "confidence": 0.84},
            "holding_object": {"type": "noul", "noul": 0.2, "confidence": 0.8},
            "object": {"type": "choice", "choice": "nothing", "confidence": 0.9},
            "moving": {"type": "noul", "noul": 0.1, "confidence": 0.9},
            "interacting": {"type": "noul", "noul": 0.15, "confidence": 0.85},
        }
        now_ms = int(time.time() * 1000)
        source = decisions.event_name(decisions.SOURCE, qset["name"]).replace(".", "-")
        msgs = [
            {"type": "analysis", "source": source, "kind": "frame", "frame": 123456, "at": now_ms, "shapes": [],
             "data": {"answers": decisions.hud_answers(raw, qset), "tones": qset["tones"], "latency_ms": 485}},
            {"type": "analysis", "source": source, "kind": "event", "name": decisions.event_name("trigger", "auto_prompt"),
             "frame": 123456, "at": now_ms, "shapes": [], "data": {"prompt": "Looks like you have a moment."}},
            {"type": "analysis", "source": "hands", "kind": "event", "name": decisions.event_name("gesture", "Thumb_Up"),
             "frame": 123456, "at": now_ms, "shapes": [], "data": {"gesture": "Thumb_Up", "prompt": "Hi?"}},
        ]
        js = f"""
            import {{ validateAnalysis }} from '{(HERE.parent / 'server/validation.ts').as_posix()}';
            const msgs = {json.dumps(msgs)};
            const results = msgs.map(m => validateAnalysis(m, Buffer.byteLength(JSON.stringify(m))));
            console.log(JSON.stringify(results));"""
        out = json.loads(subprocess.run(["bun", "-e", js], capture_output=True, text=True, check=True, cwd=HERE).stdout)
        for m, res in zip(msgs, out):
            self.assertTrue(res.get("ok"), (m, res))


class Backends(unittest.TestCase):
    def capture(self, backend, **kw):
        seen = {}

        def handler(request):
            seen["url"], seen["body"] = str(request.url), json.loads(request.content)
            return httpx.Response(200, json={"answers": {"good_time": {"type": "noul", "noul": 0.7, "confidence": 0.7}},
                                             "usage": {"input_tokens": 5}})
        os.environ["GEMINI_API_KEY"] = "test-key"
        d = decisions.Decider(decisions.load_question_set("driving"), backend, **kw)
        d.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        block = decisions.media_block(b"\xff\xd8jpeg", "image/jpeg", "medium")
        j, _, err = asyncio.run(d.decide([block]))
        return seen, j, err

    def test_gemini_body(self):
        seen, j, err = self.capture("gemini")
        self.assertIsNone(err)
        self.assertEqual(seen["url"], decisions.ENDPOINT)
        self.assertEqual(seen["body"]["model"], "gemini-decision-1")
        self.assertEqual([b["type"] for b in seen["body"]["input"]], ["text", "image"])
        self.assertEqual(decisions.compact(j["answers"]), {"good_time": 0.7})

    def test_d3_body(self):
        seen, j, err = self.capture("d3", d3_url="http://gpu:8000/")
        self.assertIsNone(err)
        self.assertEqual(seen["url"], "http://gpu:8000/v1/systemone")
        self.assertEqual(seen["body"]["model"], "vllm-sr/d3-flash")
        self.assertTrue(seen["body"]["images"][0].startswith("data:image/jpeg;base64,"))
        self.assertIn("state", seen["body"])
        self.assertNotIn("input", seen["body"])
        self.assertEqual(j["usage"]["total_input_tokens"], 5)

    def test_clairic_backend_and_field_conversion(self):
        seen = {}

        def handler(request):
            seen["url"], seen["auth"], seen["body"] = str(request.url), request.headers.get("authorization"), json.loads(request.content)
            return httpx.Response(200, json={"model": "clairic-flash", "answers": {
                "people": {"type": "number", "value": 12, "confidence": 0.9},
                "standing": {"type": "number", "value": 2, "confidence": 0.8},
                "scene": {"type": "text", "value": "conference talk", "confidence": 0.7},
            }, "usage": {"input_tokens": 718}})

        os.environ["WIZARD_SHARED_SECRET"] = "rig-secret"
        qset = decisions.load_question_set("room")
        d = decisions.Decider(qset, "clairic", clairic_url="https://wozway.farlab.me/_rig/ai")
        d.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        j, _, err = asyncio.run(d.decide([decisions.media_block(b"\xff\xd8jpeg", "image/jpeg", "low")]))
        self.assertIsNone(err)
        self.assertEqual(seen["url"], "https://wozway.farlab.me/_rig/ai")
        self.assertEqual(seen["body"]["model"], "@cf/cloudflare/clairic-flash")
        self.assertEqual(set(seen["body"]["fields"]), {"people", "standing", "scene"})
        self.assertEqual(decisions.compact(j["answers"]), {"people": 12, "standing": 2, "scene": "conference talk"})
        slim = decisions.hud_answers(j["answers"], qset)
        self.assertEqual(slim["people"]["value"], 12)
        self.assertEqual(slim["scene"]["value"], "conference talk")
        # Closed Gemini question sets auto-convert cleanly for Clairic too.
        cf = decisions.clairic_fields(decisions.load_question_set("driving"))
        self.assertEqual(cf["good_time"]["type"], "boolean")
        self.assertEqual(cf["maneuver"]["type"], "enum")
        self.assertEqual(cf["traffic"]["type"], "estimate")

    def test_shake_detector_requires_configured_count_within_window(self):
        import motion_alerts
        det = motion_alerts.ShakeDetector(threshold=5.5, shakes=2, window_s=0.6, cooldown_s=5.0)
        self.assertFalse(det.update(3.0, 0.0))
        self.assertFalse(det.update(7.0, 1.0))      # single bump (e.g. placing on table)
        self.assertFalse(det.update(7.0, 2.0))      # too far apart (>0.6 s)
        self.assertTrue(det.update(6.5, 2.3))       # second spike within 0.6 s -> fires
        self.assertFalse(det.update(8.0, 2.5))      # cooldown
        self.assertFalse(det.update(8.0, 8.0))      # 1st spike after cooldown
        self.assertTrue(det.update(8.0, 8.2))       # fires again


if __name__ == "__main__":
    unittest.main()
