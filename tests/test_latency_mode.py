"""直播延遲模式（#80）：開播帶模式、直播中切換、限流、停播清除；TURN 網址 UDP 優先；頁面結構。只用暫存 SQLite。"""

from pathlib import Path
import re
import tempfile
import unittest

from app import create_app, socketio
from latency_modes import DEFAULT_LATENCY_MODE, LATENCY_MODES, latency_mode
from live_info import LATENCY_MODE_LIMIT, LATENCY_MODE_WINDOW_SECONDS
from tests.helpers import login_user
from turn import TurnSettings, ice_response, transport_rank


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
BASE_DIR = Path(__file__).resolve().parent.parent


class FakeClock:
    def __init__(self, seconds):
        self.seconds = seconds

    def __call__(self):
        return self.seconds


class LatencyModeListTests(unittest.TestCase):
    def test_fixed_list_default_and_validation(self):
        self.assertEqual(LATENCY_MODES, ("normal", "low", "ultra"))
        self.assertEqual(DEFAULT_LATENCY_MODE, "low")
        self.assertEqual(latency_mode(None), "low")
        for value in LATENCY_MODES:
            self.assertEqual(latency_mode(value), value)
        for value in ("", "Low", "demo", 3, ["low"], "__proto__"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                latency_mode(value)

    def test_frontend_list_matches_server(self):
        source = (BASE_DIR / "static/js/latency-mode.js").read_text(encoding="utf-8")
        self.assertIn(f'DEFAULT_LATENCY_MODE = "{DEFAULT_LATENCY_MODE}"', source)
        for code in LATENCY_MODES:
            with self.subTest(code=code):
                self.assertRegex(source, rf'{code}: Object\.freeze\(\{{\s*code: "{code}"')


class LatencyModeSocketTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "latency-mode-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "latency-mode.sqlite3"),
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.limit_clock = FakeClock(100.0)
        self.app.extensions["live_info"].latency_mode_limiter.clock = self.limit_clock
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http or self.app.test_client())
        self.clients.append(client)
        return client

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def states(self, client):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == "stream:state"]

    def host(self, username="主播甲", **extra):
        http = login_user(self.app, username=username)
        client = self.connect(http)
        client.get_received(NS)
        return http, client, self.send(client, "broadcast:start", dict(MEDIA, **extra))

    def test_start_uses_default_or_chosen_mode_and_rejects_unknown(self):
        _http, client, result = self.host(latency_mode="demo")
        self.assertFalse(result["ok"])
        self.assertIn("延遲", result["error"])
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])
        result = self.send(client, "broadcast:start", dict(MEDIA, latency_mode="ultra"))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["state"]["latency_mode"], "ultra")
        self.assertTrue(self.send(client, "broadcast:stop", {"stream_id": result["state"]["stream_id"]})["ok"])
        self.assertEqual(self.app.extensions["webrtc_room"].latency_mode, DEFAULT_LATENCY_MODE, "停播後回到預設")
        _http2, _client2, result2 = self.host(username="主播乙")
        self.assertEqual(result2["state"]["latency_mode"], "low", "舊版主播頁沒帶欄位時是低延遲")

    def test_live_switch_broadcasts_state_only_for_current_host(self):
        _http, client, result = self.host()
        stream_id = result["state"]["stream_id"]
        viewer = self.connect()
        self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        viewer.get_received(NS)

        reply = self.send(client, "broadcast:latency_mode", {"stream_id": stream_id, "latency_mode": "normal"})
        self.assertEqual(reply, {"ok": True, "latency_mode": "normal", "changed": True})
        states = self.states(viewer)
        self.assertEqual(states[-1]["latency_mode"], "normal")
        self.assertEqual(states[-1]["stream_id"], stream_id, "同一場：觀眾不重新連線")
        same = self.send(client, "broadcast:latency_mode", {"stream_id": stream_id, "latency_mode": "normal"})
        self.assertEqual(same["changed"], False)
        self.assertEqual(self.states(viewer), [], "沒變時不廣播")

        other_http = login_user(self.app, username="觀眾甲")
        other = self.connect(other_http)
        denied = self.send(other, "broadcast:latency_mode", {"stream_id": stream_id, "latency_mode": "ultra"})
        self.assertEqual(denied["code"], "HOST_REQUIRED")
        for bad in ({"stream_id": stream_id, "latency_mode": "demo"}, {"stream_id": stream_id}, {"latency_mode": "low"},
                    {"stream_id": "other", "latency_mode": "low"}, None):
            with self.subTest(payload=bad):
                self.assertFalse(self.send(client, "broadcast:latency_mode", bad)["ok"])
        self.assertEqual(self.app.extensions["webrtc_room"].latency_mode, "normal")

    def test_rate_limit_is_separate_and_resets_with_time(self):
        _http, client, result = self.host()
        stream_id = result["state"]["stream_id"]
        modes = ["normal", "low"] * LATENCY_MODE_LIMIT
        for mode in modes[:LATENCY_MODE_LIMIT]:
            self.assertTrue(self.send(client, "broadcast:latency_mode", {"stream_id": stream_id, "latency_mode": mode})["ok"])
        limited = self.send(client, "broadcast:latency_mode", {"stream_id": stream_id, "latency_mode": "ultra"})
        self.assertEqual(limited["code"], "RATE_LIMITED")
        self.assertTrue(self.send(client, "broadcast:title", {"stream_id": stream_id, "title": "唱歌"})["ok"], "額度和標題分開")
        self.limit_clock.seconds += LATENCY_MODE_WINDOW_SECONDS + 1
        self.assertTrue(self.send(client, "broadcast:latency_mode", {"stream_id": stream_id, "latency_mode": "ultra"})["ok"])


