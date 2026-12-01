"""AR 禮物特效（AR-GIFTS.md，#108）：主播頁的掛勾、broadcast.js 的切換流程。只讀檔案與暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent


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


if __name__ == "__main__":
    unittest.main()
