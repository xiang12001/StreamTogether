"""延遲量測模式（#124，LOW-LATENCY.md）的伺服器端：measure:state 與 measure:reconnect 的權限、限流、
加入時的同步、停播重設與多房間隔離；主播頁與觀看頁的掛勾、打包清單。只用暫存 SQLite；限流以假時鐘控制，不 sleep。"""

from pathlib import Path
import tempfile
import unittest

import channel_migration
import room_migration
from app import create_app, socketio
from deploy import package_release
from live_info import (MEASURE_RECONNECT_LIMIT, MEASURE_RECONNECT_WINDOW_SECONDS, MEASURE_STATE_LIMIT,
                       MEASURE_STATE_WINDOW_SECONDS)
from rooms import RoomSocketIO
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent
NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class FakeClock:
    def __init__(self, seconds):
        self.seconds = seconds

    def __call__(self):
        return self.seconds


def config(path):
    return {"TESTING": True, "SECRET_KEY": "measure-mode-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class SocketHelpers:
    def connect(self, http=None, **kwargs):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http or self.app.test_client(), **kwargs)
        self.clients.append(client)
        return client

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def received(self, client, name):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == name]

    def go_live(self, client):
        result = self.send(client, "broadcast:start", dict(MEDIA))
        self.assertTrue(result["ok"], result)
        client.get_received(NS)
        return result["state"]

    def join(self, client):
        self.assertTrue(self.send(client, "viewer:join")["ok"])
        client.get_received(NS)

    def measure(self, client, stream_id, enabled):
        return self.send(client, "measure:state", {"stream_id": stream_id, "enabled": enabled})

    def reconnect(self, client, stream_id):
        return self.send(client, "measure:reconnect", {"stream_id": stream_id})


