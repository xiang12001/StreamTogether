"""#31 聊天室禁言：只在本場、只在記憶體；以留言 id 指定對象，前端與廣播都沒有帳號 id。"""

from pathlib import Path
import json
import tempfile
import unittest

from app import create_app, socketio
import channel_migration
from interactions import MODERATION_LIMIT
import room_migration
from tests.helpers import login_user


NS = "/webrtc"
CHAT = "/chat"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
HOST_NAME = "禁言主播"
MEMBER_NAME = "洗版觀眾"


class MuteScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, HOST_NAME)
        self.member_http = login_user(self.app, MEMBER_NAME)
        self.after_login()
        self.clients = []
        self.addCleanup(self.cleanup)

    def after_login(self):
        pass

    def cleanup(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)

    def call(self, client, event, data=None, namespace=NS):
        result = client.emit(event, {} if data is None else data, namespace=namespace, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def say(self, chat, content):
        return self.call(chat, "chat:send", {"content": content}, CHAT)

    def live(self):
        host = self.connect(self.host_http)
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        host_chat = self.connect(self.host_http, CHAT)
        member = self.connect(self.member_http)
        self.assertTrue(self.call(member, "viewer:join")["ok"])
        member_chat = self.connect(self.member_http, CHAT)
        return host, state, host_chat, member, member_chat

    def message_count(self):
        store = self.room_extensions()["chat_store"]
        return len(store.recent_messages())

    # ===== 禁言與解除 =====

    def test_muted_member_cannot_chat_until_unmuted(self):
        host, state, host_chat, member, member_chat = self.live()
        spoken = self.say(member_chat, "洗版內容")
        self.assertTrue(spoken["ok"])
        message_id = spoken["message"]["id"]
        result = self.call(host, "moderation:mute", {"message_id": message_id})
        self.assertTrue(result["ok"], result)
        self.assertEqual([item["name"] for item in result["muted"]], [MEMBER_NAME])
        author = result["muted"][0]["author"]
        self.assertEqual(author, spoken["message"]["author"], "以聊天室徽章代號識別，不是帳號 id")
        self.assertNotIn("user_id", json.dumps(result))
        for client in (host, member, host_chat, member_chat):
            client.get_received(NS if client in (host, member) else CHAT)
        before = self.message_count()
        rejected = self.say(member_chat, "還想洗版")
        self.assertEqual(rejected["code"], "MUTED")
        self.assertEqual(self.message_count(), before, "不存檔")
        self.assertEqual([item for item in host_chat.get_received(CHAT) if item["name"] == "chat:message"], [], "不廣播")
        self.assertEqual([item for item in host.get_received(NS) if item["name"] == "danmaku:show"], [], "不產生彈幕")
        # 被拒的訊息不占聊天限流名額（每帳號 5 秒 3 則）：禁言前已送 1 則，解除後還能再送 2 則，第 3 則才被限流。
        for _ in range(4):
            self.assertEqual(self.say(member_chat, "還是不行")["code"], "MUTED")
        unmuted = self.call(host, "moderation:unmute", {"author": author})
        self.assertEqual(unmuted["muted"], [])
        for index in range(2):
            self.assertTrue(self.say(member_chat, f"解除後第 {index} 則")["ok"])
        self.assertEqual(self.say(member_chat, "太快了")["code"], "RATE_LIMITED")

    def test_sync_shows_muted_list_only_to_host(self):
        host, state, host_chat, member, member_chat = self.live()
        message_id = self.say(member_chat, "內容")["message"]["id"]
        self.assertTrue(self.call(host, "moderation:mute", {"message_id": message_id})["ok"])
        host_sync = self.call(host, "moderation:sync")
        self.assertEqual([item["name"] for item in host_sync["muted"]], [MEMBER_NAME])
        self.assertEqual(self.call(member, "moderation:sync")["muted"], [])

    def test_stream_change_clears_the_list(self):
        host, state, host_chat, member, member_chat = self.live()
        message_id = self.say(member_chat, "內容")["message"]["id"]
        self.assertTrue(self.call(host, "moderation:mute", {"message_id": message_id})["ok"])
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertTrue(self.say(member_chat, "停播後可以說話")["ok"], "停播就解除")
        self.call(host, "broadcast:start", MEDIA)
        self.assertTrue(self.say(member_chat, "新的一場")["ok"])
        self.assertEqual(self.call(host, "moderation:sync")["muted"], [])

    def test_permissions_and_targets(self):
        host, state, host_chat, member, member_chat = self.live()
        own = self.say(host_chat, "主播自己的留言")["message"]["id"]
        viewer_message = self.say(member_chat, "觀眾留言")["message"]["id"]
        self.assertEqual(self.call(member, "moderation:mute", {"message_id": viewer_message})["code"], "HOST_REQUIRED")
        self.assertEqual(self.call(host, "moderation:mute", {"message_id": own})["code"], "SELF_MUTE")
        self.assertEqual(self.call(host, "moderation:mute", {"message_id": 999999})["code"], "NOT_FOUND")
        self.assertEqual(self.call(host, "moderation:mute", {"message_id": "x"})["code"], "INVALID_INPUT")
        self.assertEqual(self.call(host, "moderation:unmute", {"author": 5})["code"], "INVALID_INPUT")
        self.assertTrue(self.call(host, "moderation:delete", {"message_id": viewer_message})["ok"])
        self.assertEqual(self.call(host, "moderation:mute", {"message_id": viewer_message})["code"], "MESSAGE_DELETED")
        self.assertEqual(self.call(member, "moderation:unmute", {"author": "abc"})["code"], "HOST_REQUIRED")

    def test_messages_before_the_stream_cannot_be_used(self):
        member_chat = self.connect(self.member_http, CHAT)
        early = self.say(member_chat, "開播前")["message"]["id"]
        host = self.connect(self.host_http)
        self.call(host, "broadcast:start", MEDIA)
        self.assertEqual(self.call(host, "moderation:mute", {"message_id": early})["code"], "NOT_CURRENT_STREAM")

    def test_rate_limit_is_shared_with_moderation(self):
        host, state, host_chat, member, member_chat = self.live()
        message_id = self.say(member_chat, "內容")["message"]["id"]
        results = [self.call(host, "moderation:mute", {"message_id": message_id}) for _ in range(MODERATION_LIMIT + 1)]
        self.assertTrue(all(item["ok"] for item in results[:MODERATION_LIMIT]))
        self.assertEqual(results[-1]["code"], "RATE_LIMITED")

    def test_muted_member_cannot_request_the_stage(self):
        host, state, host_chat, member, member_chat = self.live()
        message_id = self.say(member_chat, "內容")["message"]["id"]
        self.assertTrue(self.call(host, "moderation:mute", {"message_id": message_id})["ok"])
        self.assertEqual(self.call(member, "cohost:request", {"stream_id": state["stream_id"]})["code"], "MUTED")


class SingleRoomMuteTests(MuteScenarios, unittest.TestCase):
    def make_app(self):
        return create_app({"TESTING": True, "SECRET_KEY": "mute-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / "mute.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})

    def connect(self, http, namespace=NS):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http)
        self.clients.append((client, namespace))
        return client

    def room_extensions(self):
        return self.app.extensions


