"""即時通知（notify.js、notify.css）：打包清單與範本掛勾。只讀檔案與暫存 SQLite。"""

from pathlib import Path
import unittest

from deploy import package_release


BASE_DIR = Path(__file__).resolve().parent.parent
NOTIFY_ASSETS = ("static/js/notify.js", "static/css/notify.css")


class NotifyReleaseTests(unittest.TestCase):
    def test_release_lists_include_notify_files(self):
        for name in NOTIFY_ASSETS:
            with self.subTest(asset=name):
                self.assertTrue((BASE_DIR / name).exists())
                self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)


if __name__ == "__main__":
    unittest.main()
