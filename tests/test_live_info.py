"""直播資訊列、直播中改標題、首頁直播卡片：伺服器事件與頁面測試，只用暫存 SQLite。"""

from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest

from app import create_app, socketio
from chat import NAME_COLORS
from live_info import TITLE_LIMIT, TITLE_WINDOW_SECONDS, format_elapsed
from tests.helpers import csrf_from, login_user
from tests.test_twitch_ui import blend, contrast, css_tokens


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
START_MS = 1_800_000_000_000
# 與 tests/test_live_info_client.mjs 的表格相同：兩邊的「已直播時間」格式必須一致。
ELAPSED_SAMPLES = [
    (0, "0:00"), (999, "0:00"), (1000, "0:01"), (65_000, "1:05"), (599_999, "9:59"),
    (3_599_999, "59:59"), (3_600_000, "1:00:00"), (3_665_000, "1:01:05"), (36_005_000, "10:00:05"),
    (-5_000, "0:00"),
]


class FakeClock:
    """可手動前進的時鐘；同時當作 LiveRoom 的牆上時鐘（秒）與限流器的單調時鐘。"""

    def __init__(self, seconds):
        self.seconds = seconds

    def __call__(self):
        return self.seconds


class MentionStyleTests(unittest.TestCase):
    def test_name_colors_stay_readable_on_mention_rows(self):
        base = Path(__file__).resolve().parents[1]
        style = (base / "static/css/style.css").read_text(encoding="utf-8")
        chat_css = (base / "static/css/chat.css").read_text(encoding="utf-8")
        # 質感主題（PREMIUM-THEME.md）把 --accent-soft 改成設計稿的 rgba(139, 92, 246, 0.12)。
        self.assertIn("--accent-soft: rgba(139, 92, 246, 0.12);", style, "提及底色改了，請同步更新這個對比測試")
        mention_rule = chat_css.split(".chat-message.chat-mention {", 1)[1].split("}", 1)[0]
        self.assertIn("background: var(--accent-soft);", mention_rule)
        tokens = css_tokens()
        # 提及列：--accent-soft 疊在聊天區底色上（觀眾頁、/chat、主播後台的訊息區都是 --bg）。
        background = blend((139, 92, 246, 0.12), tokens["--bg"])
        for color in (*NAME_COLORS, tokens["--text-muted"], tokens["--text"]):
            with self.subTest(color=color):
                self.assertGreaterEqual(contrast(color, background), 5.0)
        self.assertGreaterEqual(contrast("#ffffff", tokens["--accent"]), 4.5, "「@你」標籤的白字")


class FormatElapsedTests(unittest.TestCase):
    def test_matches_frontend_format(self):
        for milliseconds, expected in ELAPSED_SAMPLES:
            with self.subTest(milliseconds=milliseconds):
                self.assertEqual(format_elapsed(milliseconds), expected)
        for value in (None, "65000", True, float("nan"), float("inf")):
            with self.subTest(value=value):
                self.assertEqual(format_elapsed(value), "—")


class LiveInfoTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "live-info.sqlite3"
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "live-info-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(self.path), "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.room = self.app.extensions["webrtc_room"]
        self.wall = FakeClock(START_MS / 1000)
        self.room.wall_clock = self.wall
        self.limit_clock = FakeClock(100.0)
        self.app.extensions["live_info"].title_limiter.clock = self.limit_clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http or self.app.test_client())
        self.assertTrue(client.is_connected(NS))
        self.clients.append(client)
        return client

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def states(self, client):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == "stream:state"]

    def host(self, username="主播甲", title=None):
        http = login_user(self.app, username=username)
        client = self.connect(http)
        client.get_received(NS)
        payload = dict(MEDIA, **({"title": title} if title is not None else {}))
        result = self.send(client, "broadcast:start", payload)
        self.assertTrue(result["ok"], result)
        client.get_received(NS)
        return http, client, result["state"]

    def viewer(self):
        client = self.connect()
        self.assertTrue(self.send(client, "viewer:join")["ok"])
        client.get_received(NS)
        return client

    def user_id(self, username):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()[0]

    def schema(self):
        with closing(sqlite3.connect(self.path)) as connection:
            return connection.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall()

    def set_title(self, client, state, title):
        return self.send(client, "broadcast:title", {"stream_id": state["stream_id"], "title": title})

    # ===== stream:state 的主播名稱與開播時間 =====
    def test_state_has_host_name_and_start_time_but_no_account_id(self):
        viewer = self.viewer()
        _, host, state = self.host("主播甲")
        self.assertEqual((state["host_name"], state["started_at"]), ("主播甲", START_MS))
        broadcast = self.states(viewer)[-1]
        self.assertEqual(broadcast, state)
        user_id = self.user_id("主播甲")
        for payload in (state, broadcast):
            self.assertFalse({"user_id", "broadcaster_user_id", "host_id"} & set(payload), "不放帳號 id")
            self.assertEqual([value for value in payload.values() if type(value) is int and value == user_id], [])
        late = self.connect()
        self.assertEqual(self.states(late)[0]["host_name"], "主播甲", "直播中才進來的觀眾也收到")
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        stopped = self.states(viewer)[-1]
        self.assertEqual((stopped["host_name"], stopped["started_at"], stopped["title"]), ("", None, ""))

    def test_start_time_and_host_name_are_cleared_on_disconnect_and_logout(self):
        _, host, _ = self.host("主播甲")
        host.disconnect(namespace=NS)
        self.assertEqual((self.room.host_name, self.room.started_at), ("", None))
        self.wall.seconds += 60
        http, _, state = self.host("主播乙")
        self.assertEqual((state["host_name"], state["started_at"]), ("主播乙", START_MS + 60_000))
        self.assertEqual(http.post("/logout", data={"csrf_token": csrf_from(http, "/logout")}).status_code, 302)
        self.assertEqual((self.room.host_name, self.room.started_at), ("", None))

    def test_viewer_join_ack_carries_server_time_for_clock_offset(self):
        client = self.connect()
        self.wall.seconds += 1.234
        joined = self.send(client, "viewer:join")
        self.assertTrue(joined["ok"])
        self.assertEqual(joined["server_time"], START_MS + 1234)

    # ===== 直播中改標題 =====
    def test_live_host_updates_title_and_viewers_get_same_stream(self):
        viewer = self.viewer()
        _, host, state = self.host(title="第一個標題")
        self.assertEqual(self.states(viewer)[-1]["title"], "第一個標題")
        result = self.set_title(host, state, "  <b>期末</b>\n Demo\t彩排  ")
        self.assertEqual(result, {"ok": True, "title": "<b>期末</b> Demo 彩排", "changed": True})
        updated = self.states(viewer)
        self.assertEqual(len(updated), 1)
        self.assertEqual(updated[0]["title"], "<b>期末</b> Demo 彩排", "伺服器只正規化空白，HTML 由前端當作文字顯示")
        self.assertEqual(updated[0]["stream_id"], state["stream_id"], "同一場：觀眾頁不會重新連線")
        self.assertEqual(updated[0]["started_at"], state["started_at"])
        self.assertEqual(self.room.title, "<b>期末</b> Demo 彩排")
        self.assertEqual([item["name"] for item in viewer.get_received(NS)], [], "只廣播一次 stream:state")
        # 相同標題不再廣播；空字串清除標題（觀眾頁顯示預設名稱）。
        self.assertEqual(self.set_title(host, state, "<b>期末</b>  Demo 彩排")["changed"], False)
        self.assertEqual(self.states(viewer), [])
        self.assertEqual(self.set_title(host, state, "   ")["title"], "")
        self.assertEqual(self.states(viewer)[-1]["title"], "")

    def test_invalid_titles_are_rejected_without_change_or_broadcast(self):
        viewer = self.viewer()
        _, host, state = self.host(title="原標題")
        viewer.get_received(NS)
        for title in (None, 1, True, [], {"text": "x"}, "😀" * 41, "標題\x00", "鈴聲\x07", "\ud800"):
            with self.subTest(title=repr(title)):
                result = self.set_title(host, state, title)
                self.assertEqual(result["code"], "INVALID_INPUT", result)
        self.assertEqual(self.send(host, "broadcast:title", {"stream_id": state["stream_id"]})["code"], "INVALID_INPUT",
                         "少了 title 不當作清除標題")
        for data in (None, "x", {"title": "新"}, {"stream_id": 5, "title": "新"}, {"stream_id": "", "title": "新"}):
            with self.subTest(data=repr(data)):
                self.assertEqual(self.send(host, "broadcast:title", data)["code"], "INVALID_INPUT")
        self.assertEqual(self.states(viewer), [], "格式錯誤時不廣播")
        self.assertEqual(self.room.title, "原標題")
        self.assertEqual(self.set_title(host, state, "😀" * 40)["title"], "😀" * 40, "40 字可以")
        self.assertEqual([s["title"] for s in self.states(viewer)], ["😀" * 40])

    def test_only_the_current_live_host_can_update_title(self):
        viewer = self.viewer()
        guest = self.connect()
        other_http = login_user(self.app, username="另一個帳號")
        other = self.connect(other_http)
        # 沒開播：沒有人能改。
        self.assertEqual(self.send(other, "broadcast:title", {"stream_id": "none", "title": "x"})["code"], "HOST_REQUIRED")
        host_http, host, state = self.host("主播甲", title="原標題")
        viewer.get_received(NS)
        for client in (viewer, guest, other):
            with self.subTest(client=client):
                self.assertEqual(self.set_title(client, state, "搶標題")["code"], "HOST_REQUIRED")
        # 主播帳號另開的連線（同一次登入，但不是開播的那條連線）也不行。
        second_tab = self.connect(host_http)
        self.assertEqual(self.set_title(second_tab, state, "另一分頁")["code"], "HOST_REQUIRED")
        # 舊場次的 stream_id 不行。
        self.assertEqual(self.send(host, "broadcast:title", {"stream_id": "old-stream", "title": "x"})["code"],
                         "HOST_REQUIRED")
        self.assertEqual(self.room.title, "原標題")
        self.assertEqual([s["title"] for s in self.states(viewer)], [])
        # 停播後原本的主播也不行。
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertEqual(self.set_title(host, state, "停播後")["code"], "HOST_REQUIRED")
        self.assertEqual(self.room.title, "")

    def test_logged_out_host_cannot_update_title(self):
        http, host, state = self.host("主播甲", title="原標題")
        self.assertEqual(http.post("/logout", data={"csrf_token": csrf_from(http, "/logout")}).status_code, 302)
        self.assertEqual(self.set_title(host, state, "登出後")["code"], "HOST_REQUIRED")
        self.assertEqual(self.room.title, "")

    def test_title_updates_are_rate_limited_per_login_with_sliding_window(self):
        viewer = self.viewer()
        other = self.connect(login_user(self.app, username="另一個帳號"))
        _, host, state = self.host(title="標題 0")
        viewer.get_received(NS)
        # 其他連線被拒絕的請求不占主播的額度。
        for _ in range(10):
            self.assertEqual(self.set_title(other, state, "搶")["code"], "HOST_REQUIRED")
        for index in range(1, TITLE_LIMIT + 1):
            self.assertTrue(self.set_title(host, state, f"標題 {index}")["ok"])
        blocked = self.set_title(host, state, "太快了")
        self.assertEqual(blocked["code"], "RATE_LIMITED")
        self.assertIn(str(TITLE_LIMIT), blocked["error"])
        self.assertEqual(self.room.title, f"標題 {TITLE_LIMIT}", "被擋下時標題不變")
        self.assertEqual([s["title"] for s in self.states(viewer)], [f"標題 {i}" for i in range(1, TITLE_LIMIT + 1)])
        self.limit_clock.seconds += TITLE_WINDOW_SECONDS - 0.1
        self.assertEqual(self.set_title(host, state, "還在視窗內")["code"], "RATE_LIMITED")
        self.limit_clock.seconds += 0.2
        self.assertTrue(self.set_title(host, state, "視窗過了")["ok"])
        self.assertEqual(self.states(viewer)[-1]["title"], "視窗過了")

    def test_title_and_start_time_never_touch_the_database_schema(self):
        before = self.schema()
        _, host, state = self.host(title="標題")
        self.assertTrue(self.set_title(host, state, "新標題")["ok"])
        self.app.test_client().get("/api/live")
        self.assertEqual(self.schema(), before)

    # ===== /api/live 與首頁直播卡片 =====
    def test_api_live_returns_only_public_fields(self):
        http = self.app.test_client()
        idle = http.get("/api/live")
        self.assertEqual(idle.get_json(), {"live": False})
        self.assertEqual(idle.headers["Cache-Control"], "no-store")
        self.viewer()
        self.viewer()
        _, _, state = self.host("主播甲", title="<b>期末</b> Demo")
        self.wall.seconds += 3665
        live = http.get("/api/live").get_json()
        # thumbnail：首頁縮圖的版本（thumbnail.py），主播還沒設定縮圖時為 None。
        # category：直播分類（#72），沒帶時是預設「聊天」。
        self.assertEqual(live, {"live": True, "title": "<b>期末</b> Demo", "category": "chatting", "host_name": "主播甲",
                                "viewers": 2, "elapsed_ms": 3_665_000, "thumbnail": None})
        raw = http.get("/api/live").get_data(as_text=True)
        self.assertNotIn(state["stream_id"], raw)
        self.assertNotIn(state["broadcaster_id"], raw)

    def test_home_card_shows_live_details_escaped_and_links_to_watch(self):
        http = self.app.test_client()
        idle = http.get("/").get_data(as_text=True)
        self.assertIn("目前沒有直播", idle)
        self.assertIn('id="live-card-meta" class="live-card-meta" hidden', idle)
        self.assertIn('id="live-card" class="live-card card" href="/watch"', idle)
        self.assertIn("js/home.js", idle)
        self.viewer()
        _, host, state = self.host("主播甲", title="<img src=x onerror=alert(1)>")
        self.wall.seconds += 65
        page = http.get("/").get_data(as_text=True)
        self.assertIn('class="live-card card is-live" href="/watch"', page)
        self.assertIn("LIVE 直播中", page)
        self.assertIn("&lt;img src=x onerror=alert(1)&gt;", page)
        self.assertNotIn("<img src=x", page)
        self.assertIn('<dd id="live-card-host">主播甲</dd>', page)
        self.assertIn('<span id="live-card-viewers">1</span> 人', page)
        self.assertIn('<dd id="live-card-uptime">1:05</dd>', page)
        # #72：「瀏覽分類」沒有直播的分類卡片也寫「目前沒有直播」，所以只檢查直播卡片的標題。
        self.assertNotIn('<h2 id="live-card-heading">目前沒有直播</h2>', page)
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        stopped = http.get("/").get_data(as_text=True)
        self.assertIn("目前沒有直播", stopped)
        self.assertNotIn("主播甲", stopped)

    def test_new_scripts_are_served(self):
        http = self.app.test_client()
        for path in ("/static/js/live-info.js", "/static/js/home.js", "/static/js/chat-compose.js"):
            with self.subTest(path=path):
                response = http.get(path)
                self.assertEqual(response.status_code, 200)
                response.close()
        watch = http.get("/watch").get_data(as_text=True)
        self.assertLess(watch.index("js/chat-compose.js"), watch.index("js/chat.js"), "chat-compose.js 要先載入")


if __name__ == "__main__":
    unittest.main()
