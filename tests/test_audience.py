"""#25 觀眾人數準確化與本場統計：依帳號去重的人數、峰值、累計、留言數、主播名單與直播結束摘要。"""

from pathlib import Path
import json
import tempfile
import unittest

from app import create_app, socketio
from audience import LIST_LIMIT
import channel_migration
import room_migration
from tests.helpers import csrf_from, login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
HOST_NAME = "人數主播"


class AudienceScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, HOST_NAME)
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def call(self, client, event, data=None):
        result = client.emit(event, {} if data is None else data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def counts(self, client):
        return [item["args"][0]["count"] for item in client.get_received(NS) if item["name"] == "viewers:count"]

    def watch(self, http=None):
        client = self.connect(http or self.app.test_client())
        self.assertTrue(self.call(client, "viewer:join")["ok"])
        return client

    def live_room(self):
        return self.room_extensions()["webrtc_room"]

    def go_live(self, host):
        result = self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(result["ok"], result)
        return result["state"]

    def listing(self, host, state):
        result = self.call(host, "audience:list", {"stream_id": state["stream_id"]})
        self.assertTrue(result["ok"], result)
        return result

    # ===== 人數 =====

    def test_same_account_tabs_count_once(self):
        member = login_user(self.app, "同一人")
        observer = self.watch()
        observer.get_received(NS)
        first = self.watch(member)
        self.assertEqual(self.counts(observer), [2])
        second = self.watch(member)
        self.assertEqual(self.counts(observer), [], "同帳號第二個分頁人數不變，不重發")
        self.assertEqual(self.live_room().audience_count(), 2)
        first.disconnect(namespace=NS)
        self.assertEqual(self.counts(observer), [], "關掉一個分頁仍是 1 人")
        second.disconnect(namespace=NS)
        self.assertEqual(self.counts(observer), [1])

    def test_two_guests_count_two_and_host_tab_does_not_count_while_live(self):
        host = self.connect(self.host_http)
        state = self.go_live(host)
        self.watch()
        guest = self.watch()
        host_tab = self.watch(self.host_http)
        self.assertEqual(self.live_room().audience_count(), 2, "主播帳號自己的觀看頁不算")
        self.assertEqual(self.listing(host, state)["count"], 2)
        with self.app.test_client() as http:
            self.assertEqual(http.get("/api/live" + self.query()).get_json()["viewers"], 2)
        guest.get_received(NS)
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertTrue(host_tab.is_connected(NS))
        self.check_host_tab_after_stop(guest)

    def check_host_tab_after_stop(self, guest):
        # 單房間：停播後沒有開播主播，主播帳號的觀看頁和其他觀眾一樣算。
        self.assertEqual(self.counts(guest), [3])

    def test_logout_turns_tabs_into_guests(self):
        member = login_user(self.app, "要登出的人")
        observer = self.watch()
        self.watch(member)
        self.watch(member)
        observer.get_received(NS)
        self.assertEqual(self.live_room().audience_count(), 2)
        response = member.post("/logout", data={"csrf_token": csrf_from(member, "/logout")})
        self.assertEqual(response.status_code, 302)
        self.assertEqual(self.counts(observer), [3], "登出後兩個分頁都算訪客")

    # ===== 本場統計與摘要 =====

    def test_peak_unique_chat_and_summary(self):
        host = self.connect(self.host_http)
        member_http = login_user(self.app, "留言觀眾")
        chat = self.connect_chat(member_http)
        self.assertTrue(chat.emit("chat:send", {"content": "開播前"}, namespace="/chat", callback=True)["ok"])
        early = self.watch()
        state = self.go_live(host)
        listing = self.listing(host, state)
        self.assertEqual((listing["count"], listing["peak"], listing["unique"], listing["chat"]), (1, 1, 1, 0))
        early.disconnect(namespace=NS)
        member = self.watch(member_http)
        self.watch(member_http)
        guest = self.watch()
        for text in ("第一則", "第二則"):
            self.assertTrue(chat.emit("chat:send", {"content": text}, namespace="/chat", callback=True)["ok"])
        listing = self.listing(host, state)
        self.assertEqual((listing["count"], listing["peak"], listing["unique"], listing["chat"]), (2, 2, 3, 2))
        self.assertEqual(listing["viewers"], [{"name": "留言觀眾", "guest": listing["viewers"][0]["guest"], "invitable": False}])
        self.assertEqual(listing["guests"], 1)
        self.assertIsInstance(listing["started_at"], int)
        text = json.dumps(listing, ensure_ascii=False)
        for forbidden in ("user_id", "token", "\"sid\""):
            self.assertNotIn(forbidden, text)
        self.assertTrue(member.is_connected(NS) and guest.is_connected(NS))
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        summary = self.call(host, "audience:summary")["summary"]
        self.assertEqual({key: summary[key] for key in ("stream_id", "peak", "unique", "chat")},
                         {"stream_id": state["stream_id"], "peak": 2, "unique": 3, "chat": 2})
        self.assertGreaterEqual(summary["duration_ms"], 0)
        self.assertNotIn("token", summary)
        # 其他帳號、訪客讀不到。
        self.assertIsNone(self.call(member, "audience:summary")["summary"])
        self.assertEqual(self.call(guest, "audience:summary")["code"], "AUTH_REQUIRED")
        # 下一場從目前的觀眾重新計算，舊摘要清除。
        state = self.go_live(host)
        listing = self.listing(host, state)
        self.assertEqual((listing["peak"], listing["unique"], listing["chat"]), (2, 2, 0))
        self.assertIsNone(self.call(host, "audience:summary")["summary"])

    def test_host_disconnect_keeps_summary_for_same_login(self):
        host = self.connect(self.host_http)
        state = self.go_live(host)
        self.watch()
        host.disconnect(namespace=NS)
        again = self.connect(self.host_http)
        summary = self.call(again, "audience:summary")["summary"]
        self.assertEqual(summary["stream_id"], state["stream_id"])
        self.assertEqual(summary["peak"], 1)

    # ===== 名單 =====

    def test_list_is_host_only_and_rate_limited(self):
        host = self.connect(self.host_http)
        state = self.go_live(host)
        viewer = self.watch(login_user(self.app, "好奇觀眾"))
        self.assertEqual(self.call(viewer, "audience:list", {"stream_id": state["stream_id"]})["code"], "HOST_REQUIRED")
        self.assertEqual(self.call(host, "audience:list", {"stream_id": "舊"})["code"], "HOST_REQUIRED")
        self.assertEqual(self.call(host, "audience:list", {"stream_id": 1})["code"], "INVALID_INPUT")
        # 上面被拒的讀取不占額度：接著還能讀 LIST_LIMIT 次，再多一次回 RATE_LIMITED。
        results = [self.call(host, "audience:list", {"stream_id": state["stream_id"]}) for _ in range(LIST_LIMIT + 1)]
        self.assertEqual(results[-1]["code"], "RATE_LIMITED")
        self.assertTrue(all(item["ok"] for item in results[:LIST_LIMIT]))

    def test_list_marks_invitable_viewers_for_cohost(self):
        host = self.connect(self.host_http)
        state = self.go_live(host)
        member = self.watch(login_user(self.app, "可邀請"))
        self.assertTrue(self.call(member, "cohost:hello")["ok"])
        quiet = self.watch(login_user(self.app, "沒開連麥"))
        entries = {item["name"]: item for item in self.listing(host, state)["viewers"]}
        self.assertTrue(entries["可邀請"]["invitable"])
        self.assertFalse(entries["沒開連麥"]["invitable"], "觀看頁沒有登記連麥時不能邀請")
        invite = self.call(host, "cohost:invite", {"stream_id": state["stream_id"], "guest": entries["可邀請"]["guest"]})
        self.assertTrue(invite["ok"], invite)
        self.assertFalse(any(item["invitable"] for item in self.listing(host, state)["viewers"]), "已有邀請時不能再邀請")
        self.assertTrue(quiet.is_connected(NS))


class SingleRoomAudienceTests(AudienceScenarios, unittest.TestCase):
    def make_app(self):
        return create_app({"TESTING": True, "SECRET_KEY": "audience-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / "audience.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})

    def connect(self, http):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append((client, NS))
        return client

    def connect_chat(self, http):
        client = socketio.test_client(self.app, namespace="/chat", flask_test_client=http)
        self.clients.append((client, "/chat"))
        return client

    def room_extensions(self):
        return self.app.extensions

    def query(self):
        return ""


class MultiroomAudienceTests(AudienceScenarios, unittest.TestCase):
    def make_app(self):
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "audience-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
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
        self.clients.append((client, NS))
        return client

    def connect_chat(self, http):
        client = socketio.test_client(self.app, namespace="/chat", flask_test_client=http, auth={"channel": self.slug})
        self.clients.append((client, "/chat"))
        return client

    def room_extensions(self):
        return self.registry.contexts[self.slug].extensions

    def query(self):
        return f"?channel={self.slug}"

    def check_host_tab_after_stop(self, guest):
        # 多房間：頻道擁有者自己的觀看頁一律不算，停播後人數不變。
        self.assertEqual(self.counts(guest), [])
        self.assertEqual(self.live_room().audience_count(), 2)

    def test_rooms_are_independent(self):
        self.watch()
        other_http = login_user(self.app, "另一頻道")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        self.connect(self.app.test_client(), other_slug)
        self.assertEqual(self.live_room().audience_count(), 1)
        self.assertEqual(self.registry.contexts[other_slug].extensions["webrtc_room"].audience_count(), 0)


if __name__ == "__main__":
    unittest.main()
