"""Step 02：使用獨立暫存 SQLite，絕不清空使用者的聊天紀錄。"""

from datetime import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, socketio
from chat import CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_SECONDS, RATE_LIMITED_MESSAGE, public_message
from database import StorageError
from tests.helpers import login_user


WEBRTC = "/webrtc"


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
        self.use_spacious_clock()

    def use_spacious_clock(self):
        # 一般測試每次讀時鐘都前進一整個限流視窗，連續送出不會被限流；限流測試另用手動時鐘。
        ticks = [0.0]

        def clock():
            ticks[0] += CHAT_RATE_WINDOW_SECONDS
            return ticks[0]
        self.app.extensions["chat_rate_limiter"].clock = clock

    def manual_clock(self, start=100.0):
        now = [start]
        self.app.extensions["chat_rate_limiter"].clock = lambda: now[0]
        return now

    def disconnect_clients(self):
        for client in self.clients:
            for namespace in ("/chat", WEBRTC):
                if client.is_connected(namespace):
                    client.disconnect(namespace=namespace)

    def connect(self, username="小林"):
        http_client = login_user(self.app, username=username)
        client = socketio.test_client(self.app, namespace="/chat", flask_test_client=http_client)
        self.assertTrue(client.is_connected("/chat"))
        self.clients.append(client)
        return client

    def connect_guest(self, namespace="/chat"):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=self.app.test_client())
        self.assertTrue(client.is_connected(namespace))
        self.clients.append(client)
        return client

    def danmaku(self, client):
        return [event["args"][0] for event in client.get_received(WEBRTC) if event["name"] == "danmaku:show"]

    def history(self, client):
        events = client.get_received("/chat")
        histories = [event["args"][0]["messages"] for event in events if event["name"] == "chat:history"]
        self.assertEqual(len(histories), 1)
        return histories[0]

    def send(self, client, nickname="小林", content="你好"):
        return client.emit("chat:send", {"nickname": nickname, "content": content}, namespace="/chat", callback=True)

    def stored(self):
        """資料庫裡的訊息轉成廣播格式（拿掉 user_id、附上徽章代號與名字顏色），用來和收到的訊息比對。"""
        with self.app.app_context():
            return [public_message(item) for item in self.app.extensions["chat_store"].recent_messages()]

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
        self.assertEqual(self.stored(), [message])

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

    # ===== 訪客唯讀 =====
    def test_guest_reads_history_and_live_messages_but_cannot_send(self):
        member = self.connect()
        self.history(member)
        earlier = self.send(member, content="訪客進來前的訊息")["message"]
        guest = self.connect_guest()
        self.assertEqual(self.history(guest), [earlier])
        live = self.send(member, content="即時訊息")["message"]
        self.assertEqual(guest.get_received("/chat"), [{"name": "chat:message", "args": [live], "namespace": "/chat"}])
        member.get_received("/chat")
        result = guest.emit("chat:send", {"content": "訪客想發言"}, namespace="/chat", callback=True)
        self.assertEqual(result["code"], "AUTH_REQUIRED")
        self.assertEqual(member.get_received("/chat"), [])
        self.assertEqual(guest.get_received("/chat"), [])
        self.assertEqual(self.stored(), [earlier, live])

    def test_guest_history_storage_failure_rejects_connection(self):
        with patch.object(self.app.extensions["chat_store"], "recent_messages", side_effect=StorageError("test")):
            with self.assertLogs(self.app.logger, level="ERROR"):
                client = socketio.test_client(self.app, namespace="/chat", flask_test_client=self.app.test_client())
        self.assertFalse(client.is_connected("/chat"))

    # ===== 彈幕 =====
    def test_saved_message_becomes_danmaku_for_media_pages_including_guests(self):
        sender = self.connect(username="彈幕帳號")
        self.history(sender)
        guest_viewer = self.connect_guest(WEBRTC)
        guest_viewer.get_received(WEBRTC)
        message = self.send(sender, content='<b>彈幕</b>\n第二行')["message"]
        # 只送顯示需要的欄位；內容原樣轉送，由前端以 textContent 顯示。
        self.assertEqual(self.danmaku(guest_viewer), [{
            "id": message["id"], "nickname": "彈幕帳號", "content": '<b>彈幕</b>\n第二行',
        }])

    def test_rejected_or_failed_messages_do_not_become_danmaku(self):
        sender = self.connect()
        self.history(sender)
        viewer = self.connect_guest(WEBRTC)
        viewer.get_received(WEBRTC)
        self.assertFalse(self.send(sender, content=" ")["ok"])
        guest = self.connect_guest()
        self.assertFalse(guest.emit("chat:send", {"content": "訪客"}, namespace="/chat", callback=True)["ok"])
        with patch.object(self.app.extensions["chat_store"], "save_message", side_effect=StorageError("test error")):
            with self.assertLogs(self.app.logger, level="ERROR"):
                self.assertFalse(self.send(sender)["ok"])
        self.assertEqual(self.danmaku(viewer), [])

    # ===== 發言限流 =====
    def test_rate_limit_allows_three_messages_per_five_seconds_per_account(self):
        self.assertEqual((CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_SECONDS), (3, 5.0))
        sender, observer = self.connect(), self.connect(username="旁觀者")
        self.history(sender)
        self.history(observer)
        viewer = self.connect_guest(WEBRTC)
        viewer.get_received(WEBRTC)
        now = self.manual_clock()
        # 0、1、4.9 秒通過；4.95 秒是 5 秒內第 4 則。5 秒時第一則已滿 5 秒，可再送一則。
        expected = [(0.0, True), (1.0, True), (4.9, True), (4.95, False), (5.0, True), (5.5, False), (6.0, True)]
        accepted = []
        for offset, allowed in expected:
            with self.subTest(offset=offset):
                now[0] = 100.0 + offset
                result = self.send(sender, content=f"第 {offset} 秒")
                self.assertEqual(result["ok"], allowed, result)
                if allowed:
                    accepted.append(result["message"])
                else:
                    self.assertEqual(result["code"], "RATE_LIMITED")
                    self.assertEqual(result["error"], RATE_LIMITED_MESSAGE)
        # 被擋下的訊息不存檔、不廣播，也不產生彈幕。
        self.assertEqual(self.stored(), accepted)
        broadcast = [event["args"][0] for event in observer.get_received("/chat") if event["name"] == "chat:message"]
        self.assertEqual(broadcast, accepted)
        self.assertEqual([item["id"] for item in self.danmaku(viewer)], [message["id"] for message in accepted])

    def test_rate_limit_is_per_account_across_tabs_and_reconnects(self):
        first_tab = self.connect(username="同一帳號")
        second_tab = self.connect(username="同一帳號")
        other = self.connect(username="另一帳號")
        for client in (first_tab, second_tab, other):
            self.history(client)
        self.manual_clock()
        self.assertTrue(self.send(first_tab, content="一")["ok"])
        self.assertTrue(self.send(second_tab, content="二")["ok"])
        self.assertTrue(self.send(first_tab, content="三")["ok"])
        # 換分頁或重新連線都算同一帳號的額度。
        self.assertEqual(self.send(second_tab, content="四")["code"], "RATE_LIMITED")
        reconnected = self.connect(username="同一帳號")
        self.history(reconnected)
        self.assertEqual(self.send(reconnected, content="五")["code"], "RATE_LIMITED")
        # 另一個帳號有自己的額度。
        self.assertTrue(all(self.send(other, content=f"他 {index}")["ok"] for index in range(CHAT_RATE_LIMIT)))
        self.assertEqual(len(self.app.extensions["chat_store"].recent_messages()), 6)

    def test_invalid_or_failed_messages_do_not_use_rate_limit(self):
        sender = self.connect()
        self.history(sender)
        self.manual_clock()
        for _ in range(5):
            self.assertFalse(self.send(sender, content=" ")["ok"])
        with patch.object(self.app.extensions["chat_store"], "save_message", side_effect=StorageError("test error")):
            with self.assertLogs(self.app.logger, level="ERROR"):
                for _ in range(5):
                    self.assertFalse(self.send(sender)["ok"])
        # 格式錯誤與儲存失敗都不占名額，同一秒內仍可成功送出 3 則。
        self.assertEqual([self.send(sender, content=f"第 {index} 則")["ok"] for index in range(4)],
                         [True, True, True, False])


if __name__ == "__main__":
    unittest.main()
