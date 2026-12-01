"""AR 禮物特效（AR-GIFTS.md，#108）：主播頁的掛勾、broadcast.js 的切換流程、arfx:state（權限、限流、多房間隔離）。
只用暫存 SQLite；限流以假時鐘控制，不 sleep。"""

from pathlib import Path
import re
import tempfile
import unittest

import channel_migration
import room_migration
from app import create_app, socketio
from live_info import AR_STATE_LIMIT, AR_STATE_WINDOW_SECONDS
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


def page_config(path):
    return {"TESTING": True, "SECRET_KEY": "ar-gifts-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class ArStudioTemplateTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(page_config(Path(directory.name) / "ar-pages.sqlite3"))
        self.studio = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        self.watch = self.app.test_client().get("/watch").get_data(as_text=True)

    def test_studio_loads_the_module_once_between_gift_fx_and_broadcast(self):
        self.assertEqual(self.studio.count("js/ar-studio.js"), 1)
        self.assertLess(self.studio.index("js/gift-fx.js"), self.studio.index("js/ar-studio.js"))
        self.assertLess(self.studio.index("js/ar-studio.js"), self.studio.index("js/broadcast.js"),
                        "ar-studio.js 建立 globalThis.StreamTogetherArGifts，broadcast.js 才能掛上")
        for name in ("js/ar-gifts.js", "js/ar-render.js", "js/ar-worker.js", "vendor/mediapipe"):
            with self.subTest(name=name):
                self.assertNotIn(name, self.studio, "其他檔案由 ar-studio.js 載入；MediaPipe 開啟 AR 時才載入")

    def test_toggle_is_off_by_default_with_name_and_tooltip(self):
        buttons = re.findall(r'<button id="ar-toggle"[^>]*>[^<]*</button>', self.studio)
        self.assertEqual(len(buttons), 1)
        button = buttons[0]
        self.assertIn('type="button"', button)
        self.assertIn('aria-pressed="false"', button)
        self.assertRegex(button, r'\stitle="[^"]+"')
        self.assertTrue(button.endswith(">AR 禮物：關</button>"))

    def test_preview_menu_has_local_ar_options_disabled_until_ar_is_on(self):
        menu = self.studio.split('id="gift-preview"', 1)[1].split("</select>", 1)[0]
        group = re.search(r'<optgroup id="ar-preview-options" label="[^"]+" disabled>(.*?)</optgroup>', menu, re.S)
        self.assertIsNotNone(group)
        self.assertEqual(re.findall(r'<option value="(ar-\w+)">', group.group(1)),
                         ["ar-crown", "ar-rocket", "ar-cake", "ar-rose"])
        # 原本的四級 3D 預覽不變（gift-fx.js 處理）。
        self.assertEqual(re.findall(r'<option value="(\w*)"', menu), ["", "crown", "rocket", "cake", "rose"])

    def test_status_line_is_polite_and_hidden(self):
        self.assertRegex(self.studio, r'<p id="ar-status" class="[^"]*" role="status" aria-live="polite" hidden></p>')

    def test_watch_page_does_not_run_ar(self):
        for name in ("ar-studio.js", "ar-gifts.js", "ar-render.js", "ar-worker.js", 'id="ar-toggle"', "vendor/mediapipe"):
            with self.subTest(name=name):
                self.assertNotIn(name, self.watch, "AR 在主播的送出畫面；觀眾端不偵測、不繪製")


class BroadcastHookTests(unittest.TestCase):
    def setUp(self):
        self.source = (BASE_DIR / "static/js/broadcast.js").read_text(encoding="utf-8")

    def test_ar_goes_through_the_same_canvas_switch(self):
        # 開啟時經 syncVideo 的 canvas 流程送出；broadcast.js 不為 AR 另外 replaceTrack。
        self.assertIn("globalThis.StreamTogetherArGifts?.layer?.()", self.source)
        self.assertIn("|| !!ar);", self.source)
        self.assertIn("if (ar) pipeline.setAugment(ar);", self.source)
        self.assertIn("if (ar || pipeline.augment) pipeline.setAugment(ar);", self.source)
        self.assertIn("globalThis.StreamTogetherArGifts?.canvasFailed?.(failure)", self.source)
        self.assertIn("globalThis.StreamTogetherArGifts?.sync?.();", self.source)
        attach = self.source.split("globalThis.StreamTogetherArGifts?.attach?.({", 1)[1].split("});", 1)[0]
        for key in ("socket", "live:", "usable:", "sync:", "track:", "sessions:"):
            with self.subTest(key=key):
                self.assertIn(key, attach)
        self.assertNotIn("replaceTrack", attach)

    def test_screen_share_and_waiting_screen_never_draw_ar(self):
        self.assertIn("const ar = sharing || cameraless ? null :", self.source)
        studio = (BASE_DIR / "static/js/ar-studio.js").read_text(encoding="utf-8")
        self.assertNotRegex(studio, r"\.replaceTrack\s*\(", "不另外換軌道")
        self.assertNotRegex(studio, r"console\.(log|info|debug)", "不寫日誌")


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

    def states(self, client):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == "stream:state"]

    def go_live(self, client):
        result = self.send(client, "broadcast:start", dict(MEDIA))
        self.assertTrue(result["ok"], result)
        client.get_received(NS)
        return result["state"]

    def ar(self, client, stream_id, enabled):
        return self.send(client, "arfx:state", {"stream_id": stream_id, "enabled": enabled})


