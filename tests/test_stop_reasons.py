"""停播原因紀錄（第 2 段 C3）：每次停播記下原因（不含帳號、連線或位址），追查「主播自己停播」用。只用暫存 SQLite。"""

from pathlib import Path
import tempfile
import time
import unittest

from app import create_app, socketio
from tests.helpers import csrf_from, login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
HOST = "停播原因主播"


class FakeClock:
    def __init__(self):
        self.now = time.monotonic()

    def __call__(self):
        return self.now


class StopReasonTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "stop-reason-test-only-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "stop.sqlite3"), "MULTIROOM_ENABLED": False,
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, "BROADCAST_RESUME_GRACE_SECONDS": "20",
        })
        self.http = login_user(self.app, username=HOST)
        self.clients = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        room = self.room()
        room.clock = FakeClock()
        room.clock.now += 10_000
        with self.app.app_context():
            self.app.extensions["broadcast_resume_expire"](room)
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def room(self):
        return self.app.extensions["webrtc_room"]

    def host(self):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=self.http)
        self.clients.append(client)
        result = client.emit("broadcast:start", MEDIA, namespace=NS, callback=True)
        self.assertTrue(result["ok"], result)
        return client, result

    def reasons(self):
        return [item["reason"] for item in self.room().stop_reasons]

    def test_host_stop_is_info_other_reasons_are_warnings_without_personal_data(self):
        client, started = self.host()
        with self.assertLogs(self.app.logger, level="INFO") as logs:
            client.emit("broadcast:stop", {"stream_id": started["state"]["stream_id"]}, namespace=NS, callback=True)
        self.assertEqual(self.reasons(), ["host_stop"])
        entry = self.room().stop_reasons[-1]
        self.assertEqual(entry["stream"], started["state"]["stream_id"][:8])
        self.assertIsInstance(entry["seconds"], int)
        self.assertEqual(logs.records[-1].levelname, "INFO")
        message = logs.output[-1]
        self.assertIn("原因=host_stop", message)
        for secret in (HOST, started["resume_token"], client.eio_sid, started["state"]["stream_id"]):
            self.assertNotIn(secret, message, "日誌不含帳號、token、連線 id 或完整場次編號")

        client2, _started2 = self.host()
        with self.assertLogs(self.app.logger, level="WARNING") as logs:
            socketio.server._handle_eio_disconnect(client2.eio_sid, "client disconnect")
            client2.connected.clear()
        self.assertEqual(self.reasons()[-1], "disconnect:client disconnect")
        self.assertEqual(logs.records[-1].levelname, "WARNING")

    def test_grace_expiry_and_disconnect_during_grace_and_logout(self):
        client, _started = self.host()
        clock = FakeClock()
        self.room().clock = clock
        socketio.server._handle_eio_disconnect(client.eio_sid, "transport close")
        client.connected.clear()
        self.assertEqual(self.reasons(), [], "網路斷線先進入寬限，還沒停播")
        clock.now += 21
        with self.app.app_context():
            self.assertTrue(self.app.extensions["broadcast_resume_expire"](self.room()))
        self.assertEqual(self.reasons(), ["grace_expired"])

        self.room().clock = time.monotonic
        client2, _ = self.host()
        self.http.post("/logout", data={"csrf_token": csrf_from(self.http, "/logout")})
        self.assertEqual(self.reasons()[-1], "logout")

    def test_keeps_only_the_last_twenty(self):
        for _ in range(23):
            client, started = self.host()
            client.emit("broadcast:stop", {"stream_id": started["state"]["stream_id"]}, namespace=NS, callback=True)
        self.assertEqual(len(self.room().stop_reasons), 20)


if __name__ == "__main__":
    unittest.main()
