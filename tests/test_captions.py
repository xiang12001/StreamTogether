"""#26 即時字幕：caption:send → caption:show 的伺服器與頁面測試。

真實 Socket.IO 事件、每個測試各自的暫存 SQLite，不開實體影音、不錄音。同一組情境在單房間
（MULTIROOM_ENABLED=0）與多房間（MULTIROOM_ENABLED=1）各跑一次；限流以假時鐘控制，不 sleep。
"""

from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from uuid import uuid4

from app import create_app, socketio
import channel_migration
from deploy import package_release
from interactions import SlidingWindowLimiter
import room_migration
from rooms import RoomSocketIO
from tests.helpers import csrf_from, login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
# 與 captions.py 一致；這裡寫死數字，常數被放寬時測試不會跟著放寬。
MAX_TEXT_LENGTH = 200
MAX_RAW_LENGTH = 1000
MAX_SEQ = 2**53 - 1
CAPTION_LIMIT = 60
WINDOW_SECONDS = 10
HOST_NAME = "字幕主播"
BASE_DIR = Path(__file__).resolve().parents[1]


class FakeClock:
    """替換限流器的時鐘：從固定的 1000.0 開始，只有測試呼叫 advance 時才前進。

    不用 time.monotonic() 當起點：CI 的虛擬機剛開機，起點常落在 2 的次方附近（例如 246.72…），
    「起點 + 10 - 起點」會算成 9.99999999999997，限流與期限的邊界判斷就跟著起點變動。
    """

    START = 1000.0

    def __init__(self):
        self.now = self.START

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class CaptionScenarios:
    """單房間與多房間共用的情境；子類別提供 setUp、connect、room_extensions。"""

    def cleanup_clients(self):
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def track(self, client):
        self.assertTrue(client.is_connected(NS))
        self.clients.append(client)
        return client

    def connect_host(self):
        return self.connect(self.host_http)

    def connect_guest(self):
        return self.connect(self.app.test_client())

    def connect_user(self, username):
        return self.connect(login_user(self.app, username))

    def send(self, client, data):
        result = client.emit("caption:send", data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, "caption:send 沒有回 ACK（伺服器沒有處理這個事件）")
        return result

    def shows(self, client):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == "caption:show"]

    def go_live(self, host):
        result = host.emit("broadcast:start", MEDIA, namespace=NS, callback=True)
        self.assertTrue(result["ok"], result)
        return result["state"]

    def stop(self, host, state):
        result = host.emit("broadcast:stop", {"stream_id": state["stream_id"]}, namespace=NS, callback=True)
        self.assertTrue(result["ok"], result)

    @staticmethod
    def caption(state, seq=1, text="大家好", final=False):
        return {"stream_id": state["stream_id"], "seq": seq, "text": text, "final": final}

    def schema(self):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall()

    def freeze_limits(self, state):
        """主播的每次登入上限改用假時鐘；多房間另外替換主播連線的外層每連線上限。"""
        clock = FakeClock()
        captions = self.room_extensions().get("captions")
        self.assertIsNotNone(captions, "缺少 captions 的房間狀態")
        captions.limiter.clock = clock
        return clock

    # ===== 轉送 =====

    def test_host_caption_reaches_same_channel_viewers_but_not_host(self):
        guest = self.connect_guest()
        member = self.connect_user("觀眾乙")
        host = self.connect_host()
        state = self.go_live(host)
        for client in (guest, member, host):
            client.get_received(NS)
        interim = self.send(host, self.caption(state, 1, "大家好", False))
        self.assertEqual(interim, {"ok": True})
        # 多出來的欄位不轉送；觀眾只收到伺服器整理過的四個欄位。
        final = self.send(host, dict(self.caption(state, 2, "大家好，歡迎來到直播間。", True), html="<b>x</b>"))
        self.assertEqual(final, {"ok": True})
        expected = [
            {"stream_id": state["stream_id"], "seq": 1, "text": "大家好", "final": False},
            {"stream_id": state["stream_id"], "seq": 2, "text": "大家好，歡迎來到直播間。", "final": True},
        ]
        for viewer in (guest, member):
            with self.subTest(viewer=viewer):
                self.assertEqual(self.shows(viewer), expected)
        self.assertEqual(self.shows(host), [], "不送回主播自己")

    # ===== 權限 =====

    def test_only_the_current_live_host_connection_can_send(self):
        guest = self.connect_guest()
        member = self.connect_user("觀眾乙")
        host = self.connect_host()
        # 還沒開播：主播自己也不行。
        self.assertEqual(self.send(host, {"stream_id": "not-live", "seq": 1, "text": "還沒開播", "final": True})["code"],
                         "HOST_REQUIRED")
        state = self.go_live(host)
        # 主播帳號另開的分頁（同一次登入、不同連線），以及同一帳號另一次登入的連線，都不是開播的那條連線。
        second_tab = self.connect(self.host_http)
        other_login = self.connect(login_user(self.app, HOST_NAME))
        for client in (guest, member, second_tab, other_login):
            client.get_received(NS)
        for name, client in (("訪客", guest), ("觀眾", member), ("同登入的另一分頁", second_tab),
                             ("另一次登入", other_login)):
            with self.subTest(client=name):
                self.assertEqual(self.send(client, self.caption(state, 1, "搶字幕"))["code"], "HOST_REQUIRED")
        # 舊場次或不存在的場次。
        for stream_id in ("old-stream", state["stream_id"] + "x"):
            with self.subTest(stream_id=stream_id):
                self.assertEqual(self.send(host, {**self.caption(state), "stream_id": stream_id})["code"], "HOST_REQUIRED")
        for client in (guest, member, second_tab, other_login, host):
            self.assertEqual(self.shows(client), [])
        self.assertTrue(self.send(host, self.caption(state, 2, "這才是主播"))["ok"])
        self.assertEqual([item["text"] for item in self.shows(guest)], ["這才是主播"])

    def test_stopped_stream_rejects_captions(self):
        viewer = self.connect_guest()
        host = self.connect_host()
        first = self.go_live(host)
        self.assertTrue(self.send(host, self.caption(first, 1, "第一場"))["ok"])
        self.stop(host, first)
        self.assertEqual(self.send(host, self.caption(first, 2, "停播後"))["code"], "HOST_REQUIRED")
        second = self.go_live(host)
        self.assertEqual(self.send(host, self.caption(first, 3, "上一場的字幕"))["code"], "HOST_REQUIRED")
        self.assertTrue(self.send(host, self.caption(second, 4, "第二場"))["ok"])
        self.assertEqual([(item["stream_id"], item["text"]) for item in self.shows(viewer)],
                         [(first["stream_id"], "第一場"), (second["stream_id"], "第二場")])

    def test_logged_out_host_cannot_send(self):
        viewer = self.connect_guest()
        host = self.connect_host()
        state = self.go_live(host)
        self.assertEqual(self.host_http.post("/logout", data={"csrf_token": csrf_from(self.host_http, "/logout")}).status_code,
                         302)
        self.assertEqual(self.send(host, self.caption(state, 1, "登出後"))["code"], "HOST_REQUIRED")
        self.assertEqual(self.shows(viewer), [])

    # ===== 文字規則 =====

    def test_text_is_cleaned_and_limited_to_200_characters(self):
        viewer = self.connect_guest()
        host = self.connect_host()
        state = self.go_live(host)
        cleaned = [
            ("  大家\n好\t\t歡迎  ", "大家 好 歡迎"),
            ("大家\x00好\x07！\x1b", "大家好！"),
            ("\ud800字幕", "字幕"),
            ("<b>粗體</b> & 'x'", "<b>粗體</b> & 'x'"),
            ("字" * MAX_TEXT_LENGTH, "字" * MAX_TEXT_LENGTH),
            ("😀" * MAX_TEXT_LENGTH, "😀" * MAX_TEXT_LENGTH),
            # 壓縮空白之後才計算長度：原始 300 字、整理後 199 字可以。
            ("字  " * 100, " ".join(["字"] * 100)),
        ]
        for seq, (raw, expected) in enumerate(cleaned, start=1):
            with self.subTest(raw=repr(raw[:20])):
                self.assertEqual(self.send(host, self.caption(state, seq, raw, True)), {"ok": True})
                self.assertEqual(self.shows(viewer)[-1]["text"], expected, "伺服器只整理空白與控制字元，HTML 由前端當作文字顯示")
        too_long = ["字" * (MAX_TEXT_LENGTH + 1), "😀" * (MAX_TEXT_LENGTH + 1),
                    " " * MAX_RAW_LENGTH + "字", "字 " * 101]
        for raw in too_long:
            with self.subTest(length=len(raw)):
                self.assertEqual(self.send(host, self.caption(state, 99, raw, True))["code"], "INVALID_INPUT")
        self.assertEqual(self.shows(viewer), [], "被拒的字幕不轉送")

    def test_empty_text_only_clears_with_final(self):
        viewer = self.connect_guest()
        host = self.connect_host()
        state = self.go_live(host)
        for raw in ("", "   ", "\x07", "\n\t"):
            with self.subTest(raw=repr(raw)):
                self.assertEqual(self.send(host, self.caption(state, 1, raw, False))["code"], "INVALID_INPUT")
        self.assertEqual(self.shows(viewer), [])
        self.assertTrue(self.send(host, self.caption(state, 2, "", True))["ok"])
        self.assertTrue(self.send(host, self.caption(state, 3, " \n ", True))["ok"])
        self.assertEqual(self.shows(viewer), [
            {"stream_id": state["stream_id"], "seq": 2, "text": "", "final": True},
            {"stream_id": state["stream_id"], "seq": 3, "text": "", "final": True},
        ])

    def test_malformed_payloads_are_rejected(self):
        viewer = self.connect_guest()
        host = self.connect_host()
        state = self.go_live(host)
        good = self.caption(state)
        payloads = [None, "字幕", 5, [], {}]
        for key, values in (("stream_id", (None, "", 5, ["x"], "x" * 129)),
                            ("seq", (None, -1, 1.5, "1", True, MAX_SEQ + 1)),
                            ("text", (None, 1, [], {"text": "x"})),
                            ("final", (None, "true", 1, 0))):
            payloads.append({name: value for name, value in good.items() if name != key})
            payloads.extend({**good, key: value} for value in values)
        for data in payloads:
            with self.subTest(data=repr(data)[:80]):
                self.assertEqual(self.send(host, data)["code"], "INVALID_INPUT")
        self.assertEqual(self.shows(viewer), [], "格式錯誤時不轉送")
        # 邊界值可以：seq 0 與 JavaScript 能精確表示的最大整數。
        self.assertTrue(self.send(host, {**good, "seq": 0})["ok"])
        self.assertTrue(self.send(host, {**good, "seq": MAX_SEQ})["ok"])
        self.assertEqual([item["seq"] for item in self.shows(viewer)], [0, MAX_SEQ])

    # ===== 限流 =====

    def test_rate_limit_counts_only_accepted_host_captions(self):
        guest = self.connect_guest()
        member = self.connect_user("觀眾乙")
        host = self.connect_host()
        state = self.go_live(host)
        clock = self.freeze_limits(state)
        # 其他連線被拒絕的請求不占主播的額度（多房間時，它們各自的外層每連線上限會先擋下）。
        for client in (guest, member):
            for seq in range(CAPTION_LIMIT + 10):
                result = self.send(client, self.caption(state, seq, "搶額度"))
                self.assertIn(result.get("code"), {"HOST_REQUIRED", "RATE_LIMITED"}, result)
        for seq in range(1, CAPTION_LIMIT + 1):
            result = self.send(host, self.caption(state, seq, f"第 {seq} 句"))
            self.assertTrue(result.get("ok"), f"第 {seq} 則被拒：{result}")
        blocked = self.send(host, self.caption(state, CAPTION_LIMIT + 1, "太快了"))
        self.assertEqual(blocked["code"], "RATE_LIMITED", blocked)
        for viewer in (guest, member):
            self.assertEqual(len(self.shows(viewer)), CAPTION_LIMIT, "被擋下的那則不轉送")
        clock.advance(WINDOW_SECONDS - 0.1)
        self.assertEqual(self.send(host, self.caption(state, 62, "還在視窗內"))["code"], "RATE_LIMITED")
        clock.advance(0.2)
        self.assertTrue(self.send(host, self.caption(state, 63, "視窗過了"))["ok"])
        self.assertEqual([item["text"] for item in self.shows(guest)], ["視窗過了"])

    # ===== 不存檔 =====

    def test_captions_never_touch_the_database(self):
        viewer = self.connect_guest()
        host = self.connect_host()
        state = self.go_live(host)
        before = self.schema()
        marker = "字幕不存檔-" + uuid4().hex
        self.assertTrue(self.send(host, self.caption(state, 1, marker, True))["ok"])
        self.assertEqual(self.shows(viewer)[-1]["text"], marker)
        self.assertEqual(self.schema(), before)
        for path in Path(self.temp.name).iterdir():
            if path.is_file():
                with self.subTest(file=path.name):
                    self.assertNotIn(marker.encode("utf-8"), path.read_bytes())


