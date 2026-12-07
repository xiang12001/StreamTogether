"""多房間的補充隔離測試（docs/MULTIROOM-MYSQL.md 2.2 的缺口）：壓力測試控制台、頁面通知、3D 禮物。

頁面通知（notify.js）與 3D 禮物（gift-3d.js）只在前端，分別由連麥申請、點歌、gift:show 等房內事件觸發；
這裡確認這些事件只送到自己的頻道。資料庫預設暫存 SQLite；CI 的 MySQL job 改用真的 MySQL（tests/room_db.py）。
"""

import tempfile
import time
import unittest

from app import create_app, socketio
from rooms import using_room
from tests.helpers import login_user
from tests.room_db import RoomDatabase


NS = "/webrtc"
CHAT = "/chat"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
HOSTS = ("缺口主播甲", "缺口主播乙")
VIEWERS = ("缺口觀眾甲", "缺口觀眾乙")


class MultiroomGapTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = RoomDatabase(self, self.temp.name)
        config = self.db.migrated_config({
            "TESTING": True, "SECRET_KEY": "multiroom-gaps-test-only-dummy-key", "WEBRTC_STUN_URLS": "",
            "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None, "CROWD_STRESS_ENABLED": "1",
            "CROWD_TICK_SECONDS": None, "COHOST_ENABLED": "1", "DEFAULT_CHANNEL_SLUG": None})
        self.app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.http = [login_user(self.app, name) for name in HOSTS + VIEWERS]
        self.slugs = [self.http[index].get("/api/channel/me").get_json()["slug"] for index in range(2)]
        self.clients = []
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)
        # 主播斷線（停播）時，沒唱到的歌在背景退點；等它寫完再刪暫存資料庫（同 test_songs）。
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and any(
                context.extensions["songs"].pending_refunds for context in self.registry.snapshot()):
            time.sleep(0.02)
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect(self, room, user=None, namespace=NS):
        http = self.http[user] if user is not None else self.app.test_client()
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http,
                                     auth={"channel": self.slugs[room]})
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    def call(self, client, event, data=None, namespace=NS):
        result = client.emit(event, {} if data is None else data, namespace=namespace, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    @staticmethod
    def names(client, namespace=NS):
        return [item["name"] for item in client.get_received(namespace)]

    def live(self):
        """兩位主播同時開播；各自的頻道各有一位登入觀眾。"""
        self.hosts = [self.connect(room, room) for room in range(2)]
        self.states = [self.call(host, "broadcast:start", MEDIA)["state"] for host in self.hosts]
        self.viewers = [self.connect(room, room + 2) for room in range(2)]
        for viewer in self.viewers:
            self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        for client, namespace in self.clients:
            client.get_received(namespace)

    def test_stress_console_and_simulated_viewers_stay_in_their_channel(self):
        self.live()
        for room, host in enumerate(self.hosts):
            self.assertTrue(self.call(host, "crowd:state", {"stream_id": self.states[room]["stream_id"], "enabled": True})["ok"])
        host_a, host_b = self.http[0], self.http[1]
        self.assertEqual(host_a.get("/stress/crowd?channel=" + self.slugs[0]).status_code, 200)
        self.assertEqual(host_a.get("/stress/crowd?channel=" + self.slugs[1]).status_code, 403, "別人的頻道")
        self.assertEqual(host_b.get("/stress/crowd?channel=" + self.slugs[1]).status_code, 200)
        self.assertEqual(host_a.get("/stress/crowd").status_code, 400, "沒有預設頻道時必須指定頻道")
        self.assertIn("channel=" + self.slugs[0], host_a.get("/broadcast?channel=" + self.slugs[0]).get_data(as_text=True),
                      "主播後台的控制台連結帶自己的頻道")
        refused = host_b.post("/api/crowd/sim-token?channel=" + self.slugs[0], json={})
        self.assertEqual((refused.status_code, refused.get_json()["code"]), (403, "HOST_REQUIRED"))
        token = host_a.post("/api/crowd/sim-token?channel=" + self.slugs[0], json={}).get_json()["token"]
        elsewhere = self.connect(1)
        self.assertEqual(self.call(elsewhere, "crowd:sim_join", {"token": token})["code"], "SIM_TOKEN_INVALID",
                         "憑證只屬於發出它的頻道")
        simulated = self.connect(0)
        joined = self.call(simulated, "crowd:sim_join", {"token": token})
        self.assertEqual((joined["ok"], joined["sims"]), (True, 1))
        contexts = [self.registry.contexts[slug] for slug in self.slugs]
        self.assertEqual([len(context.extensions["crowd"].sims) for context in contexts], [1, 0])
        for client, namespace in self.clients:
            client.get_received(namespace)
        stats = []
        for context in contexts:
            with self.app.app_context(), using_room(context):
                stats.append(self.app.extensions["crowd_tick"]())
        self.assertEqual([item["sim"] for item in stats], [1, 0])
        self.assertIn("crowd:stats", self.names(self.viewers[0]))
        received_b = self.names(self.viewers[1])
        self.assertEqual(received_b.count("crowd:stats"), 1, "頻道乙只收到自己的統計")

    def test_page_notification_events_stay_in_their_channel(self):
        """頁面通知（提示音、桌面通知）由連麥申請、點歌的事件觸發；這些事件只送到自己的頻道。"""
        self.live()
        stream_a = {"stream_id": self.states[0]["stream_id"]}
        self.assertTrue(self.call(self.viewers[0], "cohost:request", stream_a)["ok"])
        self.assertTrue(self.call(self.viewers[0], "song:request", {**stream_a, "title": "測試歌曲"})["ok"])
        received_a = self.names(self.hosts[0])
        self.assertIn("cohost:requests", received_a)
        self.assertIn("song:queue", received_a)
        for client in (self.hosts[1], self.viewers[1]):
            names = set(self.names(client))
            self.assertFalse(names & {"cohost:requests", "cohost:invited", "song:queue", "song:refunded"}, names)
        # 頻道乙的觀眾不能拿頻道甲的場次申請連麥或點歌。
        self.assertFalse(self.call(self.viewers[1], "cohost:request", stream_a)["ok"])
        self.assertFalse(self.call(self.viewers[1], "song:request", {**stream_a, "title": "跨頻道"})["ok"])

    def test_3d_gift_events_stay_in_their_channel(self):
        """3D 禮物由 gift:show 觸發（四種禮物都有 3D 特效）；送給頻道甲的禮物不會出現在頻道乙。"""
        self.live()
        chats = [self.connect(room, room + 2, CHAT) for room in range(2)]
        for chat in chats:
            chat.get_received(CHAT)
        sent = self.call(self.viewers[0], "gift:send", {"gift": "crown", "message": "3D 皇冠"})
        self.assertTrue(sent["ok"], sent)
        shows = [item["args"][0] for item in self.hosts[0].get_received(NS) if item["name"] == "gift:show"]
        self.assertEqual([(show["gift"]["code"], show["stream_id"]) for show in shows],
                         [("crown", self.states[0]["stream_id"])])
        self.assertIn("chat:gift", self.names(chats[0], CHAT))
        for client in (self.hosts[1], self.viewers[1]):
            self.assertNotIn("gift:show", self.names(client))
        self.assertNotIn("chat:gift", self.names(chats[1], CHAT))
        host_b_user = self.registry.contexts[self.slugs[1]].owner_user_id
        self.assertEqual(self.db.rows("SELECT receiver_id, channel_id FROM gift_transactions"),
                         [(self.registry.contexts[self.slugs[0]].owner_user_id, self.registry.contexts[self.slugs[0]].channel_id)])
        self.assertNotEqual(host_b_user, self.registry.contexts[self.slugs[0]].owner_user_id)


if __name__ == "__main__":
    unittest.main()
