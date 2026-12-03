"""#23 連線品質儀表板：stats:report 的格式驗證、只轉給目前主播、限流與跨房隔離。"""

from pathlib import Path
import json
import tempfile
import unittest

from app import create_app, socketio
import channel_migration
from connection_stats import REPORT_LIMIT, clean_report
import room_migration
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
METRICS = {"rtt_ms": 42.5, "loss_pct": 1.25, "bitrate_kbps": 1800, "fps": 29.97, "width": 1280, "height": 720,
           "route": "direct"}


class FakeClock:
    """測試用時鐘：從固定的 1000.0 開始，只有測試呼叫 advance 時才前進。

    不用 time.monotonic() 當起點：CI 的虛擬機剛開機，起點常落在 2 的次方附近（例如 246.72…），
    「起點 + 10 - 起點」會算成 9.99999999999997，限流與期限的邊界判斷就跟著起點變動。
    """

    START = 1000.0

    def __init__(self):
        self.now = self.START

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class CleanReportTests(unittest.TestCase):
    def base(self, **extra):
        return {"stream_id": "s", "connection_id": "c", **METRICS, **extra}

    def test_accepts_numbers_and_nulls(self):
        clean = clean_report(self.base())
        self.assertEqual(clean, {"route": "direct", "rtt_ms": 42.5, "loss_pct": 1.2, "bitrate_kbps": 1800.0,
                                 "fps": 30.0, "width": 1280, "height": 720})
        empty = clean_report({"stream_id": "s", "connection_id": "c"})
        self.assertEqual(empty["route"], "unknown")
        self.assertTrue(all(empty[key] is None for key in ("rtt_ms", "loss_pct", "bitrate_kbps", "fps", "width", "height")))

    def test_rejects_bad_values(self):
        for bad in ({"rtt_ms": -1}, {"rtt_ms": 60_001}, {"loss_pct": 101}, {"fps": True}, {"width": 1.5},
                    {"bitrate_kbps": float("nan")}, {"bitrate_kbps": float("inf")}, {"route": "p2p"},
                    {"rtt_ms": "10"}, {"user_id": 1}, {"stream_id": ""}, {"connection_id": "x" * 129}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                clean_report(self.base(**bad))
        with self.assertRaises(ValueError):
            clean_report(["not", "a", "dict"])


class StatsScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, "儀表板主播")
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def call(self, client, event, data=None):
        result = client.emit(event, {} if data is None else data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def received(self, client, name):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == name]

    def live_with_viewer(self):
        host = self.connect(self.host_http)
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        viewer = self.connect(self.app.test_client())
        self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        prepare = self.received(viewer, "peer:prepare")[0]
        return host, viewer, state, prepare["connection_id"]

    def report(self, client, state, connection_id, **extra):
        return self.call(client, "stats:report", {"stream_id": state["stream_id"], "connection_id": connection_id,
                                                  **METRICS, **extra})

    def test_report_reaches_only_current_host_without_ids(self):
        host, viewer, state, connection_id = self.live_with_viewer()
        other = self.connect(login_user(self.app, "旁觀者"))
        self.call(other, "viewer:join")
        for client in (host, viewer, other):
            client.get_received(NS)
        self.assertEqual(self.report(viewer, state, connection_id), {"ok": True})
        forwarded = self.received(host, "stats:viewer")
        self.assertEqual(len(forwarded), 1)
        item = forwarded[0]
        self.assertEqual(item["stream_id"], state["stream_id"])
        self.assertEqual(item["connection_id"], connection_id)
        self.assertEqual(item["rtt_ms"], 42.5)
        self.assertEqual(set(item), {"viewer_id", "stream_id", "connection_id", "route", "rtt_ms", "loss_pct",
                                     "bitrate_kbps", "fps", "width", "height"})
        self.assertNotIn("user", json.dumps(item))
        self.assertEqual(self.received(other, "stats:viewer"), [])
        self.assertEqual(self.received(viewer, "stats:viewer"), [])

    def test_unpaired_or_stale_reports_are_rejected(self):
        host, viewer, state, connection_id = self.live_with_viewer()
        stranger = self.connect(self.app.test_client())
        self.assertEqual(self.report(stranger, state, connection_id)["code"], "NOT_PAIRED")
        self.assertEqual(self.report(viewer, state, "舊的")["code"], "NOT_PAIRED")
        self.assertEqual(self.call(viewer, "stats:report", {"stream_id": "舊場", "connection_id": connection_id})["code"],
                         "NOT_PAIRED")
        self.assertEqual(self.report(viewer, state, connection_id, extra="x")["code"], "INVALID_INPUT")
        self.assertEqual(self.report(viewer, state, connection_id, loss_pct=200)["code"], "INVALID_INPUT")
        self.assertEqual(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"], True)
        self.assertEqual(self.report(viewer, state, connection_id)["code"], "NOT_PAIRED")
        self.assertEqual(self.received(host, "stats:viewer"), [])

    def test_rate_limit_counts_only_paired_reports(self):
        host, viewer, state, connection_id = self.live_with_viewer()
        clock = FakeClock()
        self.app.extensions["connection_stats"].clock = clock
        self.assertEqual(self.report(viewer, state, "舊的")["code"], "NOT_PAIRED")
        for _ in range(REPORT_LIMIT):
            self.assertTrue(self.report(viewer, state, connection_id)["ok"])
        self.assertEqual(self.report(viewer, state, connection_id)["code"], "RATE_LIMITED")
        host.get_received(NS)
        clock.advance(10)
        self.assertTrue(self.report(viewer, state, connection_id)["ok"])
        self.assertEqual(len(self.received(host, "stats:viewer")), 1)

    def test_disconnect_clears_limiter(self):
        host, viewer, state, connection_id = self.live_with_viewer()
        self.assertTrue(self.report(viewer, state, connection_id)["ok"])
        limiter = self.app.extensions["connection_stats"].limiter
        self.assertEqual(len(limiter), 1)
        viewer.disconnect(namespace=NS)
        self.assertEqual(len(limiter), 0)


class SingleRoomStatsTests(StatsScenarios, unittest.TestCase):
    def make_app(self):
        return create_app({"TESTING": True, "SECRET_KEY": "stats-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / "stats.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})

    def connect(self, http):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append(client)
        return client


class MultiroomStatsTests(StatsScenarios, unittest.TestCase):
    def make_app(self):
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "stats-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                  "SQLITE_PATH": str(path), "WEBRTC_STUN_URLS": "",
                  "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        create_app(config)
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = app.extensions["room_registry"]
        return app

    def setUp(self):
        super().setUp()
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]

    def cleanup_clients(self):
        super().cleanup_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect(self, http, slug=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http, auth={"channel": slug or self.slug})
        self.clients.append(client)
        return client

    def test_reports_stay_in_their_channel(self):
        host_a, viewer_a, state_a, connection_a = self.live_with_viewer()
        other_http = login_user(self.app, "另一位主播")
        slug_b = other_http.get("/api/channel/me").get_json()["slug"]
        host_b = self.connect(other_http, slug_b)
        state_b = self.call(host_b, "broadcast:start", MEDIA)["state"]
        viewer_b = self.connect(self.app.test_client(), slug_b)
        self.call(viewer_b, "viewer:join")
        connection_b = self.received(viewer_b, "peer:prepare")[0]["connection_id"]
        for client in (host_a, host_b):
            client.get_received(NS)
        self.assertTrue(self.report(viewer_a, state_a, connection_a)["ok"])
        self.assertTrue(self.report(viewer_b, state_b, connection_b)["ok"])
        self.assertEqual([item["connection_id"] for item in self.received(host_a, "stats:viewer")], [connection_a])
        self.assertEqual([item["connection_id"] for item in self.received(host_b, "stats:viewer")], [connection_b])
        # 拿另一房的場次與配對也不行。
        self.assertEqual(self.report(viewer_a, state_b, connection_b)["code"], "NOT_PAIRED")


if __name__ == "__main__":
    unittest.main()