class MultiroomMuteTests(MuteScenarios, unittest.TestCase):
    def make_app(self):
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "mute-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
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

    def after_login(self):
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]

    def connect(self, http, namespace=NS, slug=None):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http,
                                      auth={"channel": slug or self.slug})
        self.clients.append((client, namespace))
        return client

    def room_extensions(self):
        return self.registry.contexts[self.slug].extensions

    def cleanup(self):
        super().cleanup()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_mute_stays_in_its_channel(self):
        host, state, host_chat, member, member_chat = self.live()
        other_http = login_user(self.app, "另一頻道主播")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        elsewhere_chat = self.connect(self.member_http, CHAT, other_slug)
        other_message = self.say(elsewhere_chat, "在別的頻道")["message"]["id"]
        self.assertEqual(self.call(host, "moderation:mute", {"message_id": other_message})["code"], "NOT_FOUND",
                         "別的頻道的留言查不到")
        message_id = self.say(member_chat, "在這個頻道")["message"]["id"]
        self.assertTrue(self.call(host, "moderation:mute", {"message_id": message_id})["ok"])
        self.assertEqual(self.say(member_chat, "這裡被禁言")["code"], "MUTED")
        self.assertTrue(self.say(elsewhere_chat, "別的頻道照常")["ok"])


if __name__ == "__main__":
    unittest.main()
