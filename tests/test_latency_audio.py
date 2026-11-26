"""延遲測試加上聲音：latency:mark 可以帶 audio_sent_at（測試音送出的伺服器時間），轉發給觀眾；沒帶時與原本相同。"""

from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class LatencyAudioMarkTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.app = create_app({"TESTING": True, "SECRET_KEY": "latency-audio-test-only-key", "DATABASE_BACKEND": "sqlite",
                               "SQLITE_PATH": str(Path(temp.name) / "latency.sqlite3"), "POLL_CHANGE_DELAY": None,
                               "STALE_POLL_RETRY_DELAY": None})
        self.clients = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, http=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http or self.app.test_client())
        self.clients.append(client)
        return client

    def call(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def marks(self, client):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == "latency:mark"]

    def start_test(self):
        host = self.connect(login_user(self.app, "延遲主播"))
        started = self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(started["ok"], started)
        viewer = self.connect()
        self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        test = self.call(host, "latency:start", {"stream_id": started["state"]["stream_id"], "clock_error_ms": 1})
        self.assertTrue(test["ok"], test)
        viewer.get_received(NS)
        now = self.call(host, "latency:clock", {})["server_time"]
        return host, viewer, test["test_id"], now

    def test_audio_time_is_forwarded_only_when_given(self):
        host, viewer, test_id, now = self.start_test()
        self.assertEqual(self.call(host, "latency:mark", {"test_id": test_id, "seq": 1, "sent_at": now}), {"ok": True})
        first = self.marks(viewer)[-1]
        self.assertNotIn("audio_sent_at", first, "沒帶時與原本相同")
        reply = self.call(host, "latency:mark", {"test_id": test_id, "seq": 2, "sent_at": now + 1000, "audio_sent_at": now + 1003.5})
        self.assertEqual(reply, {"ok": True})
        second = self.marks(viewer)[-1]
        self.assertEqual(second["audio_sent_at"], now + 1003.5)
        self.assertEqual(second["seq"], 2)

    def test_bad_audio_time_is_rejected_and_not_forwarded(self):
        host, viewer, test_id, now = self.start_test()
        for value in ("soon", True, float("nan"), now + 3_600_000):
            with self.subTest(value=value):
                reply = self.call(host, "latency:mark", {"test_id": test_id, "seq": 1, "sent_at": now, "audio_sent_at": value})
                self.assertEqual(reply["code"], "INVALID_INPUT")
        self.assertEqual(self.marks(viewer), [])
        self.assertTrue(self.call(host, "latency:mark", {"test_id": test_id, "seq": 1, "sent_at": now})["ok"], "編號沒有被用掉")


if __name__ == "__main__":
    unittest.main()
