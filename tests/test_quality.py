"""觀眾自選畫質事件：身分、限流、轉發與清除；不使用真實鏡頭或使用者的 SQLite。"""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, socketio
from database import StorageError
from deploy import package_release
import quality
from quality import QUALITY_CODES, REPORT_LIMIT, SET_LIMIT, SET_WINDOW_SECONDS
from tests.helpers import csrf_from, login_user


NS = "/webrtc"


class ForbiddenStore:
    """任何資料庫存取都視為失敗，用來證明觀眾切換畫質不經過資料層。"""

    def __getattr__(self, name):
        raise AssertionError(f"觀眾切換畫質不應存取資料庫：{name}")


class FakeClock:
    def __init__(self, value=1000.0):
        self.value = value

    def __call__(self):
        return self.value


class QualityTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "quality-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "quality-test.sqlite3"),
        })
        self.state = self.app.extensions["viewer_quality"]
        self.room = self.app.extensions["webrtc_room"]
        self.clock = FakeClock()
        self.state.set_limiter.clock = self.clock
        self.state.report_limiter.clock = self.clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)
        self.host_http = login_user(self.app, "Host")
        self.host = self.connect(self.host_http)
        # 兩位觀眾都是訪客：看直播不需要登入，選畫質也一樣。
        self.viewer = self.join(self.connect())
        self.other = self.join(self.connect())

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http_client=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http_client or self.app.test_client())
        self.assertTrue(client.is_connected(NS))
        self.clients.append(client)
        return client

    def join(self, client):
        self.assertTrue(self.emit(client, "viewer:join")["ok"])
        return client

    def emit(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def received(self, client, event):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == event]

    def go_live(self):
        result = self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertTrue(result["ok"], result)
        self.stream_id = result["state"]["stream_id"]
        joined = self.received(self.host, "viewer:joined")
        for client in self.clients:
            client.get_received(NS)
        return self.stream_id, joined

    def pair_of(self, viewer_id):
        return self.room.pairs[viewer_id]

    def set(self, client, value):
        return self.emit(client, "quality:set", {"quality": value})

    def report(self, viewer_id, value, applied=True, client=None, **overrides):
        payload = {
            "target_id": viewer_id, "stream_id": self.room.stream_id, "connection_id": self.room.pairs.get(viewer_id),
            "quality": value, "applied": applied, **overrides,
        }
        return self.emit(client or self.host, "quality:report", payload)

    def viewer_ids(self):
        """兩位觀眾的伺服器端 sid（依觀眾送出 quality:set 後主播收到的 viewer_id 對應）。"""
        self.go_live()
        self.assertTrue(self.set(self.viewer, "low")["ok"])
        viewer_id = self.received(self.host, "viewer:quality")[0]["viewer_id"]
        self.assertTrue(self.set(self.other, "medium")["ok"])
        other_id = self.received(self.host, "viewer:quality")[0]["viewer_id"]
        self.assertNotEqual(viewer_id, other_id)
        return viewer_id, other_id

    def test_codes_match_the_frontend_and_invalid_values_are_rejected(self):
        self.assertEqual(QUALITY_CODES, {"auto", "high", "medium", "low"})
        source = Path(__file__).resolve().parents[1] / "static/js/viewer-quality.js"
        text = source.read_text(encoding="utf-8")
        for code in QUALITY_CODES:
            self.assertIn(f'code: "{code}"', text, "前後端代號要一致")
        for payload in (None, [], {}, {"quality": "ultra"}, {"quality": "LOW"}, {"quality": 1},
                        {"quality": None}, {"quality": "__proto__"}):
            self.assertEqual(self.emit(self.viewer, "quality:set", payload)["code"], "INVALID_INPUT", payload)
        self.assertEqual(self.room.viewer_quality, {})

    def test_only_joined_viewers_can_choose_and_the_host_cannot(self):
        stranger = self.connect()
        self.assertEqual(self.set(stranger, "low")["code"], "VIEWER_REQUIRED", "還沒 viewer:join 的連線")
        self.go_live()
        self.assertEqual(self.set(self.host, "low")["code"], "VIEWER_REQUIRED", "主播連線不是觀眾")
        self.assertEqual(self.room.viewer_quality, {})
        self.assertEqual(self.received(self.host, "viewer:quality"), [])

    def test_choice_is_forwarded_only_to_the_host_with_the_server_side_identity(self):
        stream_id, joined = self.go_live()
        self.assertEqual({item["quality"] for item in joined}, {"auto"}, "沒選過時配對附上「自動」")
        result = self.set(self.viewer, "medium")
        self.assertEqual(result, {"ok": True, "quality": "medium", "forwarded": True})
        forwarded = self.received(self.host, "viewer:quality")
        self.assertEqual(len(forwarded), 1)
        viewer_id = forwarded[0]["viewer_id"]
        self.assertEqual(forwarded[0], {
            "viewer_id": viewer_id, "stream_id": stream_id, "connection_id": self.pair_of(viewer_id), "quality": "medium",
        })
        self.assertEqual(self.room.viewer_quality, {viewer_id: "medium"}, "只記住這位觀眾")
        self.assertEqual(self.received(self.other, "viewer:quality"), [], "其他觀眾收不到")
        self.assertEqual(self.received(self.viewer, "viewer:quality"), [])

        # payload 帶別人的 id 也沒用：伺服器一律以 request.sid 為準。
        self.assertTrue(self.emit(self.other, "quality:set", {"quality": "low", "viewer_id": viewer_id})["ok"])
        other_forward = self.received(self.host, "viewer:quality")[0]
        self.assertNotEqual(other_forward["viewer_id"], viewer_id)
        self.assertEqual(self.room.viewer_quality[viewer_id], "medium", "不能替別人設定")

        self.assertEqual(self.set(self.viewer, "medium"), {"ok": True, "quality": "medium", "forwarded": False},
                         "沒有改變時不再轉發")
        self.assertEqual(self.received(self.host, "viewer:quality"), [])
        self.assertEqual(self.set(self.viewer, "auto")["forwarded"], True)
        self.assertEqual(self.received(self.host, "viewer:quality")[0]["quality"], "auto")
        self.assertNotIn(viewer_id, self.room.viewer_quality, "「自動」不記")

    def test_choice_before_going_live_is_remembered_and_sent_with_each_new_pair(self):
        self.assertEqual(self.set(self.viewer, "low"), {"ok": True, "quality": "low", "forwarded": False},
                         "沒開播時只記住")
        stream_id, joined = self.go_live()
        by_quality = {item["quality"]: item for item in joined}
        self.assertEqual(set(by_quality), {"low", "auto"}, "配對時附上各自的選擇")
        viewer_id = by_quality["low"]["viewer_id"]

        self.assertTrue(self.emit(self.viewer, "viewer:retry")["ok"])
        rejoined = self.received(self.host, "viewer:joined")
        self.assertEqual([(item["viewer_id"], item["quality"]) for item in rejoined], [(viewer_id, "low")],
                         "重新連線仍套用，其他觀眾不受影響")

        self.assertTrue(self.emit(self.host, "broadcast:stop", {"stream_id": stream_id})["ok"])
        self.assertEqual(self.room.viewer_quality, {viewer_id: "low"}, "停播後仍保留到觀眾離開")
        _, joined = self.go_live()
        self.assertIn((viewer_id, "low"), [(item["viewer_id"], item["quality"]) for item in joined])

        self.viewer.disconnect(namespace=NS)
        self.assertEqual(self.room.viewer_quality, {}, "斷線時清除")
        self.assertNotIn("viewer_quality", self.room.state())
        # host_name／started_at 是直播資訊列的欄位（live_info.py）；畫質選擇不加任何欄位。
        # reconnecting／resume_deadline 是 #22 主播斷線寬限的欄位（方案 A），與畫質無關。
        # ar_effects 是 #108 AR 禮物特效的欄位，與畫質無關；crowd 是 #114 應援棒人海的開關與顏色，也與畫質無關。
        # measure_mode 是 #124 延遲量測模式的開關，也與畫質選擇無關。
        self.assertEqual(set(self.room.state()), {"live", "broadcaster_id", "stream_id", "title", "host_name",
                                                  "started_at", "camera_enabled", "mic_enabled", "screen_sharing",
                                                  "reconnecting", "resume_deadline", "category", "latency_mode",
                                                  "ar_effects", "crowd", "measure_mode"},
                         "stream:state 沒有畫質欄位")

    def test_set_does_not_touch_the_database(self):
        self.go_live()
        original = self.app.extensions["db_store"]
        self.app.extensions["db_store"] = ForbiddenStore()
        try:
            self.assertTrue(self.set(self.viewer, "high")["ok"])
        finally:
            self.app.extensions["db_store"] = original

    def test_set_is_rate_limited_per_connection_with_the_sliding_window(self):
        self.go_live()
        values = ["low", "medium"] * SET_LIMIT
        for value in values[:SET_LIMIT]:
            self.assertTrue(self.set(self.viewer, value)["ok"], value)
        limited = self.set(self.viewer, "high")
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertEqual(list(self.room.viewer_quality.values()), ["low"], "被擋下的請求不改設定")
        self.assertEqual(len(self.received(self.host, "viewer:quality")), SET_LIMIT, "被擋下的不轉發")
        self.assertTrue(self.set(self.other, "low")["ok"], "其他觀眾不受影響")
        self.clock.value += SET_WINDOW_SECONDS
        self.assertTrue(self.set(self.viewer, "high")["ok"], "10 秒後恢復")
        owners = len(self.state.set_limiter)
        self.viewer.disconnect(namespace=NS)
        self.assertEqual(len(self.state.set_limiter), owners - 1, "斷線時清除限流紀錄")

    def test_report_requires_the_current_host_and_matching_pair(self):
        viewer_id, other_id = self.viewer_ids()
        for client in (self.viewer, self.other, self.connect(self.host_http), self.connect(login_user(self.app, "Else"))):
            self.assertEqual(self.report(viewer_id, "low", client=client)["code"], "HOST_REQUIRED")
        self.assertEqual(self.report(viewer_id, "low", stream_id="old-stream")["code"], "HOST_REQUIRED")
        self.assertEqual(self.report(viewer_id, "low", connection_id="old-connection")["code"], "PEER_CHANGED")
        self.assertEqual(self.report("not-a-viewer", "low", connection_id="x")["code"], "PEER_CHANGED")
        for overrides in ({"quality": "auto"}, {"quality": "ultra"}, {"applied": "yes"}, {"applied": None},
                          {"target_id": ""}, {"target_id": "x" * 129}, {"stream_id": 5}, {"connection_id": None}):
            self.assertEqual(self.report(viewer_id, "low", **overrides)["code"], "INVALID_INPUT", overrides)
        self.assertEqual(self.emit(self.host, "quality:report", None)["code"], "INVALID_INPUT")
        self.assertEqual(self.received(self.viewer, "quality:status"), [], "被拒絕的回報不轉發")

        self.assertEqual(self.report(viewer_id, "low"), {"ok": True, "forwarded": True})
        self.assertEqual(self.received(self.viewer, "quality:status"), [{
            "stream_id": self.stream_id, "connection_id": self.pair_of(viewer_id), "quality": "low", "applied": True,
        }])
        self.assertEqual(self.received(self.other, "quality:status"), [], "只通知那位觀眾")
        self.assertEqual(self.room.viewer_quality[viewer_id], "low")

    def test_unsupported_report_resets_only_that_viewer_to_auto(self):
        viewer_id, other_id = self.viewer_ids()
        self.assertEqual(self.report(viewer_id, "low", applied=False), {"ok": True, "forwarded": True})
        self.assertEqual(self.received(self.viewer, "quality:status")[0]["applied"], False)
        self.assertEqual(self.room.viewer_quality, {other_id: "medium"}, "只有這位觀眾改回自動")
        self.assertTrue(self.emit(self.viewer, "viewer:retry")["ok"])
        self.assertEqual(self.received(self.host, "viewer:joined")[0]["quality"], "auto", "之後重新配對不再嘗試")

    def test_stale_reports_are_dropped(self):
        viewer_id, _ = self.viewer_ids()
        self.assertTrue(self.set(self.viewer, "medium")["ok"])
        # 主播對舊選擇（低）的回報晚到：不轉發，也不把新選擇改回自動。
        self.assertEqual(self.report(viewer_id, "low", applied=False), {"ok": True, "forwarded": False})
        self.assertEqual(self.received(self.viewer, "quality:status"), [])
        self.assertEqual(self.room.viewer_quality[viewer_id], "medium")

    def test_report_rate_limit_counts_only_accepted_host_reports_per_viewer(self):
        viewer_id, other_id = self.viewer_ids()
        for _ in range(REPORT_LIMIT + 3):
            self.assertEqual(self.report(viewer_id, "low", client=self.other)["code"], "HOST_REQUIRED")
        for index in range(REPORT_LIMIT):
            self.assertTrue(self.report(viewer_id, "low")["ok"], index)
        self.assertEqual(self.report(viewer_id, "low")["code"], "RATE_LIMITED")
        self.assertTrue(self.report(other_id, "medium")["ok"], "以觀眾分開計數")
        self.clock.value += quality.REPORT_WINDOW_SECONDS
        self.assertTrue(self.report(viewer_id, "low")["ok"])

    def test_logout_revokes_reports(self):
        viewer_id, _ = self.viewer_ids()
        connection_id = self.pair_of(viewer_id)
        stream_id = self.stream_id
        self.host_http.post("/logout", data={"csrf_token": csrf_from(self.host_http, "/logout")})
        self.assertEqual(self.emit(self.host, "quality:report", {
            "target_id": viewer_id, "stream_id": stream_id, "connection_id": connection_id,
            "quality": "low", "applied": True,
        })["code"], "HOST_REQUIRED")
        self.assertEqual(self.received(self.viewer, "quality:status"), [])

    def test_storage_error_is_reported_without_leaking_details(self):
        viewer_id, _ = self.viewer_ids()
        with patch.object(quality, "get_current_user", side_effect=StorageError("private detail")):
            result = self.report(viewer_id, "low")
        self.assertEqual(result["code"], "STORAGE_ERROR")
        self.assertNotIn("private", str(result))
        self.assertEqual(self.received(self.viewer, "quality:status"), [])

    def test_release_allowlists_include_quality_files(self):
        self.assertIn("quality.py", package_release.PRODUCTION_ROOT_FILES)
        self.assertIn("quality.py", package_release.ROOT_FILES)
        self.assertIn("static/js/viewer-quality.js", package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("VIEWER-QUALITY.md", package_release.ROOT_FILES)
        response = self.app.test_client().get("/static/js/viewer-quality.js")
        self.assertEqual(response.status_code, 200)
        response.close()


if __name__ == "__main__":
    unittest.main()
