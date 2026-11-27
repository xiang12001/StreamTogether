"""Demo 安全模式（DEMO_SAFE_MODE，第 2 段 C5）：關掉連麥、熱度列車、音樂頻譜；其他功能照常。只用暫存 SQLite。"""

from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
from tests.helpers import login_user


NS = "/webrtc"


class DemoSafeModeTests(unittest.TestCase):
    def make_app(self, **config):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        return create_app({
            "TESTING": True, "SECRET_KEY": "safe-mode-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "safe.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, **config,
        })

    def test_default_is_off_and_everything_stays_on(self):
        app = self.make_app()
        self.assertFalse(app.config["DEMO_SAFE_MODE"])
        self.assertTrue(app.config["COHOST_ENABLED"])
        self.assertTrue(app.config["HYPE_ENABLED"])
        self.assertIn("hype_add", app.extensions)
        studio = login_user(app, username="主播甲").get("/broadcast").get_data(as_text=True)
        self.assertIn("js/hype.js", studio)
        self.assertIn("js/cohost-host.js", studio)
        self.assertIn('<input id="music-visualizer" type="checkbox">', studio)

    def test_safe_mode_turns_off_cohost_hype_and_spectrum(self):
        app = self.make_app(DEMO_SAFE_MODE="1")
        self.assertTrue(app.config["DEMO_SAFE_MODE"])
        self.assertFalse(app.config["COHOST_ENABLED"], "連麥強制關閉（即使 COHOST_ENABLED=1）")
        self.assertNotIn("hype_add", app.extensions, "熱度列車不註冊")
        studio = login_user(app, username="主播甲").get("/broadcast").get_data(as_text=True)
        self.assertNotIn("js/hype.js", studio)
        self.assertNotIn("js/cohost-host.js", studio)
        self.assertNotIn('data-group="cohost"', studio)
        self.assertIn('for="music-visualizer" hidden', studio)
        self.assertIn('<input id="music-visualizer" type="checkbox" disabled>', studio)
        # 背景音樂、演出模式、歌詞、延遲測試照常。
        for kept in ("music-file", "performance-toggle", "lyrics-group", "latency-test"):
            self.assertIn(f'id="{kept}"', studio)
        watch = app.test_client().get("/watch").get_data(as_text=True)
        self.assertNotIn("js/hype.js", watch)

    def test_safe_mode_server_rejects_cohost_and_ignores_hype(self):
        app = self.make_app(DEMO_SAFE_MODE="1")
        http = login_user(app, username="觀眾甲")
        client = socketio.test_client(app, namespace=NS, flask_test_client=http)
        self.addCleanup(lambda: client.is_connected(NS) and client.disconnect(namespace=NS))
        reply = client.emit("cohost:request", {}, namespace=NS, callback=True)
        self.assertEqual(reply.get("code"), "COHOST_DISABLED")

    def test_invalid_value_refuses_to_start(self):
        with self.assertRaisesRegex(RuntimeError, "DEMO_SAFE_MODE"):
            self.make_app(DEMO_SAFE_MODE="yes")

    def test_documented_for_deploy(self):
        base = Path(__file__).resolve().parent.parent
        guide = (base / "deploy/DEPLOY.md").read_text(encoding="utf-8")
        self.assertIn("DEMO_SAFE_MODE", guide)
        example = (base / "deploy/.env.example").read_text(encoding="utf-8")
        self.assertIn("DEMO_SAFE_MODE=", example)


if __name__ == "__main__":
    unittest.main()
