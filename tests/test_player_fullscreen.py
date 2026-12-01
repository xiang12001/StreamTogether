"""播放器全螢幕（#106）：範本掛勾與打包清單。只讀檔案與暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release


BASE_DIR = Path(__file__).resolve().parent.parent
ASSETS = ("static/js/player-fullscreen.js", "static/css/player-fullscreen.css")


def config(path):
    return {"TESTING": True, "SECRET_KEY": "fullscreen-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class PlayerFullscreenTemplateTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.page = create_app(config(Path(directory.name) / "fullscreen.sqlite3")).test_client().get("/watch") \
            .get_data(as_text=True)

    def test_watch_page_loads_the_module_and_styles_once(self):
        head = self.page.split("</head>", 1)[0]
        self.assertEqual(head.count("js/player-fullscreen.js"), 1)
        self.assertEqual(head.count("css/player-fullscreen.css"), 1)

    def test_fullscreen_button_is_in_the_player_bar_with_name_and_tooltip(self):
        bar = self.page.split('class="player-bar"', 1)[1].split("</section>", 1)[0]
        buttons = re.findall(r'<button id="fullscreen-toggle"[^>]*>', bar)
        self.assertEqual(len(buttons), 1, "按鈕在播放器控制列裡")
        button = buttons[0]
        self.assertIn('type="button"', button)
        self.assertRegex(button, r'\saria-label="[^"]+"')
        self.assertRegex(button, r'\stitle="[^"]+"')
        self.assertIn(" hidden", button, "player-fullscreen.js 確認支援後才顯示")
        self.assertEqual(self.page.count('id="fullscreen-toggle"'), 1)

    def test_video_keeps_native_controls_until_the_script_decides(self):
        # 不支援元素全螢幕的瀏覽器要保留原生全螢幕按鈕：controlsList 由 player-fullscreen.js 判斷後才加。
        video = re.search(r"<video[^>]*>", self.page).group(0)
        self.assertIn("controls", video)
        self.assertNotIn("controlslist", video.lower())

    def test_page_script_is_untouched(self):
        # watch.js 不載入 player-fullscreen.js：Codex 的頁面測試只認既有的 import。
        source = (BASE_DIR / "static/js/watch.js").read_text(encoding="utf-8")
        self.assertNotIn("player-fullscreen", source)
        self.assertNotIn("requestFullscreen", source)


class PlayerFullscreenReleaseTests(unittest.TestCase):
    def test_release_lists_include_the_new_files(self):
        for name in ASSETS:
            with self.subTest(asset=name):
                self.assertTrue((BASE_DIR / name).exists())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)


if __name__ == "__main__":
    unittest.main()
