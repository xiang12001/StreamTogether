"""Step 02：使用獨立暫存 SQLite，絕不清空使用者的聊天紀錄。"""

from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, socketio
from database import StorageError
from tests.helpers import login_user


class ChatTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config = {
            "TESTING": True, "SECRET_KEY": "chat-test-dummy-key",
            "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "chat.sqlite3"),
        }
        self.app = create_app(self.config)
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected("/chat"):
                client.disconnect(namespace="/chat")

    def connect(self, username="小林"):
        http_client = login_user(self.app, username=username)
        client = socketio.test_client(self.app, namespace="/chat", flask_test_client=http_client)
        self.assertTrue(client.is_connected("/chat"))
        self.clients.append(client)
        return client

    def history(self, client):
        events = client.get_received("/chat")
        histories = [event["args"][0]["messages"] for event in events if event["name"] == "chat:history"]
        self.assertEqual(len(histories), 1)
        return histories[0]

    def send(self, client, nickname="小林", content="你好"):
        return client.emit("chat:send", {"nickname": nickname, "content": content}, namespace="/chat", callback=True)

    def test_chat_page_and_local_assets_are_available(self):
        client = login_user(self.app, username="小林")
        page = client.get("/chat")
        self.assertEqual(page.status_code, 200)
        self.assertIn('id="chat-form"', page.get_data(as_text=True))
        for path in ("/static/js/chat.js", "/static/css/chat.css", "/static/vendor/socket.io-4.8.4.min.js"):
            with self.subTest(path=path):
                response = client.get(path)
                self.addCleanup(response.close)
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.data)

    def test_new_client_receives_empty_history(self):
        self.assertEqual(self.history(self.connect()), [])

    def test_two_clients_receive_the_same_saved_message(self):
        first, second = self.connect(), self.connect()
        self.history(first)
        self.history(second)
        result = self.send(first, nickname="  小林  ", content="  大家好  ")
        self.assertTrue(result["ok"])
        message = result["message"]
        self.assertEqual(message["nickname"], "小林")
        self.assertEqual(message["content"], "大家好")
        self.assertIsNotNone(datetime.fromisoformat(message["created_at"]).tzinfo)
        for client in (first, second):
            self.assertEqual(client.get_received("/chat"), [{"name": "chat:message", "args": [message], "namespace": "/chat"}])
        self.assertEqual(self.app.extensions["chat_store"].recent_messages(), [message])

    def test_invalid_payloads_are_not_saved_or_broadcast(self):
        sender, observer = self.connect(), self.connect()
        self.history(sender)
        self.history(observer)
        invalid = [
            None, [], "文字", {}, {"nickname": "小林"},
            {"nickname": "小林", "content": 1},
            {"nickname": "小林", "content": " \t\r\n\u3000"},
            {"nickname": "小林", "content": "中" * 201},
            {"nickname": "小林", "content": "\x00test"},
            {"nickname": "小林", "content": "\ud800"},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)):
                result = sender.emit("chat:send", payload, namespace="/chat", callback=True)
                self.assertFalse(result["ok"])
                self.assertTrue(result["error"])
                self.assertEqual(sender.get_received("/chat"), [])
                self.assertEqual(observer.get_received("/chat"), [])
        self.assertEqual(self.app.extensions["chat_store"].recent_messages(), [])

    def test_client_cannot_spoof_account_name_and_content_only_payload_is_supported(self):
        client = self.connect(username="真正帳號")
        self.history(client)
        for nickname in ("另一個帳號", None, 1, [], "林" * 31, "<b>冒用</b>"):
            with self.subTest(nickname=nickname):
                result = self.send(client, nickname=nickname, content="名稱由帳號決定")
                self.assertTrue(result["ok"])
                self.assertEqual(result["message"]["nickname"], "真正帳號")
        result = client.emit("chat:send", {"content": "只有內容"}, namespace="/chat", callback=True)
        self.assertTrue(result["ok"])
        self.assertEqual(result["message"]["nickname"], "真正帳號")

    def test_200_unicode_characters_are_accepted_and_201_rejected(self):
        client = self.connect()
        self.history(client)
        content = "中😀" * 100
        self.assertEqual(len(content), 200)
        result = self.send(client, nickname="😀" * 30, content=content)
        self.assertTrue(result["ok"])
        self.assertEqual(result["message"]["content"], content)
        self.assertFalse(self.send(client, content=content + "中")["ok"])
        self.assertEqual(len(self.app.extensions["chat_store"].recent_messages()), 1)

    def test_html_is_preserved_as_text_and_sql_is_not_executed(self):
        client = self.connect()
        self.history(client)
        nickname = "<b>小林</b>"
        content = '<img src=x onerror="alert(1)">'
        self.assertTrue(self.send(client, nickname=nickname, content=content)["ok"])
        self.assertTrue(self.send(client, content="'); DROP TABLE messages;--")["ok"])
        self.assertTrue(self.send(client, content="資料表仍正常")["ok"])
        history = self.history(self.connect())
        self.assertEqual(history[0]["nickname"], "小林")
        self.assertEqual(history[0]["content"], content)
        self.assertEqual(history[-1]["content"], "資料表仍正常")

    def test_history_returns_only_latest_50_in_chronological_order(self):
        client = self.connect()
        self.history(client)
        sent = []
        for index in range(55):
            result = self.send(client, content=f"第 {index + 1} 則")
            self.assertTrue(result["ok"])
            sent.append(result["message"])
        history = self.history(self.connect())
        self.assertEqual(history, sent[-50:])
        self.assertEqual(history[0]["content"], "第 6 則")

    def test_history_is_only_sent_to_the_joining_client(self):
        existing = self.connect()
        self.history(existing)
        self.send(existing)
        existing.get_received("/chat")
        self.assertEqual(len(self.history(self.connect())), 1)
        self.assertEqual(existing.get_received("/chat"), [])

    def test_messages_survive_application_restart(self):
        client = self.connect()
        self.history(client)
        message = self.send(client)["message"]
        self.disconnect_clients()
        self.app = create_app(self.config)
        self.assertEqual(self.history(self.connect()), [message])

    def test_reconnected_client_receives_missed_messages(self):
        first, second = self.connect(), self.connect()
        self.history(first)
        self.history(second)
        first.disconnect(namespace="/chat")
        missed = self.send(second, content="離線期間的訊息")["message"]
        self.assertEqual(self.history(self.connect()), [missed])

    def test_storage_failure_is_not_reported_as_success_or_broadcast(self):
        client = self.connect()
        self.history(client)
        with patch.object(self.app.extensions["chat_store"], "save_message", side_effect=StorageError("test error")):
            with self.assertLogs(self.app.logger, level="ERROR"):
                result = self.send(client)
        self.assertFalse(result["ok"])
        self.assertEqual(client.get_received("/chat"), [])
        self.assertEqual(self.app.extensions["chat_store"].recent_messages(), [])


if __name__ == "__main__":
    unittest.main()
