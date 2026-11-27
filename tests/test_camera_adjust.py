"""鏡頭調整（#86 的 B2）：主播頁的欄位、載入順序與封裝清單。只用暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent


class CameraAdjustPageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "camera-adjust-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "adjust.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })

    def page(self):
        return login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)

    def test_sliders_inside_filters_group_hidden_until_live(self):
        page = self.page()
        group = page.split('data-group="filters"', 1)[1].split("</details>", 1)[0]
        settings = re.findall(r'<input type="range" data-setting="([\w-]+)"', group)
        self.assertEqual(settings, ["brightness", "exposure", "white-balance"])
        self.assertIn('<div id="camera-adjust" class="camera-adjust" hidden>', group)
        self.assertIn('id="camera-adjust-reset"', group)
        self.assertIn(">恢復預設<", group)
        self.assertIn('id="camera-adjust-note"', group)
        self.assertNotIn("auto-enhance", page, "只有鏡頭調整，沒有自動畫面加強")

    def test_module_loads_before_broadcast_and_hooks_are_optional(self):
        page = self.page()
        self.assertLess(page.index("js/camera-adjust.js"), page.index("js/broadcast.js"))
        script = (BASE_DIR / "static/js/broadcast.js").read_text(encoding="utf-8")
        calls = re.findall(r"StreamTogetherCameraAdjust(\??\.)", script)
        self.assertTrue(calls)
        self.assertTrue(all(call == "?." for call in calls))
        self.assertNotIn('getElementById("camera-adjust', script)

    def test_release_package_and_doc(self):
        self.assertIn("static/js/camera-adjust.js", package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("CAMERA-ADJUST.md", package_release.ROOT_FILES)
        doc = (BASE_DIR / "CAMERA-ADJUST.md").read_text(encoding="utf-8")
        for words in ("不增加延遲", "恢復預設", "人工尚未驗收"):
            self.assertIn(words, doc)


if __name__ == "__main__":
    unittest.main()
