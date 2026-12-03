"""連線路徑（#124）：觀眾回報可省略的 path（伺服器驗證、只在有帶時轉給主播），以及觀看頁與主播頁的顯示位置。
只用暫存 SQLite。"""

from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
from connection_stats import PATHS, clean_report
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
METRICS = {"rtt_ms": 12.5, "loss_pct": 0.0, "bitrate_kbps": 1800, "fps": 30, "width": 1280, "height": 720, "route": "direct"}


def config(path):
    return {"TESTING": True, "SECRET_KEY": "connection-path-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(path), "MULTIROOM_ENABLED": False, "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class CleanPathTests(unittest.TestCase):
    def test_path_is_optional_and_only_known_values_pass(self):
        base = {"stream_id": "s", "connection_id": "c", **METRICS}
        self.assertNotIn("path", clean_report(dict(base)), "沒帶就不轉（舊版觀眾頁照常）")
        for path in sorted(PATHS):
            with self.subTest(path=path):
                self.assertEqual(clean_report({**base, "path": path})["path"], path)
        for bad in ("relay-quic", "", "LOCAL", None, 3, ["relay"], {"relay": 1}):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    clean_report({**base, "path": bad})
        with self.assertRaises(ValueError):
            clean_report({**base, "extra": "x"})


class ForwardPathTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "path.sqlite3"))
        self.clients = []
        self.addCleanup(self.disconnect)

    def disconnect(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append(client)
        return client

    def call(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def received(self, client, name):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == name]

    def test_path_reaches_the_host_only_when_the_viewer_sends_it(self):
        host = self.connect(login_user(self.app, "路徑主播"))
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        viewer = self.connect(self.app.test_client())
        self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        connection_id = self.received(viewer, "peer:prepare")[0]["connection_id"]
        host.get_received(NS)
        payload = {"stream_id": state["stream_id"], "connection_id": connection_id, **METRICS}
        self.assertTrue(self.call(viewer, "stats:report", {**payload, "route": "relay", "path": "relay-tcp"})["ok"])
        forwarded = self.received(host, "stats:viewer")
        self.assertEqual([item["path"] for item in forwarded], ["relay-tcp"])
        self.assertEqual(forwarded[0]["route"], "relay")
        self.assertEqual(self.call(viewer, "stats:report", {**payload, "path": "carrier-pigeon"})["code"], "INVALID_INPUT")
        self.assertEqual(self.received(host, "stats:viewer"), [], "不合格的回報不轉送")


class PathPageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app(config(Path(directory.name) / "pages.sqlite3"))

    def test_watch_page_shows_the_path_next_to_the_round_trip_time(self):
        page = self.app.test_client().get("/watch").get_data(as_text=True)
        stats = page.split('id="stat-rtt"', 1)[1].split("</dl>", 1)[0]
        self.assertIn('<div><dt>連線路徑</dt><dd id="stat-path">—</dd></div>', stats)
        self.assertIn('<dd id="stat-route">—</dd>', page, "原本的「連線類型」照舊")

    def test_studio_shows_viewer_paths_and_a_hidden_relay_warning(self):
        page = login_user(self.app, "路徑主播乙").get("/broadcast").get_data(as_text=True)
        tab = page.split('<button id="studio-tab-quality"', 1)[1].split("</button>", 1)[0]
        self.assertIn('<span id="relay-warning" class="relay-warning"', tab)
        self.assertRegex(tab, r'id="relay-warning"[^>]*hidden>TURN</span>')
        card = page.split('id="quality-heading"', 1)[1].split("</section>", 1)[0]
        self.assertIn('<ul id="viewer-paths"', card)
        self.assertRegex(card, r'<p id="relay-note" class="stats-note relay-note" role="status" hidden></p>')


if __name__ == "__main__":
    unittest.main()
