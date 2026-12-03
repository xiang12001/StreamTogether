"""連線自我檢查（/check，第 2 段 C6）：不需要登入、伺服器時間、下載與上傳測試、全站次數上限。只用暫存 SQLite。"""

from pathlib import Path
import tempfile
import unittest

from app import create_app
from check import CHECK_BYTES, CHECK_LIMIT, TransferLimiter, requested_size
from deploy import package_release


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class CheckPageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "check-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "check.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.client = self.app.test_client()

    def test_page_without_login_lists_items_and_loads_scripts(self):
        response = self.client.get("/check")
        self.assertEqual(response.status_code, 200)
        page = response.get_data(as_text=True)
        self.assertIn("開播前的連線檢查", page)
        self.assertIn('id="check-start"', page)
        self.assertIn('id="check-list"', page)
        self.assertIn('id="check-camera"', page)
        self.assertIn('id="check-microphone"', page)
        self.assertIn("不錄製、不儲存也不上傳影音", page)
        self.assertIn("不會送回伺服器保存", page)
        self.assertLess(page.index("socket.io-4.8.4.min.js"), page.index("js/check.js"))
        for url in ("/static/js/check.js", "/static/css/check.css"):
            with self.subTest(url=url), self.client.get(url) as asset:
                self.assertEqual(asset.status_code, 200)

    def test_server_time_is_not_cached(self):
        response = self.client.get("/api/check/time")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertIsInstance(response.get_json()["server_time"], float)

    def test_download_returns_requested_random_bytes_with_caps(self):
        body = self.client.get("/api/check/download?bytes=50000").get_data()
        self.assertEqual(len(body), 50000)
        self.assertGreater(len(set(body[:4096])), 200, "隨機內容，壓縮不了")
        self.assertEqual(len(self.client.get("/api/check/download?bytes=999999999").get_data()), CHECK_BYTES)
        self.assertEqual(requested_size("abc"), 256_000)
        self.assertEqual(requested_size("5"), 1_000)

    def test_upload_is_read_and_discarded_with_size_limit(self):
        response = self.client.post("/api/check/upload", data=b"x" * 300_000)
        self.assertEqual(response.get_json(), {"ok": True, "bytes": 300_000})
        too_big = self.client.post("/api/check/upload", data=b"x" * (CHECK_BYTES + 70_000))
        self.assertEqual(too_big.status_code, 413)

    def test_site_wide_limit_and_window(self):
        limiter = self.app.extensions["check_limiter"]
        clock = FakeClock()
        limiter.clock = clock
        limiter.times = []
        for _ in range(CHECK_LIMIT):
            self.assertEqual(self.client.get("/api/check/download?bytes=1000").status_code, 200)
        limited = self.client.post("/api/check/upload", data=b"x")
        self.assertEqual(limited.status_code, 429)
        self.assertEqual(limited.get_json()["code"], "RATE_LIMITED")
        clock.now += 61
        self.assertEqual(self.client.get("/api/check/download?bytes=1000").status_code, 200)
        self.assertEqual(TransferLimiter(limit=1).allow(), True)

    def test_release_package_includes_check_files(self):
        for name in ("templates/check.html", "static/js/check.js", "static/css/check.css"):
            self.assertIn(name, package_release.PRODUCTION_ASSET_FILES)
        self.assertIn("check.py", package_release.PRODUCTION_ROOT_FILES)
        self.assertIn("check.py", package_release.ROOT_FILES)


if __name__ == "__main__":
    unittest.main()
