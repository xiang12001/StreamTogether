"""#40 每場觀眾上限（VIEWER_LIMIT）與伺服器壓力工具。"""

from pathlib import Path
import json
import tempfile
import unittest

from app import create_app, socketio
import channel_migration
import room_migration
from tests.helpers import login_user
from tools import stress_signaling


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
BASE = {"TESTING": True, "SECRET_KEY": "limit-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
        "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class LimitScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app(2)
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def join(self, client):
        return client.emit("viewer:join", {}, namespace=NS, callback=True)

    def test_full_room_rejects_new_viewers_with_friendly_message(self):
        host = self.connect(self.host_http())
        self.assertTrue(host.emit("broadcast:start", MEDIA, namespace=NS, callback=True)["ok"])
        first, second, third = (self.connect(self.app.test_client()) for _ in range(3))
        self.assertTrue(self.join(first)["ok"])
        self.assertTrue(self.join(second)["ok"])
        host.get_received(NS)
        full = self.join(third)
        self.assertEqual(full["code"], "ROOM_FULL")
        self.assertEqual(full["limit"], 2)
        self.assertIn("已滿", full["error"])
        self.assertNotIn("viewer:joined", [item["name"] for item in host.get_received(NS)], "被拒的觀眾不配對")
        # 已加入的觀眾不受影響：重複 join 仍成功。
        self.assertTrue(self.join(second)["ok"])
        first.disconnect(namespace=NS)
        self.assertTrue(self.join(third)["ok"], "有人離開後可以加入")
        self.assertEqual(len(self.room().viewers), 2)

    def test_zero_means_no_limit(self):
        self.app = self.make_app(0)
        clients = [self.connect(self.app.test_client()) for _ in range(5)]
        self.assertTrue(all(self.join(client)["ok"] for client in clients))


class SingleRoomLimitTests(LimitScenarios, unittest.TestCase):
    def make_app(self, limit):
        return create_app({**BASE, "SQLITE_PATH": str(Path(self.temp.name) / f"limit{limit}.sqlite3"),
                           "MULTIROOM_ENABLED": False, "VIEWER_LIMIT": str(limit)})

    def connect(self, http):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append(client)
        return client

    def room(self):
        return self.app.extensions["webrtc_room"]

    def host_http(self):
        return login_user(self.app, "上限主播")

    def test_setting_is_validated(self):
        for bad in ("-1", "1001", "many", "1.5"):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                create_app({**BASE, "SQLITE_PATH": str(Path(self.temp.name) / "bad.sqlite3"), "MULTIROOM_ENABLED": False,
                            "VIEWER_LIMIT": bad})
        self.assertEqual(create_app({**BASE, "SQLITE_PATH": str(Path(self.temp.name) / "ok.sqlite3"),
                                     "MULTIROOM_ENABLED": False}).config["VIEWER_LIMIT"], 0)


class MultiroomLimitTests(LimitScenarios, unittest.TestCase):
    def make_app(self, limit):
        path = Path(self.temp.name) / f"rooms{limit}.sqlite3"
        config = {**BASE, "SQLITE_PATH": str(path)}
        create_app(config)
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(self.temp.name) / f"before-channels{limit}.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(self.temp.name) / f"before-rooms{limit}.sqlite3")
        app = create_app({**config, "MULTIROOM_ENABLED": True, "VIEWER_LIMIT": str(limit)})
        self.registry = app.extensions["room_registry"]
        owner = login_user(app, f"頻道{limit}")
        self.slug = owner.get("/api/channel/me").get_json()["slug"]
        self.owner_http = owner
        return app

    def connect(self, http, slug=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http, auth={"channel": slug or self.slug})
        self.clients.append(client)
        return client

    def room(self):
        return self.registry.contexts[self.slug].extensions["webrtc_room"]

    def host_http(self):
        # 多房間只有頻道擁有者能在自己的頻道開播。
        return self.owner_http

    def cleanup_clients(self):
        super().cleanup_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_limit_is_per_channel(self):
        for _ in range(2):
            self.assertTrue(self.join(self.connect(self.app.test_client()))["ok"])
        other_slug = login_user(self.app, "另一頻道").get("/api/channel/me").get_json()["slug"]
        self.assertTrue(self.join(self.connect(self.app.test_client(), other_slug))["ok"], "另一個頻道不受影響")
        self.assertEqual(self.join(self.connect(self.app.test_client()))["code"], "ROOM_FULL")


class StressToolTests(unittest.TestCase):
    def test_small_run_reports_percentiles_without_errors(self):
        report = stress_signaling.run(viewers=4, chatters=2, rounds=1, workers=2)
        self.assertEqual(report["failed_events"], 0, report["events"])
        self.assertEqual(report["error_rate"], 0.0)
        events = report["events"]
        for name in ("viewer:join", "webrtc:offer", "webrtc:answer", "webrtc:ice", "reaction:send", "chat:send",
                     "broadcast:start", "broadcast:stop"):
            self.assertIn(name, events)
            self.assertLessEqual(events[name]["p50_ms"], events[name]["p95_ms"])
            self.assertLessEqual(events[name]["p95_ms"], events[name]["max_ms"])
        self.assertEqual(events["viewer:join"]["count"], 4)
        self.assertEqual(events["webrtc:ice"]["count"], 4 * 2 * stress_signaling.ICE_PER_SIDE)
        self.assertEqual(events["chat:send"]["count"], 2 * stress_signaling.MESSAGES_PER_ROUND)
        text = stress_signaling.markdown(report)
        self.assertIn("| `viewer:join` | 4 | 0 |", text)
        self.assertNotIn("SECRET", json.dumps(report))

    def test_percentile_and_bounds(self):
        self.assertIsNone(stress_signaling.percentile([], 0.5))
        self.assertEqual(stress_signaling.percentile([5, 1, 3, 2, 4], 0.5), 3)
        self.assertEqual(stress_signaling.percentile(list(range(1, 101)), 0.95), 95)
        with self.assertRaises(ValueError):
            stress_signaling.run(viewers=0)
        with self.assertRaises(ValueError):
            stress_signaling.run(viewers=stress_signaling.MAX_VIEWERS + 1)

    def test_cli_does_not_overwrite_existing_report(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / "old.json"
            existing.write_text("{}", encoding="utf-8")
            with self.assertRaises(SystemExit):
                stress_signaling.main(["--viewers", "1", "--json", str(existing)])
            self.assertEqual(existing.read_text(encoding="utf-8"), "{}")


if __name__ == "__main__":
    unittest.main()
