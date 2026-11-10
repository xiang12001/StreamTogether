"""帳號與既有聊天室／影音訊號整合；不開啟任何攝影機或麥克風。"""

import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, socketio
from database import StorageError
from tests.helpers import csrf_from, login_user


class AccountIntegrationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "integration-test-only-dummy-key",
            "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(Path(folder.name) / "test.sqlite3"),
        })
        self.sockets = []
        self.addCleanup(self.disconnect_all)

    def disconnect_all(self):
        for client, namespace in self.sockets:
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def connect(self, namespace, http=None):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http)
        self.sockets.append((client, namespace))
        return client

    def send(self, client, event, data=None, namespace="/webrtc"):
        return client.emit(event, data, namespace=namespace, callback=True)

    def start(self, host):
        return self.send(host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})

    def token(self, http):
        with http.session_transaction() as state:
            return hashlib.sha256(state["login_token"].encode()).hexdigest()

    def logout(self, http):
        return http.post("/logout", data={"csrf_token": csrf_from(http, "/logout")})

    def test_guest_can_watch_and_read_chat_but_cannot_open_private_pages_or_send(self):
        http = self.app.test_client()
        for path in ("/broadcast", "/chat"):
            response = http.get(path)
            self.assertEqual(response.status_code, 302)
            self.assertIn("/login?", response.location)
        watch = http.get("/watch")
        self.assertEqual(watch.status_code, 200)
        page = watch.get_data(as_text=True)
        # 訪客看得到聊天紀錄區與登入連結，但沒有發言表單。
        self.assertIn('id="messages"', page)
        self.assertIn("登入發言", page)
        self.assertNotIn('id="chat-form"', page)
        chat = self.connect("/chat", http)
        self.assertTrue(chat.is_connected("/chat"))
        self.assertEqual([event["name"] for event in chat.get_received("/chat")], ["chat:history"])
        self.assertEqual(self.send(chat, "chat:send", {"content": "訪客"}, "/chat")["code"], "AUTH_REQUIRED")
        self.assertEqual(self.app.extensions["db_store"].recent_messages(), [])
        viewer = self.connect("/webrtc", http)
        self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        result = self.start(viewer)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "AUTH_REQUIRED")

    def test_authenticated_pages_keep_original_media_and_chat_controls(self):
        http = login_user(self.app)
        for path, expected in (("/broadcast", 'id="local-video"'),
                               ("/watch", 'id="chat-form"'), ("/chat", 'id="chat-form"')):
            page = http.get(path)
            self.assertEqual(page.status_code, 200)
            self.assertIn(expected, page.get_data(as_text=True))
        self.assertNotIn('id="nickname"', http.get("/chat").get_data(as_text=True))

    def test_logout_stops_live_stream_and_disconnects_matching_chat(self):
        http = login_user(self.app)
        host, chat = self.connect("/webrtc", http), self.connect("/chat", http)
        guest = self.connect("/webrtc")
        self.send(guest, "viewer:join")
        self.assertTrue(self.start(host)["ok"])
        guest.get_received("/webrtc")
        self.assertEqual(self.logout(http).status_code, 302)
        self.assertFalse(chat.is_connected("/chat"))
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])
        self.assertEqual(self.app.extensions["webrtc_room"].pairs, {})
        states = [e["args"][0] for e in guest.get_received("/webrtc") if e["name"] == "stream:state"]
        self.assertTrue(states)
        self.assertFalse(states[-1]["live"])
        # 此 socket 仍持有登入時的 session 副本；資料庫撤銷使它不能重新開播。
        self.assertEqual(self.start(host)["code"], "AUTH_REQUIRED")
        self.assertTrue(self.send(guest, "viewer:join")["ok"])

    def test_logging_out_other_browser_session_does_not_stop_current_broadcaster(self):
        first, second = login_user(self.app), login_user(self.app)
        host = self.connect("/webrtc", first)
        chat = self.connect("/chat", first)
        self.assertTrue(self.start(host)["ok"])
        self.assertEqual(self.logout(second).status_code, 302)
        self.assertTrue(self.app.extensions["webrtc_room"].state()["live"])
        self.assertTrue(chat.is_connected("/chat"))
        self.assertTrue(self.send(chat, "chat:send", {"content": "仍可聊天"}, "/chat")["ok"])

    def test_invalid_server_session_token_cannot_authorize_page_or_socket(self):
        http = login_user(self.app)
        with http.session_transaction() as state:
            state["login_token"] = "made-up-session-token"
        self.assertEqual(http.get("/broadcast").status_code, 302)
        # 無效 token 等同訪客：可唯讀連線，但不能發言或開播。
        chat = self.connect("/chat", http)
        self.assertTrue(chat.is_connected("/chat"))
        self.assertEqual(self.send(chat, "chat:send", {"content": "冒用"}, "/chat")["code"], "AUTH_REQUIRED")
        self.assertEqual(self.app.extensions["db_store"].recent_messages(), [])
        self.assertFalse(self.start(self.connect("/webrtc", http))["ok"])

    def test_revoked_token_between_message_validation_and_insert_does_not_save(self):
        http = login_user(self.app)
        chat = self.connect("/chat", http)
        chat.get_received("/chat")
        store = self.app.extensions["db_store"]
        token_hash = self.token(http)
        save = store.save_message

        def revoke_then_save(token, content):
            store.revoke_login_session(token_hash)
            return save(token, content)

        with patch.object(store, "save_message", side_effect=revoke_then_save):
            result = self.send(chat, "chat:send", {"content": "不可儲存"}, "/chat")
        self.assertEqual(result["code"], "AUTH_REQUIRED")
        self.assertEqual(store.recent_messages(), [])
        self.assertEqual(chat.get_received("/chat"), [])

    def test_revoked_socket_copy_cannot_update_media_or_relay_offer(self):
        http = login_user(self.app)
        host = self.connect("/webrtc", http)
        viewer = self.connect("/webrtc")
        self.send(viewer, "viewer:join")
        state = self.start(host)["state"]
        pair = self.app.extensions["webrtc_room"].pairs.copy()
        viewer_id, connection_id = next(iter(pair.items()))
        self.app.extensions["db_store"].revoke_login_session(self.token(http))
        result = self.send(host, "webrtc:offer", {
            "target_id": viewer_id, "stream_id": state["stream_id"], "connection_id": connection_id,
            "description": {"type": "offer", "sdp": "v=0"},
        })
        self.assertEqual(result["code"], "AUTH_REQUIRED")
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])
        self.assertFalse(self.send(host, "broadcast:media", {
            "stream_id": state["stream_id"], "camera_enabled": False, "mic_enabled": False,
        })["ok"])

    def test_auth_storage_failure_does_not_allow_publishing(self):
        http = login_user(self.app)
        host = self.connect("/webrtc", http)
        with patch.object(self.app.extensions["db_store"], "resolve_login_session", side_effect=StorageError("test")):
            with self.assertLogs(self.app.logger, level="ERROR"):
                result = self.start(host)
        self.assertFalse(result["ok"])
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])


if __name__ == "__main__":
    unittest.main()
