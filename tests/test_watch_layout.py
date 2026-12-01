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
                self.assertLess(head.index("css/polish.css"), head.index("css/watch-layout.css"))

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

    def test_page_script_is_only_hooked_through_the_global(self):
        source = (BASE_DIR / "static/js/watch.js").read_text(encoding="utf-8")
        self.assertNotIn("watch-layout", source)


class WatchLayoutCssTests(unittest.TestCase):
    def test_stacked_layout_starts_below_1200px(self):
        media = (BASE_DIR / "static/css/media.css").read_text(encoding="utf-8")
        watch = (BASE_DIR / "static/css/watch.css").read_text(encoding="utf-8")
        self.assertEqual(media.count("@media (max-width: 74.99rem)"), 2, "直播間上下排列與窄版劇場模式")
        self.assertEqual(watch.count("@media (max-width: 74.99rem)"), 1)
        layout = (BASE_DIR / "static/css/watch-layout.css").read_text(encoding="utf-8")
        self.assertIn("@media (min-width: 75rem)", layout)
        self.assertIn("grid-template-columns: minmax(0, 1fr) 21.25rem;", layout, "聊天室約 340px")


class WatchLayoutReleaseTests(unittest.TestCase):
    def test_release_lists_include_the_new_files(self):
        for name in ASSETS:
            with self.subTest(asset=name):
                self.assertTrue((BASE_DIR / name).exists())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("WATCH-LAYOUT.md", package_release.ROOT_FILES)


if __name__ == "__main__":
    unittest.main()