class ArStateSocketTests(SocketHelpers, unittest.TestCase):
    """單房間：只有目前開播的主播能切換；記在房間狀態，放進 stream:state 的同步與廣播。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({**page_config(Path(directory.name) / "arfx.sqlite3"), "MULTIROOM_ENABLED": False})
        self.clock = FakeClock(100.0)
        self.app.extensions["live_info"].ar_state_limiter.clock = self.clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)
        self.host_http = login_user(self.app, username="主播甲")
        self.host = self.connect(self.host_http)

    def test_starts_off_and_late_joiners_get_the_state_on_join(self):
        state = self.go_live(self.host)
        self.assertIs(state["ar_effects"], False, "每一場從關閉開始")
        self.assertEqual(self.ar(self.host, state["stream_id"], True), {"ok": True, "enabled": True, "changed": True})
        late = self.connect()
        self.assertTrue(self.send(late, "viewer:join")["ok"])
        joined = self.states(late)
        self.assertTrue(joined and joined[-1]["ar_effects"] is True, "晚加入的觀眾在同步時就知道 AR 開著")

    def test_only_the_current_host_switches_and_viewers_get_the_broadcast(self):
        state = self.go_live(self.host)
        viewer = self.connect()
        self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        viewer.get_received(NS)
        self.assertTrue(self.ar(self.host, state["stream_id"], True)["ok"])
        updates = self.states(viewer)
        self.assertEqual([item["ar_effects"] for item in updates], [True])
        self.assertEqual(updates[-1]["stream_id"], state["stream_id"], "同一場：觀眾不重新連線")
        same = self.ar(self.host, state["stream_id"], True)
        self.assertEqual(same["changed"], False)
        self.assertEqual(self.states(viewer), [], "沒變不廣播")
        other = self.connect(login_user(self.app, username="觀眾甲"))
        self.assertEqual(self.ar(other, state["stream_id"], False)["code"], "HOST_REQUIRED")
        guest = self.connect()
        self.assertEqual(self.ar(guest, state["stream_id"], False)["code"], "HOST_REQUIRED")
        self.assertEqual(self.ar(self.host, "another-stream", False)["code"], "HOST_REQUIRED", "別的場次不行")
        self.assertIs(self.app.extensions["webrtc_room"].ar_effects, True)

    def test_invalid_payloads_are_rejected_without_broadcast(self):
        state = self.go_live(self.host)
        viewer = self.connect()
        self.send(viewer, "viewer:join")
        viewer.get_received(NS)
        for payload in ({"stream_id": state["stream_id"], "enabled": "true"}, {"stream_id": state["stream_id"], "enabled": 1},
                        {"stream_id": state["stream_id"]}, {"enabled": True}, {"stream_id": "", "enabled": True},
                        {"stream_id": "x" * 129, "enabled": True}, None, ["arfx"]):
            with self.subTest(payload=payload):
                self.assertEqual(self.send(self.host, "arfx:state", payload)["code"], "INVALID_INPUT")
        self.assertEqual(self.states(viewer), [])
        self.assertIs(self.app.extensions["webrtc_room"].ar_effects, False)

    def test_rate_limit_is_separate_and_resets_with_time(self):
        state = self.go_live(self.host)
        values = [True, False] * AR_STATE_LIMIT
        for value in values[:AR_STATE_LIMIT]:
            self.assertTrue(self.ar(self.host, state["stream_id"], value)["ok"])
        limited = self.ar(self.host, state["stream_id"], True)
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertIn(f"每 {int(AR_STATE_WINDOW_SECONDS)} 秒最多 {AR_STATE_LIMIT} 次", limited["error"])
        self.assertTrue(self.send(self.host, "broadcast:title", {"stream_id": state["stream_id"], "title": "唱歌"})["ok"],
                        "額度和標題分開")
        self.clock.seconds += AR_STATE_WINDOW_SECONDS + 1
        self.assertTrue(self.ar(self.host, state["stream_id"], True)["ok"])

    def test_stop_and_the_next_stream_reset_to_off(self):
        state = self.go_live(self.host)
        self.assertTrue(self.ar(self.host, state["stream_id"], True)["ok"])
        self.assertTrue(self.send(self.host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertIs(self.app.extensions["webrtc_room"].ar_effects, False, "停播清除")
        again = self.go_live(self.host)
        self.assertIs(again["ar_effects"], False)
        self.assertEqual(self.ar(self.host, state["stream_id"], True)["code"], "HOST_REQUIRED", "上一場的場次不能用")


class ArStateMultiroomTests(SocketHelpers, unittest.TestCase):
    """多房間：連線固定綁定頻道，AR 狀態只在自己的頻道；列入帳號寫入額度（訪客不能送）。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = page_config(path)
        create_app(config)
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        self.app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.clients = []
        self.addCleanup(self.cleanup_rooms)
        self.http_a = login_user(self.app, "主播甲")
        self.http_b = login_user(self.app, "主播乙")
        self.slug_a = self.http_a.get("/api/channel/me").get_json()["slug"]
        self.slug_b = self.http_b.get("/api/channel/me").get_json()["slug"]

    def cleanup_rooms(self):
        self.disconnect_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_state_stays_in_its_channel(self):
        self.assertNotEqual(self.slug_a, self.slug_b)
        viewer_a = self.connect(auth={"channel": self.slug_a})
        viewer_b = self.connect(auth={"channel": self.slug_b})
        host_a = self.connect(self.http_a, auth={"channel": self.slug_a})
        host_b = self.connect(self.http_b, auth={"channel": self.slug_b})
        state_a = self.go_live(host_a)
        state_b = self.go_live(host_b)
        for client in (viewer_a, viewer_b):
            self.assertTrue(self.send(client, "viewer:join")["ok"])
            client.get_received(NS)
        self.assertTrue(self.ar(host_a, state_a["stream_id"], True)["ok"])
        self.assertEqual([item["ar_effects"] for item in self.states(viewer_a)], [True])
        self.assertEqual(self.states(viewer_b), [], "另一個頻道收不到")
        rooms = {slug: self.registry.contexts[slug].extensions["webrtc_room"] for slug in (self.slug_a, self.slug_b)}
        self.assertIs(rooms[self.slug_a].ar_effects, True)
        self.assertIs(rooms[self.slug_b].ar_effects, False)
        # A 頻道的主播帶 B 頻道的場次：這條連線所在頻道的直播不是那一場。
        self.assertEqual(self.ar(host_a, state_b["stream_id"], False)["code"], "HOST_REQUIRED")
        self.assertIs(rooms[self.slug_b].ar_effects, False)
        guest = self.connect(auth={"channel": self.slug_a})
        self.assertEqual(self.ar(guest, state_a["stream_id"], False)["code"], "AUTH_REQUIRED", "帳號寫入：訪客不能送")
        self.assertIn("arfx:state", RoomSocketIO.WRITES)


if __name__ == "__main__":
    unittest.main()
