"""延遲測試事件：權限、限流、標記轉發與清除；不使用真實鏡頭或使用者的 SQLite。"""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, socketio
from database import StorageError
from deploy import package_release
import latency
from latency import (
    CLOCK_LIMIT, LATENCY_DURATION_MS, LATENCY_GRACE_MS, LATENCY_INTERVAL_MS, LATENCY_LEAD_IN_MS,
    LATENCY_SAMPLES, LATENCY_TAIL_MS, START_LIMIT, START_WINDOW_SECONDS,
)
from tests.helpers import csrf_from, login_user


NS = "/webrtc"


class ForbiddenStore:
    """任何資料庫存取都視為失敗，用來證明時鐘校正不經過資料層。"""

    def __getattr__(self, name):
        raise AssertionError(f"時鐘校正不應存取資料庫：{name}")


class FakeClock:
    """可手動前進的時鐘（秒）；同時給伺服器時鐘與限流器使用。"""

    def __init__(self, value=1000.0):
        self.value = value

    def __call__(self):
        return self.value


class LatencyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "latency-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "latency-test.sqlite3"),
        })
        self.state = self.app.extensions["latency"]
        self.room = self.app.extensions["webrtc_room"]
        self.clock = FakeClock()
        self.state.clock = self.clock
        self.state.origin = 0.0
        self.state.start_limiter.clock = self.clock
        self.state.clock_limiter.clock = self.clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)
        self.host_http = login_user(self.app, "Host")
        self.host = self.connect(self.host_http)
        self.viewer = self.connect()
        self.assertTrue(self.emit(self.viewer, "viewer:join")["ok"])

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http_client=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http_client or self.app.test_client())
        self.assertTrue(client.is_connected(NS))
        self.clients.append(client)
        return client

    def emit(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def received(self, client, event):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == event]

    def go_live(self):
        result = self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertTrue(result["ok"], result)
        self.stream_id = result["state"]["stream_id"]
        for client in self.clients:
            client.get_received(NS)
        return self.stream_id

    def start(self, client=None, **overrides):
        payload = {"stream_id": getattr(self, "stream_id", None), "clock_error_ms": 1.25, **overrides}
        return self.emit(client or self.host, "latency:start", payload)

    def mark(self, test_id, seq, sent_at=None, client=None):
        sent_at = self.state.now_ms() if sent_at is None else sent_at
        return self.emit(client or self.host, "latency:mark", {"test_id": test_id, "seq": seq, "sent_at": sent_at})

    def test_clock_answers_any_connection_without_database_and_is_rate_limited_per_connection(self):
        guest = self.connect()
        first = self.emit(guest, "latency:clock", {})
        self.assertEqual(first, {"ok": True, "server_time": 1_000_000.0}, "訪客也能校正；時間為伺服器毫秒")
        self.clock.value += 0.0125
        self.assertAlmostEqual(self.emit(guest, "latency:clock")["server_time"], 1_000_012.5, places=6,
                               msg="高解析度、單調遞增")
        original = self.app.extensions["db_store"]
        self.app.extensions["db_store"] = ForbiddenStore()
        try:
            self.assertTrue(self.emit(self.host, "latency:clock")["ok"], "登入的主播校正時也不查資料庫")
        finally:
            self.app.extensions["db_store"] = original
        for _ in range(CLOCK_LIMIT - 2):
            self.assertTrue(self.emit(guest, "latency:clock")["ok"])
        limited = self.emit(guest, "latency:clock")
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertTrue(self.emit(self.viewer, "latency:clock")["ok"], "其他連線不受影響")
        self.clock.value += 10
        self.assertTrue(self.emit(guest, "latency:clock")["ok"], "10 秒後恢復")
        owners = len(self.state.clock_limiter)
        guest.disconnect(namespace=NS)
        self.assertEqual(len(self.state.clock_limiter), owners - 1, "斷線時清除限流紀錄")

    def test_only_the_current_live_host_session_can_start(self):
        self.assertEqual(self.start(stream_id="not-live")["code"], "HOST_REQUIRED", "沒開播時不能測")
        stream_id = self.go_live()
        other = self.connect(login_user(self.app, "Other"))
        same_login_other_socket = self.connect(self.host_http)
        for client in (self.viewer, other, same_login_other_socket):
            self.assertEqual(self.start(client)["code"], "HOST_REQUIRED")
        self.assertEqual(self.start(stream_id="old-stream")["code"], "HOST_REQUIRED", "場次不符")
        for payload in (None, [], {}, {"stream_id": stream_id}, {"stream_id": 5, "clock_error_ms": 0},
                        {"stream_id": stream_id, "clock_error_ms": True}, {"stream_id": stream_id, "clock_error_ms": -1},
                        {"stream_id": stream_id, "clock_error_ms": 10_001}, {"stream_id": stream_id, "clock_error_ms": "1"},
                        {"stream_id": stream_id, "clock_error_ms": float("inf")}):
            self.assertEqual(self.emit(self.host, "latency:start", payload)["code"], "INVALID_INPUT", payload)
        self.assertIsNone(self.room.latency_test)
        self.assertEqual(self.received(self.viewer, "latency:test"), [], "被拒絕時不廣播")

        result = self.start()
        self.assertTrue(result["ok"], result)
        self.assertEqual(result, {
            "ok": True, "test_id": result["test_id"], "stream_id": stream_id, "samples": LATENCY_SAMPLES,
            "interval_ms": LATENCY_INTERVAL_MS, "lead_in_ms": LATENCY_LEAD_IN_MS, "tail_ms": LATENCY_TAIL_MS,
        })
        self.assertEqual((LATENCY_SAMPLES, LATENCY_INTERVAL_MS, LATENCY_LEAD_IN_MS, LATENCY_TAIL_MS), (10, 1000, 1000, 1000))
        expected = {
            "phase": "start", "test_id": result["test_id"], "stream_id": stream_id, "samples": 10,
            "interval_ms": 1000, "lead_in_ms": 1000, "tail_ms": 1000, "host_clock_error_ms": 1.2,
        }
        guest = self.clients[1]
        self.assertEqual(self.received(guest, "latency:test"), [expected], "訪客觀眾也收到")
        self.assertEqual(self.received(other, "latency:test"), [expected])

    def test_one_test_at_a_time_and_start_rate_limit_counts_only_accepted_host_requests(self):
        self.go_live()
        for _ in range(START_LIMIT + 2):
            self.assertEqual(self.start(self.viewer)["code"], "HOST_REQUIRED", "非主播的請求不計數")
        accepted = []
        for index in range(START_LIMIT):
            result = self.start()
            self.assertTrue(result["ok"], (index, result))
            accepted.append(result["test_id"])
            self.assertEqual(self.start()["code"], "TEST_RUNNING", "同時只能一場，且不計數")
            self.assertTrue(self.emit(self.host, "latency:stop", {"test_id": result["test_id"]})["ok"])
        self.assertEqual(len(set(accepted)), START_LIMIT)
        limited = self.start()
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertIn("60 秒最多 3 次", limited["error"])
        self.clock.value += START_WINDOW_SECONDS
        self.assertTrue(self.start()["ok"], "60 秒後恢復")

    def test_marks_are_validated_and_relayed_once_per_increasing_sequence(self):
        stream_id = self.go_live()
        test_id = self.start()["test_id"]
        self.viewer.get_received(NS)
        now = self.state.now_ms()
        self.assertEqual(self.mark(test_id, 1, now - 20.5), {"ok": True})
        self.assertEqual(self.received(self.viewer, "latency:mark"), [
            {"test_id": test_id, "stream_id": stream_id, "seq": 1, "sent_at": now - 20.5},
        ])
        self.assertEqual(self.mark(test_id, 1)["code"], "INVALID_INPUT", "同一編號只轉發一次")
        self.assertTrue(self.mark(test_id, 3)["ok"], "畫面暫停時可以跳號")
        self.assertEqual(self.mark(test_id, 2)["code"], "INVALID_INPUT", "不能倒退")
        for seq in (0, LATENCY_SAMPLES + 1, True, "4", 4.0, None):
            self.assertEqual(self.mark(test_id, seq)["code"], "INVALID_INPUT", seq)
        for sent_at in ("now", True, float("inf"), now + 20_000, now - 20_000):
            self.assertEqual(self.mark(test_id, 4, sent_at)["code"], "INVALID_INPUT", sent_at)
        for payload in (None, {"seq": 4, "sent_at": now}, {"test_id": "", "seq": 4, "sent_at": now},
                        {"test_id": "x" * 129, "seq": 4, "sent_at": now}):
            self.assertEqual(self.emit(self.host, "latency:mark", payload)["code"], "INVALID_INPUT", payload)
        self.assertEqual(self.mark("other-test", 4)["code"], "TEST_ENDED")
        self.assertEqual(self.mark(test_id, 4, client=self.viewer)["code"], "HOST_REQUIRED", "觀眾不能偽造標記")
        self.assertEqual([item["seq"] for item in self.received(self.viewer, "latency:mark")], [3], "被拒絕的都不轉發")
        self.assertTrue(self.mark(test_id, LATENCY_SAMPLES)["ok"])
        self.assertEqual(self.room.latency_test["next_seq"], LATENCY_SAMPLES + 1)

    def test_stop_broadcasts_end_once_and_stream_end_or_host_disconnect_clears_the_test(self):
        stream_id = self.go_live()
        test_id = self.start()["test_id"]
        self.viewer.get_received(NS)
        self.assertEqual(self.emit(self.host, "latency:stop", {"test_id": test_id, "reason": "later"})["code"], "INVALID_INPUT")
        self.assertEqual(self.emit(self.viewer, "latency:stop", {"test_id": test_id})["code"], "HOST_REQUIRED")
        self.assertTrue(self.emit(self.host, "latency:stop", {"test_id": test_id, "reason": "cancelled"})["ok"])
        self.assertTrue(self.emit(self.host, "latency:stop", {"test_id": test_id})["ok"], "重複結束視為成功")
        self.assertEqual(self.received(self.viewer, "latency:test"), [
            {"phase": "end", "test_id": test_id, "stream_id": stream_id, "reason": "cancelled"},
        ], "只通知一次")
        self.assertIsNone(self.room.latency_test)

        test_id = self.start()["test_id"]
        self.assertTrue(self.emit(self.host, "broadcast:stop", {"stream_id": stream_id})["ok"])
        self.assertIsNone(self.room.latency_test, "停播時一併清除")
        self.assertEqual(self.mark(test_id, 1)["code"], "HOST_REQUIRED")

        self.go_live()
        self.start()
        self.host.disconnect(namespace=NS)
        self.assertIsNone(self.room.latency_test, "主播斷線時清除")

    def test_logout_revokes_the_running_test(self):
        self.go_live()
        test_id = self.start()["test_id"]
        self.host_http.post("/logout", data={"csrf_token": csrf_from(self.host_http, "/logout")})
        self.assertIsNone(self.room.latency_test)
        self.assertEqual(self.mark(test_id, 1)["code"], "HOST_REQUIRED")
        self.assertEqual(self.start()["code"], "HOST_REQUIRED")

    def test_unfinished_test_expires_lazily_and_viewers_are_told(self):
        stream_id = self.go_live()
        old = self.start()["test_id"]
        self.viewer.get_received(NS)
        self.clock.value += (LATENCY_DURATION_MS + LATENCY_GRACE_MS) / 1000 - 0.001
        self.assertEqual(self.start()["code"], "TEST_RUNNING", "還在寬限內")
        self.clock.value += 0.002
        self.assertEqual(self.mark(old, 1)["code"], "TEST_ENDED", "逾時後不再接受標記")
        self.assertEqual(self.received(self.viewer, "latency:test"), [
            {"phase": "end", "test_id": old, "stream_id": stream_id, "reason": "timeout"},
        ])
        self.assertTrue(self.start()["ok"], "逾時清除後可以重新開始")

    def test_stream_state_does_not_expose_the_test_and_media_updates_keep_it(self):
        stream_id = self.go_live()
        self.start()
        self.assertNotIn("latency_test", self.room.state())
        self.assertTrue(self.emit(self.host, "broadcast:media", {
            "stream_id": stream_id, "camera_enabled": False, "mic_enabled": True, "screen_sharing": False,
        })["ok"])
        states = self.received(self.viewer, "stream:state")
        # host_name／started_at 是直播資訊列的欄位（live_info.py）；延遲測試不加任何欄位。
        # reconnecting／resume_deadline 是 #22 主播斷線寬限的欄位（方案 A），與延遲測試無關。
        # ar_effects 是 #108 AR 禮物特效的欄位（主播的 AR 是否畫在送出的畫面上），與延遲測試無關。
        # crowd 是 #114 應援棒人海的開關與顏色模式，與延遲測試無關。
        # measure_mode 是 #124 延遲量測模式的開關（主播直接送鏡頭、觀眾精簡顯示），不是延遲測試的欄位。
        self.assertEqual(set(states[-1]), {"live", "broadcaster_id", "stream_id", "title", "host_name", "started_at",
                                           "camera_enabled", "mic_enabled", "screen_sharing",
                                           "reconnecting", "resume_deadline", "category", "latency_mode", "ar_effects",
                                           "crowd", "measure_mode"})
        self.assertIsNotNone(self.room.latency_test, "切換鏡頭不會結束測試（由主播頁決定是否取消）")

    def test_storage_error_is_reported_without_leaking_details(self):
        self.go_live()
        with patch.object(latency, "get_current_user", side_effect=StorageError("private detail")):
            result = self.start()
        self.assertEqual(result["code"], "STORAGE_ERROR")
        self.assertNotIn("private", str(result))
        self.assertIsNone(self.room.latency_test)

    def test_release_allowlists_include_latency_files(self):
        self.assertIn("latency.py", package_release.PRODUCTION_ROOT_FILES)
        self.assertIn("static/js/latency-test.js", package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("LATENCY-TEST.md", package_release.ROOT_FILES)
        response = self.app.test_client().get("/static/js/latency-test.js")
        self.assertEqual(response.status_code, 200)
        response.close()


if __name__ == "__main__":
    unittest.main()
