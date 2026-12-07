"""退路（docs/MULTIROOM-MYSQL.md 第 6 節）：遷移過的資料庫把 MULTIROOM_ENABLED 改回 0，網站直接以單房間運作，
不必還原資料庫；之後再開多房間也不必 reconcile。換回舊版程式期間的寫入，SQLite 由 trigger 補頻道，
MySQL 由 deploy.migrate_multiroom --reconcile 補。

預設用暫存 SQLite；CI 的 MySQL job 以 STREAMTOGETHER_TEST_ROOM_BACKEND=mysql 在真的 MySQL 上再跑一次。
"""

from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
from tests.helpers import login_user
from tests.room_db import RoomDatabase


NS = "/webrtc"
CHAT = "/chat"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
BASE = {"TESTING": True, "SECRET_KEY": "rollback-test-only-dummy-key", "WEBRTC_STUN_URLS": "",
        "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}


class FlagRollbackTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = RoomDatabase(self, Path(self.temp.name))
        self.config = self.db.migrated_config(BASE, pages=True)
        self.clients = []
        self.addCleanup(self.disconnect_all)

    def disconnect_all(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)
        self.clients.clear()

    def connect(self, app, http, namespace=NS, channel=None):
        client = socketio.test_client(app, namespace=namespace, flask_test_client=http,
                                     auth={"channel": channel} if channel else None)
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    @staticmethod
    def call(client, event, data=None, namespace=NS):
        return client.emit(event, data, namespace=namespace, callback=True)

    def user_id(self, name):
        return self.db.rows("SELECT id FROM users WHERE username_key = ?", (name.casefold(),))[0][0]

    def channel_of(self, name):
        return self.db.rows("SELECT id FROM channels WHERE owner_user_id = ?", (self.user_id(name),))[0][0]

    def test_flag_off_runs_single_room_on_the_migrated_database_and_flag_on_needs_no_reconcile(self):
        # 多房間期間：主播在自己的頻道開播、聊天、開投票（投票沒結束就改回單房間）。
        multi = create_app({**self.config, "MULTIROOM_ENABLED": True})
        host_http = login_user(multi, "回滾主播")
        slug = host_http.get("/api/channel/me").get_json()["slug"]
        host = self.connect(multi, host_http, channel=slug)
        self.assertTrue(self.call(host, "broadcast:start", MEDIA)["ok"])
        room_chat = self.connect(multi, host_http, CHAT, channel=slug)
        self.assertTrue(self.call(room_chat, "chat:send", {"content": "多房間期間的留言"}, CHAT)["ok"])
        self.assertTrue(self.call(host, "poll:create", {"question": "沒結束的題目", "options": ["是", "否"]})["ok"])
        self.disconnect_all()

        # 改回單房間：同一個資料庫，不還原、不 reconcile。
        single = create_app({**self.config, "MULTIROOM_ENABLED": False})
        self.assertFalse(single.config["CHANNEL_PAGES_ENABLED"])
        host_http = login_user(single, "回滾主播")
        viewer_http = login_user(single, "回滾新觀眾")  # 單房間期間新註冊
        host = self.connect(single, host_http)
        started = self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(started["ok"], started)
        self.assertTrue(single.test_client().get("/api/live").get_json()["live"])
        self.assertEqual(single.test_client().get("/watch").status_code, 200)
        self.assertEqual(single.test_client().get("/api/channels").status_code, 404, "頻道頁在單房間不開放")
        viewer = self.connect(single, viewer_http)
        self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        chat = self.connect(single, viewer_http, CHAT)
        history = [item for item in chat.get_received(CHAT) if item["name"] == "chat:history"][0]["args"][0]
        self.assertIn("多房間期間的留言", [message["content"] for message in history["messages"]],
                      "單房間顯示全站最新留言")
        self.assertTrue(self.call(chat, "chat:send", {"content": "單房間留言"}, CHAT)["ok"])
        self.assertTrue(self.call(viewer, "gift:send", {"gift": "rose"})["ok"])
        poll = self.call(host, "poll:create", {"question": "單房間題目", "options": ["A", "B"]})
        self.assertTrue(poll["ok"], poll)
        self.assertTrue(self.call(viewer, "poll:vote", {"poll_id": poll["poll_id"], "option_id": 1})["ok"])
        self.assertTrue(self.call(host, "poll:close", {"poll_id": poll["poll_id"]})["ok"])
        self.assertTrue(self.call(viewer, "points:claim")["ok"])
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": started["state"]["stream_id"]})["ok"])
        self.disconnect_all()

        # 單房間的寫入仍帶頻道：新帳號有頻道、聊天歸 legacy、禮物與投票歸主播的頻道。
        host_channel = self.channel_of("回滾主播")
        self.assertEqual(len(self.db.rows("SELECT id FROM channels WHERE owner_user_id = ?",
                                          (self.user_id("回滾新觀眾"),))), 1)
        self.assertEqual(self.db.rows("SELECT channel_id FROM messages WHERE content = ?", ("單房間留言",)), [(1,)])
        self.assertEqual(self.db.rows("SELECT DISTINCT channel_id FROM gift_transactions"), [(host_channel,)])
        self.assertEqual(self.db.rows("SELECT channel_id FROM polls WHERE question = ?", ("單房間題目",)),
                         [(host_channel,)])
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM polls WHERE closed_at IS NULL")[0][0], 0,
                         "單房間啟動時結束多房間留下的題目")
        self.assertEqual(self.db.foreign_key_problems(), [])

        # 再開多房間：不必 reconcile；新帳號的頻道出現在目錄，單房間期間的聊天留在 legacy。
        again = create_app({**self.config, "MULTIROOM_ENABLED": True})
        self.assertTrue(again.config["CHANNEL_PAGES_ENABLED"])
        listed = again.test_client().get("/api/channels?view=all").get_json()
        self.assertIn("回滾新觀眾", [item["host_name"] for item in listed["items"]])
        room_chat = self.connect(again, login_user(again, "回滾主播"), CHAT, channel=slug)
        history = [item for item in room_chat.get_received(CHAT) if item["name"] == "chat:history"][0]["args"][0]
        contents = [message["content"] for message in history["messages"]]
        self.assertIn("多房間期間的留言", contents)
        self.assertNotIn("單房間留言", contents)
        self.assertEqual(self.db.rows("SELECT COUNT(*) FROM channel_active_polls")[0][0], 0, "啟動時清掉已結束題目的對應")

    def test_writes_from_an_older_release_get_channels_before_multiroom_starts_again(self):
        store = self.db.store()
        host = store.create_user("舊版主播", "舊版主播", "dummy-test-only-hash")
        viewer = store.create_user("舊版觀眾", "舊版觀眾", "dummy-test-only-hash")
        # 舊版程式不知道 channel_id：新帳號與禮物都沒有頻道資訊。
        self.db.execute_as_app("INSERT INTO users (username, username_key, password_hash, created_at) "
                               "VALUES ('舊版新帳號', '舊版新帳號', 'dummy-test-only-hash', '2026-12-08T00:00:00.000+00:00')")
        self.db.execute_as_app("INSERT INTO gift_transactions (stream_id, sender_id, receiver_id, gift_code, price, "
                               "balance_after, created_at) VALUES ('old-release', ?, ?, 'rose', 10, 990, "
                               "'2026-12-08T00:00:00.000+00:00')", (viewer["id"], host["id"]))
        multiroom = {**self.config, "MULTIROOM_ENABLED": True}
        if self.db.backend == "mysql":
            with self.assertRaisesRegex(RuntimeError, "reconcile"):
                create_app(multiroom)
            from deploy import migrate_multiroom
            report = migrate_multiroom.check(self.db.settings)
            result = migrate_multiroom.reconcile(self.db.settings, plan=report["plan"],
                                                 confirm_database=self.db.database)
            self.assertEqual((result["channels_created"], result["gift_rows_filled"]), (1, 1))
        # SQLite 由 channels_v1 的 trigger 直接補上；MySQL 由 reconcile 補上。
        create_app(multiroom)
        self.assertEqual(len(self.db.rows("SELECT id FROM channels WHERE owner_user_id = ?",
                                          (self.user_id("舊版新帳號"),))), 1)
        self.assertEqual(self.db.rows("SELECT channel_id FROM gift_transactions WHERE stream_id = 'old-release'"),
                         [(self.channel_of("舊版主播"),)])


if __name__ == "__main__":
    unittest.main()
