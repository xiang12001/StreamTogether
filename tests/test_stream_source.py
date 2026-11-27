"""畫面來源（不露臉直播，#84）：主播頁的欄位、預設值、載入順序與封裝清單。只用暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app
from deploy import package_release
from tests.helpers import login_user


BASE_DIR = Path(__file__).resolve().parent.parent


class StreamSourcePageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "stream-source-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "source.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })

    def page(self):
        return login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)

    def test_three_sources_camera_by_default_next_to_start(self):
        page = self.page()
        field = page.split('<fieldset id="stream-source"', 1)[1].split("</fieldset>", 1)[0]
        radios = re.findall(r'<input type="radio" name="stream-source" value="([\w-]+)"( checked)?>', field)
        self.assertEqual([value for value, _ in radios], ["camera", "screen", "screen-camera"])
        self.assertEqual([value for value, checked in radios if checked], ["camera"])
        for name in ("鏡頭", "螢幕", "螢幕＋我的鏡頭"):
            self.assertIn(f"<strong>{name}</strong>", field)
        self.assertIn("不開鏡頭", field)
        self.assertIn('data-host-name="主播甲"', page)
        self.assertIn('id="stream-source-note"', field)
        # 放在「開始直播」按鈕的正上方。
        self.assertLess(page.index('id="stream-source"'), page.index('id="start-broadcast"'))
        self.assertLess(page.index('id="start-broadcast"') - page.index("</fieldset>", page.index('id="stream-source"')), 200)

    def test_module_loads_before_broadcast_and_thumbnail_note_exists(self):
        page = self.page()
        self.assertLess(page.index("js/stream-source.js"), page.index("js/broadcast.js"))
        self.assertIn('id="thumbnail-source-note"', page)

    def test_broadcast_only_uses_optional_hooks(self):
        script = (BASE_DIR / "static/js/broadcast.js").read_text(encoding="utf-8")
        self.assertNotIn("stream-source", script.split("const video = ", 1)[0], "broadcast.js 不 import 新模組")
        for call in re.findall(r"StreamTogetherSource(\??\.)", script):
            self.assertEqual(call, "?.", "一律用 ?. 呼叫，沒載入時行為與原本相同")
        self.assertNotIn('getElementById("stream-source', script)

    def test_release_package_and_doc(self):
        self.assertIn("static/js/stream-source.js", package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("SCREEN-ONLY.md", package_release.ROOT_FILES)
        self.assertNotIn("SCREEN-ONLY.md", package_release.PRODUCTION_ROOT_FILES)
        doc = (BASE_DIR / "SCREEN-ONLY.md").read_text(encoding="utf-8")
        for words in ("畫面暫停中", "停止共用", "replaceTrack", "縮圖", "人工尚未驗收"):
            self.assertIn(words, doc)


if __name__ == "__main__":
    unittest.main()
