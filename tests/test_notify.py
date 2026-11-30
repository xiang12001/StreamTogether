"""即時通知（notify.js、notify.css）：打包清單與範本掛勾。只讀檔案與暫存 SQLite。"""

from pathlib import Path
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent
NOTIFY_ASSETS = ("static/js/notify.js", "static/css/notify.css")
# (範本, 這一頁用到通知的模組)：notify.js 要在它們之前，globalThis.StreamTogetherNotify 先建立好。
PAGES = {"watch": ("templates/watch.html", ("js/cohost-guest.js", "js/songs.js"), "static/js/watch.js"),
         "studio": ("templates/broadcast.html", ("js/cohost-host.js", "js/songs.js"), "static/js/broadcast.js")}


def config(path):
    return {"TESTING": True, "SECRET_KEY": "notify-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class NotifyTemplateTests(unittest.TestCase):
    """範本只加最小的掛勾：載入 notify.js／notify.css，加上「提示音」（兩頁）與「開啟桌面通知」（主播後台）按鈕。"""

    def test_notify_loads_in_head_before_the_modules_that_use_it(self):
        for page, (template, users, _) in PAGES.items():
            head = (BASE_DIR / template).read_text(encoding="utf-8").split("</head>", 1)[0]
            with self.subTest(page=page):
                self.assertEqual(head.count("js/notify.js"), 1)
                self.assertEqual(head.count("css/notify.css"), 1)
                for user in users:
                    self.assertLess(head.index("js/notify.js"), head.index(user), user)

    def test_rendered_pages_carry_the_controls(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        app = create_app(config(Path(directory.name) / "notify.sqlite3"))
        watch = app.test_client().get("/watch").get_data(as_text=True)
        studio = login_user(app, username="通知主播").get("/broadcast").get_data(as_text=True)
        for page, html in (("watch", watch), ("studio", studio)):
            with self.subTest(page=page):
                self.assertIn("js/notify.js", html)
                self.assertIn("css/notify.css", html)
                self.assertEqual(html.count('id="notify-sound"'), 1)
                self.assertIn("提示音：關", html, "預設關")
        self.assertEqual(studio.count('id="notify-desktop"'), 1)
        self.assertNotIn('id="notify-desktop"', watch, "桌面通知只在主播後台")

    def test_page_scripts_are_untouched(self):
        # watch.js／broadcast.js 不載入 notify.js：Codex 的頁面測試只認既有的 import。
        for page, (_, _, script) in PAGES.items():
            with self.subTest(page=page):
                self.assertNotIn("notify.js", (BASE_DIR / script).read_text(encoding="utf-8"))


class NotifyReleaseTests(unittest.TestCase):
    def test_release_lists_include_notify_files(self):
        for name in NOTIFY_ASSETS:
            with self.subTest(asset=name):
                self.assertTrue((BASE_DIR / name).exists())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)


if __name__ == "__main__":
    unittest.main()