class SingleRoomCaptionTests(CaptionScenarios, unittest.TestCase):
    """單房間模式：所有連線在同一個 /webrtc namespace；沒有外層每連線限流。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "captions.sqlite3"
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "captions-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(self.path), "WEBRTC_STUN_URLS": "",
            "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.host_http = login_user(self.app, HOST_NAME)
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def connect(self, http):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=http))

    def room_extensions(self):
        return self.app.extensions


class MultiroomCaptionTests(CaptionScenarios, unittest.TestCase):
    """多房間模式：連線固定綁定頻道；外層每連線限流＋主播的每次登入上限。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "captions-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                  "SQLITE_PATH": str(self.path), "WEBRTC_STUN_URLS": "",
                  "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        create_app(config)
        channel_migration.apply(self.path, plan=channel_migration.check(self.path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(self.path, plan=room_migration.check(self.path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        self.app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.host_http = login_user(self.app, HOST_NAME)
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        super().cleanup_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect(self, http, slug=None):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=http,
                                               auth={"channel": slug or self.slug}))

    def room_extensions(self):
        return self.registry.contexts[self.slug].extensions

    def freeze_limits(self, state):
        clock = super().freeze_limits(state)
        binding = self.registry.binding(NS, state["broadcaster_id"])
        self.assertIsNotNone(binding)
        # 外層每連線上限在第一次事件時才建立；先放入使用假時鐘、數值取自 RoomSocketIO.LIMITS 的限流器。
        binding.limits["caption:send"] = SlidingWindowLimiter(*RoomSocketIO.LIMITS["caption:send"], clock=clock)
        return clock

    def test_outer_limit_and_per_channel_state(self):
        self.assertEqual(RoomSocketIO.LIMITS["caption:send"], (CAPTION_LIMIT, WINDOW_SECONDS))
        self.connect_guest()
        state = self.room_extensions().get("captions")
        self.assertIsNotNone(state, "每個頻道各自一份字幕狀態")
        self.assertIsNot(state, self.app.extensions["captions"])

    def test_captions_stay_in_their_channel(self):
        other_http = login_user(self.app, "另一位主播")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        self.assertNotEqual(other_slug, self.slug)
        viewer_a = self.connect_guest()
        viewer_b = self.connect(self.app.test_client(), other_slug)
        host_a = self.connect_host()
        host_b = self.connect(other_http, other_slug)
        state_a = self.go_live(host_a)
        state_b = self.go_live(host_b)
        for client in (viewer_a, viewer_b, host_a, host_b):
            client.get_received(NS)
        self.assertTrue(self.send(host_a, self.caption(state_a, 1, "A 頻道的字幕"))["ok"])
        self.assertEqual([item["text"] for item in self.shows(viewer_a)], ["A 頻道的字幕"])
        self.assertEqual(self.shows(viewer_b), [])
        self.assertEqual(self.shows(host_b), [])
        # A 頻道的主播帶 B 頻道的場次：這條連線所在頻道的直播不是那一場。
        self.assertEqual(self.send(host_a, self.caption(state_b, 2, "跨頻道"))["code"], "HOST_REQUIRED")
        self.assertTrue(self.send(host_b, self.caption(state_b, 1, "B 頻道的字幕"))["ok"])
        self.assertEqual([item["text"] for item in self.shows(viewer_b)], ["B 頻道的字幕"])
        self.assertEqual(self.shows(viewer_a), [])
        self.assertEqual(self.send(host_b, self.caption(state_a, 3, "冒用"))["code"], "HOST_REQUIRED")
        self.assertEqual(self.shows(viewer_a), [])
        self.assertEqual(self.shows(host_a), [])


class CaptionPageTests(unittest.TestCase):
    """主播頁與觀看頁載入字幕模組、圖層與開關；正式封裝包含新檔案。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "captions-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "pages.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })

    def test_watch_page_has_caption_layer_and_toggle(self):
        page = self.app.test_client().get("/watch").get_data(as_text=True)
        stage = page.split('<div class="video-stage">', 1)[1].split("</section>", 1)[0]
        self.assertIn('id="caption-layer"', stage, "字幕圖層在影片區內")
        self.assertLess(stage.index('id="danmaku-layer"'), stage.index('id="caption-layer"'), "在彈幕圖層之後")
        layer = stage.split('id="caption-layer"', 1)[1].split(">", 1)[0]
        self.assertIn('aria-live="polite"', layer)
        self.assertLess(page.index('id="danmaku-toggle"'), page.index('id="caption-toggle"'), "開關在彈幕開關旁")
        self.assertIn("字幕：開", page)
        self.assertLess(page.index("js/captions.js"), page.index("js/watch.js"), "captions.js 要先載入")
        self.assertIn("css/captions.css", page)

    def test_broadcast_page_has_caption_panel_and_privacy_notice(self):
        http = login_user(self.app, HOST_NAME)
        page = http.get("/broadcast").get_data(as_text=True)
        for element_id in ("caption-panel", "caption-start", "caption-lang", "caption-status", "caption-preview",
                           "caption-clear"):
            with self.subTest(id=element_id):
                self.assertIn(f'id="{element_id}"', page)
        self.assertIn('value="zh-TW"', page)
        self.assertIn('value="en-US"', page)
        self.assertIn("字幕使用瀏覽器的語音辨識。雲端辨識時，Chrome 會把語音送到 Google、Edge 送到微軟處理；"
                      "裝置端辨識不外送。字幕不會存檔。唱歌時建議關閉字幕。", page)
        self.assertLess(page.index("js/captions.js"), page.index("js/broadcast.js"), "captions.js 要先載入")
        self.assertIn("css/captions.css", page)

    def test_caption_assets_are_served_and_packaged(self):
        http = self.app.test_client()
        for path in ("/static/js/captions.js", "/static/css/captions.css"):
            with self.subTest(path=path):
                response = http.get(path)
                self.assertEqual(response.status_code, 200)
                response.close()
        self.assertIn("captions.py", package_release.ROOT_FILES)
        self.assertIn("CAPTIONS.md", package_release.ROOT_FILES)
        self.assertIn("captions.py", package_release.PRODUCTION_ROOT_FILES)
        self.assertNotIn("CAPTIONS.md", package_release.PRODUCTION_ROOT_FILES, "正式封裝不帶開發文件")
        for name in ("static/js/captions.js", "static/css/captions.css"):
            self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)


if __name__ == "__main__":
    unittest.main()
