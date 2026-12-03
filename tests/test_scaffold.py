"""骨架整合測試，使用暫存 SQLite，不需鏡頭、MySQL 服務或 Azure。"""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, socketio


class ScaffoldTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.database_path = str(Path(directory.name) / "scaffold.sqlite3")
        # 虛構測試設定，不是可供正式使用的憑證。
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "test-only-dummy-key",
            "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": self.database_path,
        })
        self.client = self.app.test_client()

    def test_home_and_static_assets_are_served(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertIn("StreamTogether", response.get_data(as_text=True))
        # 首頁整理（PREMIUM-PLAYER.md）拿掉了頁尾的服務狀態，只為它存在的 app.js 一起移除；首頁的程式改看 home.js。
        for path in ("/static/css/style.css", "/static/css/auth.css", "/static/js/home.js"):
            with self.subTest(path=path):
                asset = self.client.get(path)
                self.addCleanup(asset.close)
                self.assertEqual(asset.status_code, 200)
                self.assertTrue(asset.data)

    def test_home_shows_live_status_snapshot_without_broadcaster_details(self):
        offline = self.client.get("/").get_data(as_text=True)
        self.assertIn("目前沒有直播", offline)
        self.assertNotIn("主播正在直播", offline)
        # 首頁不再顯示本機服務狀態與健康檢查連結；/health 路由本身不變（下方的測試與部署文件照常使用）。
        self.assertNotIn('id="service-status"', offline)
        self.assertNotIn("/health", offline)
        # 模擬已有主播：首頁只顯示「直播中」，不帶出主播的連線 id 或場次 id。
        room = self.app.extensions["webrtc_room"]
        room.broadcaster_id, room.stream_id = "dummy-host-sid", "dummy-stream-id"
        live = self.client.get("/").get_data(as_text=True)
        self.assertIn("主播正在直播", live)
        self.assertIn("is-live", live)
        self.assertNotIn("dummy-host-sid", live)
        self.assertNotIn("dummy-stream-id", live)

    def test_health_check_is_public_and_contains_no_configuration(self):
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"status": "ok", "service": "streamtogether"})

    def test_socketio_accepts_a_basic_connection(self):
        client = socketio.test_client(self.app, flask_test_client=self.client)
        try:
            self.assertTrue(client.is_connected())
        finally:
            if client.is_connected():
                client.disconnect()

    def test_missing_or_blank_secret_prevents_startup(self):
        for value in (None, "", "   "):
            with self.subTest(value=value):
                with patch("app.dotenv_values", return_value={"SECRET_KEY": value}):
                    with patch.dict(os.environ, {}, clear=True):
                        with self.assertRaisesRegex(RuntimeError, "SECRET_KEY"):
                            create_app()

    def test_environment_overrides_dotenv_without_mutating_it(self):
        with patch("app.dotenv_values", return_value={"SECRET_KEY": "file-dummy-key"}):
            with patch.dict(os.environ, {"SECRET_KEY": "env-dummy-key"}, clear=True):
                configured_app = create_app({"TESTING": True, "SQLITE_PATH": self.database_path})
                self.assertEqual(configured_app.config["SECRET_KEY"], "env-dummy-key")
                self.assertNotIn("DATABASE_BACKEND", os.environ)


if __name__ == "__main__":
    unittest.main()
