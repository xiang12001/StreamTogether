"""自動畫面加強與鏡頭調整（#86）：主播頁的欄位、載入順序、延遲提示文字與封裝清單。只用暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent


class PictureTuningPageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "picture-tuning-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "picture.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })

    def page(self):
        return login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)

    def test_panel_is_inside_filters_group_with_toggle_on_by_default(self):
        page = self.page()
        group = page.split('data-group="filters"', 1)[1].split("</details>", 1)[0]
        self.assertIn('<input id="auto-enhance" type="checkbox" checked>', group)
        self.assertIn('id="auto-enhance-status"', group)
        settings = re.findall(r'<input type="range" data-setting="([\w-]+)"', group)
        self.assertEqual(settings, ["brightness", "exposure", "white-balance"])
        self.assertIn('<div id="camera-adjust" class="camera-adjust" hidden>', group, "開播前、鏡頭不支援時隱藏")
        self.assertIn('id="camera-adjust-reset"', group)
        self.assertIn(">恢復預設<", group)

    def test_module_loads_before_broadcast(self):
        page = self.page()
        self.assertLess(page.index("js/picture-tuning.js"), page.index("js/broadcast.js"))

    def test_broadcast_uses_optional_hooks_and_latency_hint_mentions_enhance(self):
        script = (BASE_DIR / "static/js/broadcast.js").read_text(encoding="utf-8")
        for call in re.findall(r"StreamTogetherPicture(\??\.)", script):
            self.assertEqual(call, "?.")
        self.assertNotIn('getElementById("auto-enhance', script)
        hint = (BASE_DIR / "static/js/latency-mode.js").read_text(encoding="utf-8")
        self.assertIn("自動畫面加強", hint)

    def test_release_package_and_doc(self):
        self.assertIn("static/js/picture-tuning.js", package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("PICTURE-TUNING.md", package_release.ROOT_FILES)
        doc = (BASE_DIR / "PICTURE-TUNING.md").read_text(encoding="utf-8")
        for words in ("不增加延遲", "60 fps", "負載", "恢復預設", "人工尚未驗收"):
            self.assertIn(words, doc)


if __name__ == "__main__":
    unittest.main()
