"""觀看頁版面（WATCH-LAYOUT.md，#110）：範本掛勾、版面斷點與打包清單。只讀檔案與暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent
ASSETS = ("static/js/watch-layout.js", "static/css/watch-layout.css")


def config(path):
    return {"TESTING": True, "SECRET_KEY": "watch-layout-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class WatchLayoutTemplateTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "watch-layout.sqlite3"))
        self.pages = {
            "guest": self.app.test_client().get("/watch").get_data(as_text=True),
            "user": login_user(self.app, username="觀眾甲").get("/watch").get_data(as_text=True),
        }

    def test_module_and_styles_load_once_after_the_page_styles(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                head = page.split("</head>", 1)[0]
                self.assertEqual(head.count("js/watch-layout.js"), 1)
                self.assertEqual(head.count("css/watch-layout.css"), 1)
                self.assertLess(head.index("css/watch.css"), head.index("css/watch-layout.css"), "覆寫 watch.css")
                # polish.css 仍是最後一個（tests/test_ui_polish.py）。
                self.assertLess(head.index("css/watch-layout.css"), head.index("css/polish.css"))

    def test_chat_has_an_id_and_a_collapse_button_in_its_header(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                self.assertEqual(page.count('id="watch-chat"'), 1)
                header = page.split('<div class="watch-chat-header">', 1)[1].split("</div>", 1)[0]
                button = re.search(r'<button id="chat-collapse"[^>]*>', header)
                self.assertIsNotNone(button)
                for attribute in ('type="button"', 'aria-controls="watch-chat"', 'aria-expanded="true"', " hidden"):
                    self.assertIn(attribute, button.group(0))
                self.assertRegex(button.group(0), r'aria-label="[^"]+"')
                self.assertRegex(button.group(0), r'title="[^"]+"')

    def test_expand_handle_is_in_the_video_stage_not_the_player_bar(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                stage = page.split('<div class="video-stage">', 1)[1].split('class="player-bar"', 1)[0]
                button = re.search(r'<button id="chat-expand"[^>]*>', stage)
                self.assertIsNotNone(button, "在影片區裡，全螢幕時也看得到")
                self.assertIn('aria-controls="watch-chat"', button.group(0))
                self.assertIn(" hidden", button.group(0))
                bar = page.split('class="player-bar"', 1)[1].split("</section>", 1)[0]
                self.assertNotIn("chat-expand", bar, "不算播放器控制列的按鈕")

    def test_gift_popover_holds_the_original_gift_controls_in_the_chat(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                chat = page.split('id="watch-chat"', 1)[1].split('<div class="watch-details">', 1)[0]
                self.assertEqual(page.count('id="gift-panel"'), 1)
                self.assertIn('<section id="gift-panel" class="gift-panel gift-popover" role="dialog" aria-modal="false" '
                              'aria-labelledby="gift-heading" hidden>', chat)
                popover = chat.split('id="gift-panel"', 1)[1].split("</section>", 1)[0]
                # 原本的送禮區與餘額列整段搬進來（id 不變），順序：禮物 → 餘額與每日領 → 留言。
                order = [popover.index(marker) for marker in
                         ('id="gift-close"', 'id="gift-bar"', 'id="gift-balance"', 'id="daily-claim"', 'id="gift-message"',
                          'id="gift-message-count"', 'id="gift-hint"', 'id="gift-error"')]
                self.assertEqual(order, sorted(order))
                self.assertIn('class="points-row chat-points', popover)
                self.assertIn('<p id="gift-toast" class="gift-toast" role="status" aria-live="polite" hidden></p>', chat)
                details = page.split('<div class="watch-details">', 1)[1]
                for marker in ('id="gift-bar"', 'id="gift-balance"', 'id="gift-message"'):
                    self.assertNotIn(marker, details, "下方不再有另一份送禮區")
        self.assertIn('class="gift-login"', self.pages["guest"].split('id="gift-panel"', 1)[1].split("</section>", 1)[0],
                      "未登入時選單裡是登入提示")
        self.assertNotIn('class="gift-login"', self.pages["user"])

    def test_gift_buttons_open_the_popover(self):
        for role, page in self.pages.items():
            with self.subTest(role=role):
                toggles = re.findall(r'<button id="gift-toggle"[^>]*>', page)
                self.assertEqual(len(toggles), 1)
                for attribute in ('type="button"', 'aria-controls="gift-panel"', 'aria-expanded="false"',
                                  'aria-haspopup="dialog"', 'aria-label="送禮物"'):
                    self.assertIn(attribute, toggles[0])
                where, until = (('<div class="composer-input">', '<div class="composer-footer">') if role == "user"
                                else ('<p class="chat-guest-actions">', "</p>"))
                self.assertIn('id="gift-toggle"', page.split(where, 1)[1].split(until, 1)[0], "在輸入框旁（訪客在登入提示旁）")
                actions = page.split('<div class="stream-actions">', 1)[1].split("</section>", 1)[0]
                self.assertIn('<button id="gift-open" class="button gift-jump" type="button" aria-controls="gift-panel" '
                              'aria-expanded="false" aria-haspopup="dialog">', actions)
                self.assertNotIn('href="#gift-panel"', page)

    def test_other_pages_do_not_get_the_gift_button(self):
        studio = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        chat = login_user(self.app, username="聊天甲").get("/chat").get_data(as_text=True)
        for name, page in (("broadcast", studio), ("chat", chat)):
            with self.subTest(page=name):
                self.assertIn('id="chat-form"', page)
                self.assertNotIn('id="gift-toggle"', page, "共用的聊天室範本只有觀看頁才加 🎁")

    def test_page_script_is_only_hooked_through_the_global(self):
        # watch.js 不載入 watch-layout.js；只在送禮成功後呼叫一次全域掛勾（沒載入時不動作），送禮事件本身不變。
        source = (BASE_DIR / "static/js/watch.js").read_text(encoding="utf-8")
        self.assertNotRegex(source, r"import[^;]*watch-layout")
        self.assertEqual(source.count("StreamTogetherWatchLayout"), 1)
        self.assertIn("globalThis.StreamTogetherWatchLayout?.giftSent?.(code);", source)
        self.assertEqual(source.count('request(socket, "gift:send"'), 1, "仍是原本的送禮事件")


class WatchLayoutCssTests(unittest.TestCase):
    def test_stacked_layout_starts_below_1200px(self):
        media = (BASE_DIR / "static/css/media.css").read_text(encoding="utf-8")
        watch = (BASE_DIR / "static/css/watch.css").read_text(encoding="utf-8")
        self.assertEqual(media.count("@media (max-width: 74.99rem)"), 2, "直播間上下排列與窄版劇場模式")
        self.assertEqual(watch.count("@media (max-width: 74.99rem)"), 1)
        layout = (BASE_DIR / "static/css/watch-layout.css").read_text(encoding="utf-8")
        self.assertIn("@media (min-width: 75rem)", layout)
        self.assertIn("grid-template-columns: minmax(0, 1fr) 21.25rem;", layout, "聊天室約 340px")

    def test_overlay_chat_is_translucent_and_layers_make_room(self):
        layout = (BASE_DIR / "static/css/watch-layout.css").read_text(encoding="utf-8")
        self.assertIn("--chat-overlay-width: 20rem;", layout, "疊加的聊天欄約 320px")
        self.assertIn("#watch-player.is-fullscreen > .watch-chat", layout, "全螢幕時聊天室移進播放器")
        self.assertRegex(layout, r"backdrop-filter: blur\(\d+px\)", "背景半透明加模糊")
        # 彈幕、字幕、表情、熱度列車、3D 禮物、平面禮物、畫質徽章與控制列都讓出聊天欄那一側。
        for layer in ("danmaku-layer", "caption-layer", "reaction-layer", "hype-layer", "gift-3d-stage"):
            with self.subTest(layer=layer):
                self.assertIn(layer, layout)
        self.assertEqual(layout.count("var(--chat-cover, 0px)"), 4)
        self.assertIn(".notify-stack", layout, "通知往左讓位")


class WatchLayoutReleaseTests(unittest.TestCase):
    def test_release_lists_include_the_new_files(self):
        for name in ASSETS:
            with self.subTest(asset=name):
                self.assertTrue((BASE_DIR / name).exists())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("WATCH-LAYOUT.md", package_release.ROOT_FILES)


if __name__ == "__main__":
    unittest.main()
