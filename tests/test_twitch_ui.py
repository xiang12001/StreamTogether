"""聊天室徽章與名字顏色、禮物特效、劇場模式：伺服器事件與頁面測試，只用暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app, socketio
from chat import AUTHOR_KEY_LENGTH, NAME_COLORS, author_key, name_color, public_message
from deploy import package_release
from tests.helpers import create_step04_database, login_user


BASE_DIR = Path(__file__).resolve().parents[1]
CHAT = "/chat"
WEBRTC = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


def _channels(hex_color):
    return [int(hex_color[index:index + 2], 16) for index in (1, 3, 5)]


def luminance(hex_color):
    """WCAG 2 相對亮度。"""
    linear = []
    for value in _channels(hex_color):
        channel = value / 255
        linear.append(channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4)
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def contrast(first, second):
    lighter, darker = sorted((luminance(first), luminance(second)), reverse=True)
    return (lighter + 0.05) / (darker + 0.05)


def blend(rgba, background):
    """半透明顏色疊在不透明底色上的結果（#rrggbb）。"""
    *top, alpha = rgba
    mixed = [round(alpha * value + (1 - alpha) * base) for value, base in zip(top, _channels(background))]
    return "#" + "".join(f"{value:02x}" for value in mixed)


def css_tokens():
    style = (BASE_DIR / "static/css/style.css").read_text(encoding="utf-8")
    return dict(re.findall(r"(--[a-z0-9-]+):\s*(#[0-9a-f]{6})\b", style))


class NameColorTests(unittest.TestCase):
    def test_palette_is_readable_on_every_dark_background(self):
        tokens = css_tokens()
        backgrounds = {name: tokens[name] for name in ("--bg", "--surface", "--surface-2")}
        # 質感主題（PREMIUM-THEME.md）後：禮物通知行是淡金漸層膠囊，取最金的一端疊在聊天區底色上；
        # 禮物特效是半透明玻璃卡片（premium.css），取最亮的情況：疊在白色的影片畫面上。
        backgrounds["gift-line"] = blend((233, 199, 123, 0.14), tokens["--bg"])
        backgrounds["gift-alert-on-white-video"] = blend((18, 14, 28, 0.88), "#ffffff")
        backgrounds["gift-alert-on-black-video"] = blend((18, 14, 28, 0.88), "#000000")
        # 帳號顏色與訪客（舊匿名訊息）的灰色都要在每種底色上至少 5:1（WCAG AA 一般文字為 4.5:1）。
        for color in (*NAME_COLORS, tokens["--text-muted"]):
            for name, background in backgrounds.items():
                with self.subTest(color=color, background=name):
                    self.assertGreaterEqual(contrast(color, background), 5.0)
        self.assertGreaterEqual(contrast("#ffffff", tokens["--broadcaster"]), 4.5, "主播徽章的白字")

    def test_alert_background_in_test_matches_media_css(self):
        # 禮物特效與禮物通知行的底色現在由 premium.css 決定（在 media.css、chat.css 之後載入）。
        premium = (BASE_DIR / "static/css/premium.css").read_text(encoding="utf-8")
        alert = premium.split(".live-page .gift-alert {", 1)[1].split("}", 1)[0]
        self.assertIn("background: rgba(18, 14, 28, 0.88);", alert, "禮物特效底色改了，請同步更新上面的對比測試")
        line = premium.split(".chat-message.chat-gift {", 1)[1].split("}", 1)[0]
        self.assertIn("rgba(233, 199, 123, 0.14), rgba(233, 199, 123, 0.04)", line,
                      "禮物通知行底色改了，請同步更新上面的對比測試")

    def test_palette_format_matches_frontend_checks(self):
        self.assertEqual(len(set(NAME_COLORS)), len(NAME_COLORS))
        for color in NAME_COLORS:
            # 與 chat.js／gifts.js 的格式檢查相同：小寫 #rrggbb。
            self.assertRegex(color, r"^#[0-9a-f]{6}$")
        self.assertNotIn(css_tokens()["--text-muted"], NAME_COLORS, "帳號顏色不能和訪客灰色相同")

    def test_color_is_fixed_per_account_and_does_not_need_secret(self):
        self.assertEqual(name_color(7), name_color(7))
        self.assertIn(name_color(7), NAME_COLORS)
        for value in (None, "7", 7.0, True):
            with self.subTest(value=value):
                self.assertIsNone(name_color(value))
        # 不需要 app context（不依賴 SECRET_KEY），本機與正式環境同一帳號同一個顏色。
        used = {name_color(user_id) for user_id in range(1, 121)}
        self.assertGreaterEqual(len(used), 10, "帳號顏色應分散使用色盤")


class AuthorKeyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)

    def app(self, secret, name="identity.sqlite3"):
        return create_app({"TESTING": True, "SECRET_KEY": secret, "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(self.directory / name)})

    def test_author_key_is_stable_opaque_and_depends_on_secret(self):
        first, second = self.app("identity-test-key-one"), self.app("identity-test-key-two", "other.sqlite3")
        with first.app_context():
            key = author_key(5)
            self.assertEqual(author_key(5), key)
            self.assertNotEqual(author_key(6), key)
            self.assertIsNone(author_key(None))
        self.assertRegex(key, rf"^[0-9a-f]{{{AUTHOR_KEY_LENGTH}}}$")
        with second.app_context():
            self.assertNotEqual(author_key(5), key, "不同 SECRET_KEY 算出不同代號，無法由代號反推帳號 id")

    def test_public_message_drops_user_id_and_legacy_rows_have_no_identity(self):
        with self.app("identity-test-key").app_context():
            account = public_message({"id": 2, "user_id": 3, "nickname": "甲", "content": "嗨", "created_at": "t"})
            legacy = public_message({"id": 1, "user_id": None, "nickname": "舊", "content": "嗨", "created_at": "t"})
            self.assertEqual(account, {"id": 2, "nickname": "甲", "content": "嗨", "created_at": "t",
                                       "author": author_key(3), "color": name_color(3)})
        self.assertEqual((legacy["author"], legacy["color"]), (None, None))
        self.assertNotIn("user_id", legacy)


class ChatIdentitySocketTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "twitch-ui.sqlite3"
        self.config = {"TESTING": True, "SECRET_KEY": "twitch-ui-test-only-key",
                       "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
                       "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def start_app(self):
        self.app = create_app(self.config)
        # 每次讀時鐘都前進一整個限流視窗，連續發言不會被聊天限流擋下。
        ticks = [0.0]

        def clock():
            ticks[0] += 10.0
            return ticks[0]
        self.app.extensions["chat_rate_limiter"].clock = clock

    def disconnect_clients(self):
        for client, namespace in self.clients:
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def socket(self, http=None, namespace=CHAT):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http or self.app.test_client())
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    def events(self, client, name, namespace=CHAT):
        return [item["args"][0] for item in client.get_received(namespace) if item["name"] == name]

    def say(self, client, content):
        result = client.emit("chat:send", {"content": content}, namespace=CHAT, callback=True)
        self.assertTrue(result["ok"], result)
        return result["message"]

    def user_id(self, username):
        store = self.app.extensions["db_store"]
        return store.find_user_by_key(username.casefold())["id"]

    def test_messages_and_history_carry_author_and_color_but_never_user_id(self):
        self.start_app()
        first_http, second_http = login_user(self.app, username="甲帳號"), login_user(self.app, username="乙帳號")
        first, second = self.socket(first_http), self.socket(second_http)
        one, two = self.say(first, "第一則"), self.say(first, "第二則")
        other = self.say(second, "另一個帳號")
        for message in (one, two, other):
            self.assertNotIn("user_id", message)
            self.assertRegex(message["author"], r"^[0-9a-f]{16}$")
            self.assertIn(message["color"], NAME_COLORS)
        self.assertEqual((one["author"], one["color"]), (two["author"], two["color"]), "同一帳號固定相同")
        self.assertNotEqual(one["author"], other["author"])
        self.assertEqual(one["color"], name_color(self.user_id("甲帳號")))
        guest = self.socket()
        [history] = self.events(guest, "chat:history")
        self.assertEqual(history["messages"], [one, two, other])
        self.assertIsNone(history["host"], "沒有直播時沒有主播代號")
        # 彈幕仍只送顯示需要的欄位。
        viewer = self.socket(namespace=WEBRTC)
        viewer.get_received(WEBRTC)
        self.say(second, "彈幕")
        [danmaku] = self.events(viewer, "danmaku:show", WEBRTC)
        self.assertEqual(set(danmaku), {"id", "nickname", "content"})

    def test_legacy_anonymous_messages_have_no_color_or_author(self):
        # 帳號制度之前的舊資料庫：一則匿名訊息（user_id 為 NULL）與一則帳號訊息。
        create_step04_database(self.path)
        self.start_app()
        [history] = self.events(self.socket(), "chat:history")
        legacy, account = history["messages"]
        self.assertEqual((legacy["nickname"], legacy["author"], legacy["color"]), ("歷史匿名", None, None))
        self.assertEqual(account["nickname"], "既有帳號")
        self.assertEqual(account["color"], name_color(3))
        with self.app.app_context():
            self.assertEqual(account["author"], author_key(3))

    def test_host_key_follows_stream_start_stop_and_matches_host_messages(self):
        self.start_app()
        watcher = self.socket()
        [history] = self.events(watcher, "chat:history")
        self.assertIsNone(history["host"])
        host_http = login_user(self.app, username="主播帳號")
        host_media = self.socket(host_http, WEBRTC)
        host_chat = self.socket(host_http)
        viewer_chat = self.socket(login_user(self.app, username="觀眾帳號"))
        result = host_media.emit("broadcast:start", MEDIA, namespace=WEBRTC, callback=True)
        self.assertTrue(result["ok"], result)
        stream_id = result["state"]["stream_id"]
        [started] = self.events(watcher, "chat:host")
        host_key = started["host"]
        self.assertRegex(host_key, r"^[0-9a-f]{16}$")
        # 主播的留言帶同一個代號（前端據此加上「主播」徽章）；觀眾的留言不同。
        self.assertEqual(self.say(host_chat, "主播發言")["author"], host_key)
        self.assertNotEqual(self.say(viewer_chat, "觀眾發言")["author"], host_key)
        # 代號不是帳號 id，也不含帳號名稱。
        self.assertNotEqual(host_key, str(self.user_id("主播帳號")))
        self.assertNotIn("主播帳號", host_key)
        # 同一場更新鏡頭／麥克風不重送。
        watcher.get_received(CHAT)
        update = {**MEDIA, "mic_enabled": False, "stream_id": stream_id}
        state = host_media.emit("broadcast:media", update, namespace=WEBRTC, callback=True)
        self.assertTrue(state["ok"], state)
        self.assertEqual(self.events(watcher, "chat:host"), [])
        # 直播中才連上的聊天室，在歷史紀錄裡就拿到主播代號。
        [late] = self.events(self.socket(), "chat:history")
        self.assertEqual(late["host"], host_key)
        self.assertTrue(host_media.emit("broadcast:stop", {"stream_id": stream_id}, namespace=WEBRTC, callback=True)["ok"])
        self.assertEqual(self.events(watcher, "chat:host"), [{"host": None}])
        # 同一帳號重新開播：代號相同，再通知一次。
        self.assertTrue(host_media.emit("broadcast:start", MEDIA, namespace=WEBRTC, callback=True)["ok"])
        self.assertEqual(self.events(watcher, "chat:host"), [{"host": host_key}])

    def test_host_disconnect_or_logout_removes_badge(self):
        self.start_app()
        watcher = self.socket()
        host_http = login_user(self.app, username="主播帳號")
        host_media = self.socket(host_http, WEBRTC)
        self.assertTrue(host_media.emit("broadcast:start", MEDIA, namespace=WEBRTC, callback=True)["ok"])
        watcher.get_received(CHAT)
        host_media.disconnect(namespace=WEBRTC)
        self.assertEqual(self.events(watcher, "chat:host"), [{"host": None}])
        # 重新連線開播後登出：HTTP 登出會停止直播，同樣通知聊天室。
        host_media = self.socket(host_http, WEBRTC)
        self.assertTrue(host_media.emit("broadcast:start", MEDIA, namespace=WEBRTC, callback=True)["ok"])
        self.assertEqual(len(self.events(watcher, "chat:host")), 1)
        with host_http.session_transaction() as session:
            csrf = session["csrf_token"]
        self.assertEqual(host_http.post("/logout", data={"csrf_token": csrf}).status_code, 302)
        self.assertEqual(self.events(watcher, "chat:host"), [{"host": None}])


class TwitchUiPageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({"TESTING": True, "SECRET_KEY": "twitch-ui-page-test-key",
                               "DATABASE_BACKEND": "sqlite",
                               "SQLITE_PATH": str(Path(directory.name) / "pages.sqlite3")})

    def test_pages_render_toggles_and_theater_root(self):
        watch = self.app.test_client().get("/watch").get_data(as_text=True)
        for marker in ('id="watch-page"', 'id="theater-toggle"', "劇場模式：關", 'id="gift-fx-toggle"',
                       "禮物特效：開", 'id="gift-layer"'):
            self.assertIn(marker, watch)
        broadcast = login_user(self.app, username="主播").get("/broadcast").get_data(as_text=True)
        self.assertIn('id="gift-fx-toggle"', broadcast)
        self.assertNotIn('id="theater-toggle"', broadcast, "劇場模式只在觀眾頁")
        response = self.app.test_client().get("/static/js/theater.js")
        self.assertEqual(response.status_code, 200)
        response.close()

    def test_gift_effects_stay_out_of_the_outgoing_video(self):
        # 主播送出的影像只來自鏡頭／螢幕與 studio-effects.js 的 canvas；禮物特效是頁面上的 DOM 圖層。
        # AR 禮物特效（#108，AR-GIFTS.md）是例外：主播開啟後才由 ar-studio.js 經 FilterPipeline 的通用 augment 掛勾
        # 畫進影像。studio-effects.js 本身仍不載入、不呼叫一般的禮物特效（GiftAlerts、gift-fx.js、gift-3d.js）。
        effects = (BASE_DIR / "static/js/studio-effects.js").read_text(encoding="utf-8")
        self.assertNotRegex(effects, r"(?i)\b(import|from)\b[^\n]*gift|GiftAlerts|GiftFx|Gift3D|gift-fx|gift-3d")
        for page in ("watch", "broadcast"):
            with self.subTest(page=page):
                template = (BASE_DIR / f"templates/{page}.html").read_text(encoding="utf-8")
                stage = template.index('class="video-stage"')
                layer = template.index('id="gift-layer"')
                # 特效圖層在播放器（video-stage）裡、疊在影片上方，而不是另外畫進影像。
                self.assertLess(stage, layer)
                self.assertLess(layer, template.index("</section>", stage))

    def test_release_package_lists_new_files(self):
        self.assertIn("static/js/theater.js", package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("TWITCH-UI.md", package_release.ROOT_FILES)
        self.assertTrue((BASE_DIR / "TWITCH-UI.md").is_file())


if __name__ == "__main__":
    unittest.main()