class TurnOrderTests(unittest.TestCase):
    def test_udp_first_then_tcp_then_tls_keeping_configured_order(self):
        urls = ("turns:a.example:5349?transport=tcp", "turn:a.example:3478?transport=tcp", "turn:a.example:3478?transport=udp",
                "turn:b.example:3478")
        settings = TurnSettings(urls=urls, secret="t" * 40)
        response = ice_response([{"urls": ["stun:s.example:3478"]}], settings, now=lambda: 0, token=lambda size: "0" * (size * 2))
        self.assertEqual(response["iceServers"][-1]["urls"], [
            "turn:a.example:3478?transport=udp", "turn:b.example:3478", "turn:a.example:3478?transport=tcp",
            "turns:a.example:5349?transport=tcp"])
        self.assertEqual([transport_rank(url) for url in urls], [2, 1, 0, 0])

    def test_deploy_guide_mentions_region_and_udp(self):
        guide = (BASE_DIR / "deploy/DEPLOY.md").read_text(encoding="utf-8")
        self.assertIn("East Asia", guide)
        self.assertIn("Japan East", guide)
        self.assertIn("UDP 優先", guide)


class LatencyModePageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "latency-mode-page-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "pages.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })

    def test_studio_has_three_modes_low_by_default_and_loads_module_first(self):
        page = login_user(self.app, username="主播甲").get("/broadcast").get_data(as_text=True)
        field = page.split('<fieldset id="latency-mode"', 1)[1].split("</fieldset>", 1)[0]
        radios = re.findall(r'<input type="radio" name="latency-mode" value="(\w+)"( checked)?>', field)
        self.assertEqual([value for value, _ in radios], ["normal", "low", "ultra"])
        self.assertEqual([value for value, checked in radios if checked], ["low"])
        for name in ("一般", "低延遲", "超低延遲"):
            self.assertIn(f"<strong>{name}</strong>", field)
        self.assertEqual(field.count('<span class="muted">'), 3, "每個選項旁一句話說明取捨")
        for name in ("latency-resolution", "latency-fps", "latency-mode-effects", "latency-mode-status"):
            self.assertIn(f'id="{name}"', field)
        self.assertNotIn("Demo", field)
        self.assertLess(page.index("js/latency-mode.js"), page.index("js/broadcast.js"))
        self.assertIn('id="mic-latency"', page)
        table = page.split('id="dashboard"', 1)[1].split("</thead>", 1)[0]
        self.assertIn("<th scope=\"col\">解析度</th><th scope=\"col\">幀率</th>", table)

    def test_watch_has_badge_toggle_and_rtt(self):
        page = self.app.test_client().get("/watch").get_data(as_text=True)
        stage = page.split('class="video-stage"', 1)[1].split('class="player-bar"', 1)[0]
        self.assertRegex(stage, r'<div id="quality-badge" class="quality-badge" title="[^"]+" hidden></div>')
        menu = page.split('id="quality-menu"', 1)[1].split("</details>", 1)[0]
        self.assertIn('id="quality-badge-toggle" type="checkbox" checked', menu)
        self.assertIn('id="stat-rtt"', page)
        self.assertLess(page.index("js/latency-mode.js"), page.index("js/watch.js"))
        self.assertLess(page.index("js/watch.js"), page.index("js/quality-badge.js"))

    def test_badge_moves_below_live_on_narrow_players(self):
        # #82：手機寬度時徽章不能蓋住左上角的 LIVE 與觀看人數。
        css = (BASE_DIR / "static/css/watch.css").read_text(encoding="utf-8")
        narrow = css.split("@media (max-width: 43.75rem) {\n  .watch-page .quality-badge {", 1)
        self.assertEqual(len(narrow), 2)
        self.assertRegex(narrow[1].split("}", 1)[0], r"top: calc\(var\(--space-2\) \+ 2\.25rem\)")

    def test_release_package_includes_new_files(self):
        package = (BASE_DIR / "deploy/package_release.py").read_text(encoding="utf-8")
        for name in ("latency_modes.py", "static/js/latency-mode.js", "static/js/quality-badge.js"):
            self.assertIn(f'"{name}"', package)
        self.assertEqual(package.count('"latency_modes.py"'), 2, "開發與正式發佈都要帶")


if __name__ == "__main__":
    unittest.main()