class MeasureStateTests(SocketHelpers, unittest.TestCase):
    """單房間：只有目前開播的主播能切換；記在房間狀態，放進 stream:state 的同步與廣播。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "measure.sqlite3"))
        self.clock = FakeClock(100.0)
        live_info = self.app.extensions["live_info"]
        live_info.measure_state_limiter.clock = self.clock
        live_info.measure_reconnect_limiter.clock = self.clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)
        self.host_http = login_user(self.app, username="量測主播")
        self.host = self.connect(self.host_http)

    def room(self):
        return self.app.extensions["webrtc_room"]

    def test_starts_off_and_late_joiners_get_the_state_on_join(self):
        state = self.go_live(self.host)
        self.assertIs(state["measure_mode"], False, "每一場從關閉開始")
        self.assertEqual(self.measure(self.host, state["stream_id"], True), {"ok": True, "enabled": True, "changed": True})
        late = self.connect()
        self.assertTrue(self.send(late, "viewer:join")["ok"])
        joined = self.received(late, "stream:state")
        self.assertTrue(joined and joined[-1]["measure_mode"] is True, "晚加入的觀眾在同步時就知道量測模式開著")

    def test_only_the_current_host_switches_and_viewers_get_the_broadcast(self):
        state = self.go_live(self.host)
        viewer = self.connect()
        self.join(viewer)
        self.assertTrue(self.measure(self.host, state["stream_id"], True)["ok"])
        updates = self.received(viewer, "stream:state")
        self.assertEqual([item["measure_mode"] for item in updates], [True])
        self.assertEqual(updates[-1]["stream_id"], state["stream_id"], "同一場：觀眾不會因為切換而重新連線")
        self.assertEqual(self.measure(self.host, state["stream_id"], True)["changed"], False)
        self.assertEqual(self.received(viewer, "stream:state"), [], "沒變不廣播")
        other = self.connect(login_user(self.app, username="量測觀眾"))
        self.assertEqual(self.measure(other, state["stream_id"], False)["code"], "HOST_REQUIRED")
        self.assertEqual(self.measure(viewer, state["stream_id"], False)["code"], "HOST_REQUIRED", "訪客不行")
        self.assertEqual(self.measure(self.host, "another-stream", False)["code"], "HOST_REQUIRED", "別的場次不行")
        same_account_tab = self.connect(self.host_http)
        self.assertEqual(self.measure(same_account_tab, state["stream_id"], False)["code"], "HOST_REQUIRED",
                         "同帳號的其他分頁不行")
        self.assertIs(self.room().measure_mode, True)

    def test_invalid_payloads_are_rejected_without_broadcast(self):
        state = self.go_live(self.host)
        viewer = self.connect()
        self.join(viewer)
        for payload in ({"stream_id": state["stream_id"], "enabled": "true"}, {"stream_id": state["stream_id"], "enabled": 1},
                        {"stream_id": state["stream_id"]}, {"enabled": True}, {"stream_id": "", "enabled": True},
                        {"stream_id": "x" * 129, "enabled": True}, None, ["measure"]):
            with self.subTest(payload=payload):
                self.assertEqual(self.send(self.host, "measure:state", payload)["code"], "INVALID_INPUT")
        self.assertEqual(self.received(viewer, "stream:state"), [])
        self.assertIs(self.room().measure_mode, False)

    def test_rate_limit_is_separate_and_resets_with_time(self):
        state = self.go_live(self.host)
        for value in ([True, False] * MEASURE_STATE_LIMIT)[:MEASURE_STATE_LIMIT]:
            self.assertTrue(self.measure(self.host, state["stream_id"], value)["ok"])
        limited = self.measure(self.host, state["stream_id"], True)
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertIn(f"每 {int(MEASURE_STATE_WINDOW_SECONDS)} 秒最多 {MEASURE_STATE_LIMIT} 次", limited["error"])
        # 額度和 AR 禮物、標題分開計算。
        self.assertTrue(self.send(self.host, "arfx:state", {"stream_id": state["stream_id"], "enabled": True})["ok"])
        self.assertTrue(self.send(self.host, "broadcast:title", {"stream_id": state["stream_id"], "title": "量測"})["ok"])
        self.clock.seconds += MEASURE_STATE_WINDOW_SECONDS + 1
        self.assertTrue(self.measure(self.host, state["stream_id"], True)["ok"])

    def test_stop_and_the_next_stream_reset_to_off(self):
        state = self.go_live(self.host)
        self.assertTrue(self.measure(self.host, state["stream_id"], True)["ok"])
        self.assertTrue(self.send(self.host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertIs(self.room().measure_mode, False, "停播清除")
        again = self.go_live(self.host)
        self.assertIs(again["measure_mode"], False)
        self.assertEqual(self.measure(self.host, state["stream_id"], True)["code"], "HOST_REQUIRED", "上一場的場次不能用")

    def test_reconnect_notifies_viewers_only_when_the_host_asks(self):
        state = self.go_live(self.host)
        viewer = self.connect()
        self.join(viewer)
        result = self.reconnect(self.host, state["stream_id"])
        self.assertEqual(result, {"ok": True, "viewers": 1})
        self.assertEqual(self.received(viewer, "measure:reconnect"), [{"stream_id": state["stream_id"]}])
        # 量測模式本身不會讓觀眾重新連線：只有主播按下按鈕才通知。
        self.assertTrue(self.measure(self.host, state["stream_id"], True)["ok"])
        self.assertEqual(self.received(viewer, "measure:reconnect"), [])
        other = self.connect(login_user(self.app, username="量測觀眾乙"))
        for client in (other, viewer):
            with self.subTest(client=client):
                self.assertEqual(self.reconnect(client, state["stream_id"])["code"], "HOST_REQUIRED")
        self.assertEqual(self.reconnect(self.host, "another-stream")["code"], "HOST_REQUIRED")
        for payload in ({}, {"stream_id": ""}, {"stream_id": 3}, None, ["x"]):
            with self.subTest(payload=payload):
                self.assertEqual(self.send(self.host, "measure:reconnect", payload)["code"], "INVALID_INPUT")
        self.assertEqual(self.received(viewer, "measure:reconnect"), [], "被拒絕的要求不通知")

    def test_reconnect_rate_limit(self):
        state = self.go_live(self.host)
        for _ in range(MEASURE_RECONNECT_LIMIT):
            self.assertTrue(self.reconnect(self.host, state["stream_id"])["ok"])
        limited = self.reconnect(self.host, state["stream_id"])
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertIn(f"每 {int(MEASURE_RECONNECT_WINDOW_SECONDS)} 秒最多 {MEASURE_RECONNECT_LIMIT} 次", limited["error"])
        self.assertTrue(self.measure(self.host, state["stream_id"], True)["ok"], "和量測模式的開關分開計算")
        self.clock.seconds += MEASURE_RECONNECT_WINDOW_SECONDS + 1
        self.assertTrue(self.reconnect(self.host, state["stream_id"])["ok"])

    def test_reconnect_requires_a_live_stream(self):
        self.assertEqual(self.reconnect(self.host, "no-stream")["code"], "HOST_REQUIRED")
        self.assertEqual(self.measure(self.host, "no-stream", True)["code"], "HOST_REQUIRED")


class MeasureStateMultiroomTests(SocketHelpers, unittest.TestCase):
    """多房間：連線固定綁定頻道，量測模式與重新連線的通知只在自己的頻道；列入帳號寫入額度（訪客不能送）。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        path = Path(self.temp.name) / "rooms.sqlite3"
        base = config(path)
        create_app(base)
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        self.app = create_app({**base, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.clients = []
        self.addCleanup(self.cleanup_rooms)
        self.http_a = login_user(self.app, "量測主播甲")
        self.http_b = login_user(self.app, "量測主播乙")
        self.slug_a = self.http_a.get("/api/channel/me").get_json()["slug"]
        self.slug_b = self.http_b.get("/api/channel/me").get_json()["slug"]

    def cleanup_rooms(self):
        self.disconnect_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_state_and_reconnect_stay_in_their_channel(self):
        self.assertNotEqual(self.slug_a, self.slug_b)
        viewer_a = self.connect(auth={"channel": self.slug_a})
        viewer_b = self.connect(auth={"channel": self.slug_b})
        host_a = self.connect(self.http_a, auth={"channel": self.slug_a})
        host_b = self.connect(self.http_b, auth={"channel": self.slug_b})
        state_a = self.go_live(host_a)
        state_b = self.go_live(host_b)
        for client in (viewer_a, viewer_b):
            self.join(client)
        self.assertTrue(self.measure(host_a, state_a["stream_id"], True)["ok"])
        self.assertEqual([item["measure_mode"] for item in self.received(viewer_a, "stream:state")], [True])
        self.assertEqual(self.received(viewer_b, "stream:state"), [], "另一個頻道收不到")
        rooms = {slug: self.registry.contexts[slug].extensions["webrtc_room"] for slug in (self.slug_a, self.slug_b)}
        self.assertIs(rooms[self.slug_a].measure_mode, True)
        self.assertIs(rooms[self.slug_b].measure_mode, False)
        self.assertEqual(self.reconnect(host_a, state_a["stream_id"]), {"ok": True, "viewers": 1})
        self.assertEqual(self.received(viewer_a, "measure:reconnect"), [{"stream_id": state_a["stream_id"]}])
        self.assertEqual(self.received(viewer_b, "measure:reconnect"), [], "另一個頻道的觀眾不會被要求重新連線")
        # A 頻道的主播帶 B 頻道的場次：這條連線所在頻道的直播不是那一場。
        self.assertEqual(self.measure(host_a, state_b["stream_id"], True)["code"], "HOST_REQUIRED")
        self.assertEqual(self.reconnect(host_a, state_b["stream_id"])["code"], "HOST_REQUIRED")
        self.assertIs(rooms[self.slug_b].measure_mode, False)
        guest = self.connect(auth={"channel": self.slug_a})
        self.assertEqual(self.measure(guest, state_a["stream_id"], False)["code"], "AUTH_REQUIRED", "帳號寫入：訪客不能送")
        self.assertEqual(self.reconnect(guest, state_a["stream_id"])["code"], "AUTH_REQUIRED")
        self.assertIn("measure:state", RoomSocketIO.WRITES)
        self.assertIn("measure:reconnect", RoomSocketIO.WRITES)


class MeasureModePageTests(unittest.TestCase):
    """主播頁與觀看頁的掛勾：只載入一次、在頁面程式之前；預設關；打包清單。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "pages.sqlite3"))

    def test_studio_has_the_switch_off_and_the_reconnect_button_with_its_note(self):
        page = login_user(self.app, username="頁面主播").get("/broadcast").get_data(as_text=True)
        head = page.split("</head>", 1)[0]
        self.assertEqual(head.count("js/measure-mode.js"), 1)
        self.assertLess(head.index("js/measure-mode.js"), head.index("js/broadcast.js"), "要先建立 globalThis.StreamTogetherMeasure")
        self.assertEqual(head.count("css/measure-mode.css"), 1)
        self.assertRegex(page, r'<button id="measure-toggle"[^>]*aria-pressed="false"[^>]*disabled>延遲量測模式：關</button>')
        self.assertRegex(page, r'<button id="measure-reconnect"[^>]*disabled>讓觀眾重新連線以套用</button>')
        note = page.split('id="measure-reconnect-note"', 1)[1].split("</p>", 1)[0]
        self.assertIn("中斷約 1～2 秒", note)
        self.assertIn("不會自動重連", note)
        # 預覽上的標示只在這一頁（不在送出的畫面裡），預設隱藏。
        self.assertIn('<span id="measure-badge" class="measure-badge" hidden>延遲量測模式</span>', page)
        # 群組裡還有「進階：解析度與幀率」的 details，所以切到下一個群組為止。
        group = page.split('data-group="latency"', 1)[1].split('<details class="studio-group"', 1)[0]
        self.assertIn('id="measure-mode"', group, "放在「直播延遲」群組")

    def test_watch_page_has_the_badge_hidden(self):
        page = self.app.test_client().get("/watch").get_data(as_text=True)
        head = page.split("</head>", 1)[0]
        self.assertEqual(head.count("js/measure-mode.js"), 1)
        self.assertLess(head.index("js/measure-mode.js"), head.index("js/watch.js"))
        self.assertEqual(head.count("css/measure-mode.css"), 1)
        self.assertIn('<span id="measure-badge" class="measure-badge" hidden>延遲量測模式</span>', page)

    def test_page_scripts_only_gain_optional_hooks(self):
        broadcast = (BASE_DIR / "static/js/broadcast.js").read_text(encoding="utf-8")
        watch = (BASE_DIR / "static/js/watch.js").read_text(encoding="utf-8")
        self.assertIn("globalThis.StreamTogetherMeasure?.attach?.({", broadcast)
        self.assertIn("globalThis.StreamTogetherMeasure?.sync?.();", broadcast)
        self.assertIn("globalThis.StreamTogetherMeasure?.state?.(roomState);", watch)
        self.assertIn("globalThis.StreamTogetherMeasure?.attach?.({ socket });", watch)
        for source in (broadcast, watch):
            self.assertNotRegex(source, r'from\s+"\./measure-mode\.js"', "不 import，只經全域掛勾")

    def test_package_includes_the_new_files(self):
        for name in ("static/js/measure-mode.js", "static/css/measure-mode.css"):
            with self.subTest(name=name):
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
                self.assertTrue((BASE_DIR / name).is_file())


if __name__ == "__main__":
    unittest.main()
