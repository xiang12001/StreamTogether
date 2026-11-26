"""「主播自己停播」的修正（#22 後續）：恢復成功的 ACK 因為又斷線而沒送到時，主播頁手上仍是舊的 resume_token。

伺服器接受「上一次恢復前的 token」一次；再舊的、或已經用過的舊 token 一律拒絕。網路中斷以 _handle_eio_disconnect 模擬。
"""

from contextlib import nullcontext
from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class LostAckResumeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.app = create_app({"TESTING": True, "SECRET_KEY": "lost-ack-test-only-key", "DATABASE_BACKEND": "sqlite",
                               "SQLITE_PATH": str(Path(temp.name) / "resume.sqlite3"), "WEBRTC_STUN_URLS": "",
                               "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
                               "BROADCAST_RESUME_GRACE_SECONDS": "20"})
        self.http = login_user(self.app, "恢復主播乙")
        self.clients = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        room = self.app.extensions["webrtc_room"]
        room.clock = FakeClock()
        room.clock.advance(10_000)
        with self.app.app_context(), nullcontext():
            self.app.extensions["broadcast_resume_expire"](room)
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=self.http)
        self.clients.append(client)
        return client

    def call(self, client, event, data):
        result = client.emit(event, data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def drop(self, client):
        socketio.server._handle_eio_disconnect(client.eio_sid, "transport close")
        client.connected.clear()

    def resume(self, client, stream_id, token):
        return self.call(client, "broadcast:resume", {"stream_id": stream_id, "resume_token": token, "active_connection_ids": []})

    def test_previous_token_is_accepted_once_after_a_lost_ack(self):
        host = self.connect()
        started = self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(started["ok"], started)
        stream_id, first = started["state"]["stream_id"], started["resume_token"]
        room = self.app.extensions["webrtc_room"]
        room.clock = FakeClock()

        # 第一次斷線 → 重新連上並恢復成功（伺服器換了新 token），但 ACK 還沒到主播頁就又斷線。
        self.drop(host)
        second_socket = self.connect()
        lost = self.resume(second_socket, stream_id, first)
        self.assertTrue(lost["ok"], lost)
        self.assertNotEqual(lost["resume_token"], first)
        self.drop(second_socket)
        self.assertIsNotNone(room.reconnecting, "又斷線時重新進入寬限，同一場")

        # 主播頁只拿到舊的 token：接受一次，同一場繼續，並發新的 token。
        third_socket = self.connect()
        again = self.resume(third_socket, stream_id, first)
        self.assertTrue(again["ok"], again)
        self.assertEqual(again["state"]["stream_id"], stream_id)
        self.assertTrue(again["state"]["live"])
        self.assertIsNone(room.reconnecting)

        # 用過的舊 token 不能再用；ACK 有送到的新 token 才有效。
        self.drop(third_socket)
        fourth_socket = self.connect()
        self.assertEqual(self.resume(fourth_socket, stream_id, first)["code"], "RESUME_REJECTED")
        self.assertEqual(self.resume(fourth_socket, stream_id, lost["resume_token"])["code"], "RESUME_REJECTED",
                         "再舊一代的 token 也不行")
        ok = self.resume(fourth_socket, stream_id, again["resume_token"])
        self.assertTrue(ok["ok"], ok)

    def test_previous_token_cannot_take_over_a_connected_host(self):
        host = self.connect()
        started = self.call(host, "broadcast:start", MEDIA)
        stream_id, first = started["state"]["stream_id"], started["resume_token"]
        self.drop(host)
        resumed_socket = self.connect()
        self.assertTrue(self.resume(resumed_socket, stream_id, first)["ok"])
        # 恢復後的連線還在線上（沒有寬限）：別的連線拿舊 token 不能接手。
        intruder = self.connect()
        self.assertEqual(self.resume(intruder, stream_id, first)["code"], "RESUME_REJECTED")

    def test_stop_forgets_the_previous_token(self):
        host = self.connect()
        started = self.call(host, "broadcast:start", MEDIA)
        stream_id, first = started["state"]["stream_id"], started["resume_token"]
        self.drop(host)
        second_socket = self.connect()
        self.assertTrue(self.resume(second_socket, stream_id, first)["ok"])
        room = self.app.extensions["webrtc_room"]
        self.assertIsNotNone(room.previous_resume_token)
        self.assertTrue(self.call(second_socket, "broadcast:stop", {"stream_id": stream_id})["ok"])
        self.assertIsNone(room.previous_resume_token)
        self.assertIsNone(room.resume_token)


if __name__ == "__main__":
    unittest.main()
