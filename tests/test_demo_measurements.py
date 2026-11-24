"""離線工具的合成樣本回歸；測試數字不是 StreamTogether 的實測影音延遲。"""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "tools" / "demo_measurements.py"
SPEC = importlib.util.spec_from_file_location("demo_measurements_under_test", SCRIPT)
measurements = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(measurements)


class MeasurementToolsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="streamtogether-measurements-test-")
        self.addCleanup(self.temp.cleanup)
        self.parent = Path(self.temp.name).resolve()
        self.root = Path(measurements.create_workspace(self.parent)["workspace"])

    def session(self, **changes):
        data = {"name": "合成測試情境", "media": "video", "method": "ta-stopwatch",
                "host_network": "synthetic-network-A", "viewer_network": "synthetic-network-B",
                "host_device": "synthetic-host", "viewer_device": "synthetic-viewer",
                "host_browser": "synthetic-browser-1", "viewer_browser": "synthetic-browser-2",
                "connection": "unknown", "conditions": "SYNTHETIC: not real media evidence",
                "recorded_at": "2026-11-24T10:00:00+08:00", "observer": "unit-test"}
        data.update(changes)
        return measurements.add_session(self.root, **data)

    def sample(self, session, **changes):
        data = {"session_id": session["id"], "delay_ms": 100, "uncertainty_ms": 50,
                "event_id": "synthetic-1", "recorded_at": "2026-11-24T10:01:00+08:00",
                "observer": "unit-test", "attested": True, "note": "SYNTHETIC TEST ONLY"}
        data.update(changes)
        return measurements.add_sample(self.root, **data)

    def snapshot(self):
        return {str(path.relative_to(self.root)): hashlib.sha256(path.read_bytes()).hexdigest()
                for path in self.root.rglob("*") if path.is_file()}

    def test_fresh_workspaces_and_empty_summary_never_invent_measurements(self):
        other = measurements.create_workspace(self.parent)
        self.assertNotEqual(other["workspace"], str(self.root))
        report = measurements.summarize(self.root)
        self.assertEqual(report["sample_count"], 0)
        self.assertEqual(report["sessions"], [])
        self.assertTrue(report["no_threshold_verdict"])
        self.assertEqual(json.loads((self.root / measurements.MARKER).read_text(encoding="utf-8"))["initial_measurement_count"], 0)

    def test_sample_statistics_are_grouped_by_scenario_and_media(self):
        video = self.session()
        audio = self.session(media="audio")
        another_network = self.session(host_network="other-network")
        for index, value in enumerate((300, 100, 700, 200, 400)):
            self.sample(video, event_id=f"v-{index}", delay_ms=value)
        self.sample(audio, event_id="a-1", delay_ms=900)
        report = measurements.summarize(self.root, save=True)
        groups = {item["session"]["id"]: item for item in report["sessions"]}
        stats = groups[video["id"]]["statistics_ms"]
        self.assertEqual((stats["mean"], stats["median"], stats["maximum"]), (340, 300, 700))
        self.assertEqual(groups[video["id"]]["sampling_status"], "ENOUGH_SAMPLES")
        self.assertEqual(groups[audio["id"]]["count"], 1)
        self.assertEqual(groups[audio["id"]]["sampling_status"], "NEEDS_MORE_SAMPLES")
        self.assertIsNone(groups[another_network["id"]]["statistics_ms"])
        self.assertEqual(json.loads(Path(report["saved_to"]).read_text(encoding="utf-8"))["sample_count"], 6)

    def test_record_writes_are_append_only_and_duplicate_events_refused(self):
        session = self.session()
        original = self.snapshot()
        sample = self.sample(session)
        after = self.snapshot()
        self.assertTrue(all(after[name] == value for name, value in original.items()))
        with self.assertRaisesRegex(ValueError, "不能重複"):
            self.sample(session)
        self.assertEqual(self.snapshot(), after)
        self.assertIn(f"samples/{sample['id']}.json".replace("/", os.sep), after)
        first = measurements.summarize(self.root, save=True)["saved_to"]
        second = measurements.summarize(self.root, save=True)["saved_to"]
        self.assertNotEqual(first, second)
        self.assertTrue(Path(first).is_file())

    def test_unsafe_numbers_and_missing_attestation_do_not_write_sample(self):
        session = self.session()
        initial = self.snapshot()
        for value in (-1, float("nan"), float("inf"), True, "bad", 60001):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.sample(session, delay_ms=value)
        for value in (0, -1, float("nan")):
            with self.subTest(uncertainty=value), self.assertRaises(ValueError):
                self.sample(session, uncertainty_ms=value)
        with self.assertRaisesRegex(ValueError, "attest"):
            self.sample(session, attested=False)
        self.assertEqual(self.snapshot(), initial)

    def test_clock_offset_must_be_recorded_not_implicitly_assumed(self):
        initial = self.snapshot()
        for changes in ({"method": "calibrated-clocks"},
                        {"method": "calibrated-clocks", "clock_method": "NTP", "clock_uncertainty_ms": 0},
                        {"clock_method": "assumed synced"},
                        {"recorded_at": "2026-11-24T10:00:00"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.session(**changes)
        self.assertEqual(self.snapshot(), initial)
        session = self.session(method="calibrated-clocks", clock_method="measured offset and drift; synthetic", clock_uncertainty_ms=55)
        with self.assertRaisesRegex(ValueError, "不確定度"):
            self.sample(session, uncertainty_ms=54)
        self.sample(session, uncertainty_ms=55)

    def test_single_recording_checks_video_frames_and_audio_samples_separately(self):
        video = self.session(method="single-recording", recording_fps=50)
        audio = self.session(method="single-recording", media="audio", audio_sample_rate=48000)
        self.assertEqual(video["quantization_bound_ms"], 40)
        self.assertAlmostEqual(audio["quantization_bound_ms"], 2 / 48)
        self.sample(video, uncertainty_ms=40)
        self.sample(audio, uncertainty_ms=.1)
        for changes in ({"method": "single-recording"},
                        {"method": "single-recording", "recording_fps": 0},
                        {"method": "single-recording", "recording_fps": 60, "audio_sample_rate": 48000},
                        {"method": "single-recording", "media": "audio", "audio_sample_rate": 7999}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.session(**changes)

    def test_evidence_is_existing_relative_file_and_external_paths_refused(self):
        session = self.session()
        (self.root / "evidence" / "synthetic.txt").write_text("synthetic test fixture", encoding="utf-8")
        data = self.sample(session, evidence="synthetic.txt")
        self.assertEqual(data["evidence"], "synthetic.txt")
        for value in ("../" + measurements.MARKER, str(self.parent / "other.txt"), "missing.mp4"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.sample(session, event_id="different", evidence=value)
        with self.assertRaises(ValueError):
            measurements.add_sample(self.root, session_id="../outside", delay_ms=1, uncertainty_ms=50,
                                    event_id="other", recorded_at="2026-11-24T10:01:00+08:00", observer="unit-test", attested=True)

    def test_unmarked_workspace_and_tampered_marker_refused(self):
        with self.assertRaises(ValueError):
            measurements.summarize(self.parent)
        marker = self.root / measurements.MARKER
        data = json.loads(marker.read_text(encoding="utf-8"))
        data["id"] = "wrong"
        marker.write_text(json.dumps(data), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "標記不符"):
            measurements.summarize(self.root)

    def test_profiles_have_hard_limits_stop_rules_and_no_measured_results(self):
        profile = measurements.create_profile(self.root)
        self.assertEqual(profile["execution_status"], "NOT_RUN")
        self.assertEqual(profile["media_streams"], 0)
        self.assertEqual(profile["network_requests_sent"], 0)
        self.assertFalse(profile["executable"])
        self.assertIsNone(profile["results"])
        self.assertEqual(profile["limits"]["maximum_events"], sum(profile["event_budget"].values()))
        self.assertLessEqual(profile["limits"]["maximum_events"], measurements.MAX_EVENTS)
        self.assertEqual(profile["limits"]["gift_points_per_actor_budget"], 10)
        self.assertEqual([a["initial_room"] for a in profile["actor_assignment"]], ["room-1", "room-2", "room-1", "room-2"])
        self.assertIn("any cross-room delivery", profile["stop_conditions"])
        measurements.create_profile(self.root, rooms=1, switches_per_user=0, viewers=1)

    def test_over_budget_or_invalid_profile_leaves_existing_data_unchanged(self):
        initial = self.snapshot()
        for changes in ({"viewers": 25}, {"duration_s": 3601}, {"duration_s": 29},
                        {"rooms": 5}, {"rooms": 3, "viewers": 2}, {"gifts_per_user": 6},
                        {"chat_per_user_minute": 7}, {"rooms": 1}, {"switches_per_user": 11},
                        {"restarts_per_room": 3}, {"polls_per_room": 5}, {"viewers": True},
                        {"viewers": 24, "duration_s": 3600, "chat_per_user_minute": 6}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                measurements.create_profile(self.root, **changes)
        self.assertEqual(self.snapshot(), initial)

    def test_tools_do_not_import_app_dotenv_database_or_open_network(self):
        with patch("socket.socket", side_effect=AssertionError("offline tool must not create sockets")):
            profile = measurements.create_profile(self.root)
            self.assertEqual(profile["network_requests_sent"], 0)
            measurements.summarize(self.root)
        code = ("import importlib.util,sys;"
                f"s=importlib.util.spec_from_file_location('offline', {str(SCRIPT)!r});"
                "m=importlib.util.module_from_spec(s);s.loader.exec_module(m);"
                "assert not {'app','dotenv','database','sqlite3','pymysql'} & sys.modules.keys()")
        completed = subprocess.run([sys.executable, "-I", "-B", "-c", code], capture_output=True, text=True, timeout=20)
        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_cli_json_output_and_environment_poison_are_safe(self):
        environment = dict(os.environ, DATABASE_BACKEND="mysql", MYSQL_HOST="production.invalid", SQLITE_PATH="do-not-touch.sqlite3")
        poison = self.parent / ".env"
        poison.write_text("SECRET_KEY=synthetic-poison;DATABASE_BACKEND=mysql", encoding="utf-8")
        initial = hashlib.sha256(poison.read_bytes()).hexdigest()
        completed = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), "init", "--parent", str(self.parent)],
                                   env=environment, cwd=self.parent, capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(json.loads(completed.stdout)["measurement_count"], 0)
        self.assertEqual(hashlib.sha256(poison.read_bytes()).hexdigest(), initial)
        self.assertFalse((self.parent / "do-not-touch.sqlite3").exists())
        bad = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), "summary", "--workspace", str(self.parent)],
                             capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(bad.returncode, 1)
        self.assertEqual(json.loads(bad.stdout)["status"], "ERROR")

    def test_cli_session_sample_summary_end_to_end_with_synthetic_values(self):
        """實際啟動 CLI，驗證 argparse 的確認旗標確實傳給 attested 參數。"""
        def run(*arguments, expected=0):
            result = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), *arguments],
                                    cwd=self.parent, capture_output=True, encoding="utf-8", timeout=20)
            self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
            return json.loads(result.stdout)

        root = run("init", "--parent", str(self.parent))["workspace"]
        session = run("session", "--workspace", root, "--name", "SYNTHETIC CLI TEST",
                      "--media", "video", "--method", "ta-stopwatch",
                      "--host-network", "synthetic-A", "--viewer-network", "synthetic-B",
                      "--host-device", "synthetic-host", "--viewer-device", "synthetic-viewer",
                      "--host-browser", "synthetic-browser-A", "--viewer-browser", "synthetic-browser-B",
                      "--connection", "unknown", "--conditions", "UNIT TEST: not real media",
                      "--recorded-at", "2026-11-24T10:00:00+08:00", "--observer", "unit-test")
        sample_args = ("sample", "--workspace", root, "--session-id", session["id"],
                       "--event-id", "synthetic-cli-1", "--delay-ms", "123",
                       "--uncertainty-ms", "50", "--recorded-at", "2026-11-24T10:01:00+08:00",
                       "--observer", "unit-test", "--note", "SYNTHETIC CLI TEST ONLY")
        refused = run(*sample_args, expected=1)
        self.assertIn("--attest", refused["error"])
        self.assertEqual(list((Path(root) / "samples").glob("*.json")), [])
        sample = run(*sample_args, "--attest")
        self.assertTrue(sample["attested_real_measurement"])
        self.assertEqual(sample["delay_ms"], 123)
        summary = run("summary", "--workspace", root, "--save")
        self.assertEqual(summary["sample_count"], 1)
        self.assertEqual(summary["sessions"][0]["count"], 1)
        self.assertEqual(summary["sessions"][0]["sampling_status"], "NEEDS_MORE_SAMPLES")
        self.assertEqual(summary["sessions"][0]["statistics_ms"]["median"], 123)
        self.assertTrue(Path(summary["saved_to"]).is_file())
        duplicate = run(*sample_args, "--attest", expected=1)
        self.assertIn("不能重複", duplicate["error"])

    def test_offline_cue_has_no_external_resources_and_no_measurement_claim(self):
        html = (REPO / "tools" / "demo-cue.html").read_text(encoding="utf-8")
        self.assertIn("connect-src 'none'", html)
        for forbidden in ("fetch(", "XMLHttpRequest", "WebSocket(", "getUserMedia(", '<script src=', 'https://'):
            self.assertNotIn(forbidden, html)
        self.assertIn("沒有延遲測量結果", html)
        self.assertIn("visibilitychange", html)
        self.assertIn("pagehide", html)


if __name__ == "__main__":
    unittest.main()
