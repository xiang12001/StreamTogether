"""#57 點歌系統：扣點、清單、開始唱、跳過退點、停播退點、權限與限流、廣播不含帳號 id。"""

from pathlib import Path
import json
import tempfile
import time
import unittest

from app import create_app, socketio
import channel_migration
import room_migration
from songs import MAX_PER_USER, MAX_QUEUE, SONG_PRICE, song_title
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
HOST_NAME = "點歌主播"
FAN_NAME = "點歌觀眾"
START_POINTS = 1000


class TitleTests(unittest.TestCase):
    def test_title_rules(self):
        self.assertEqual(song_title("  小幸運 \n 田馥甄 "), "小幸運 田馥甄")
        self.assertEqual(song_title("字" * 40), "字" * 40)
        for bad in ("", "   ", "字" * 41, None, 5, "a\x00b"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                song_title(bad)


class SongScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, HOST_NAME)
        self.fan_http = login_user(self.app, FAN_NAME)
        self.after_login()
        self.clients = []
        self.addCleanup(self.cleanup)

    def after_login(self):
        pass

    def cleanup(self):
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)
        # 主播斷線（停播）時，沒唱到的歌在背景退點；等它寫完再刪暫存資料庫。
        deadline = time.monotonic() + 3
        while any(songs.pending_refunds for songs in self.all_song_states()) and time.monotonic() < deadline:
            time.sleep(0.02)

    def call(self, client, event, data=None):
        result = client.emit(event, {} if data is None else data, namespace=NS, callback=True)
        self.assertIsInstance(result, dict, f"{event} 沒有回 ACK")
        return result

    def received(self, client, name):
        return [item["args"][0] for item in client.get_received(NS) if item["name"] == name]

    def live(self):
        host = self.connect(self.host_http)
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        fan = self.connect(self.fan_http)
        self.assertTrue(self.call(fan, "viewer:join")["ok"])
        return host, state, fan

    def points(self, client):
        return self.call(client, "gift:sync")["balance"]

    def ask(self, client, state, title="小幸運"):
        return self.call(client, "song:request", {"stream_id": state["stream_id"], "title": title})

    def wait_points(self, client, expected):
        # 停播時的退點在背景執行。
        deadline = time.monotonic() + 3
        while self.points(client) != expected and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.points(client), expected)

    # ===== 點歌與扣點 =====

    def test_request_spends_points_and_broadcasts_public_queue(self):
        host, state, fan = self.live()
        guest = self.connect(self.app.test_client())
        self.call(guest, "viewer:join")
        result = self.ask(fan, state, "  小幸運  ")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["balance"], START_POINTS - SONG_PRICE)
        self.assertEqual(result["song"]["title"], "小幸運")
        self.assertEqual(self.points(fan), START_POINTS - SONG_PRICE)
        view = self.received(guest, "song:queue")[-1]
        self.assertEqual(view["queue"], [{"id": result["song"]["id"], "title": "小幸運", "name": FAN_NAME}])
        self.assertEqual(view["price"], SONG_PRICE)
        self.assertIsNone(view["current"])
        self.assertNotIn("user_id", json.dumps(view))
        synced = self.call(guest, "song:sync")
        self.assertEqual(synced["queue"], view["queue"])

    def test_request_rules(self):
        host, state, fan = self.live()
        guest = self.connect(self.app.test_client())
        self.call(guest, "viewer:join")
        self.assertEqual(self.ask(guest, state)["code"], "AUTH_REQUIRED")
        host_tab = self.connect(self.host_http)
        self.call(host_tab, "viewer:join")
        self.assertEqual(self.ask(host_tab, state)["code"], "SELF_REQUEST")
        unjoined = self.connect(self.fan_http)
        self.assertEqual(self.ask(unjoined, state)["code"], "JOIN_REQUIRED")
        self.assertEqual(self.call(fan, "song:request", {"stream_id": "舊", "title": "x"})["code"], "NOT_LIVE")
        self.assertEqual(self.ask(fan, state, "字" * 41)["code"], "INVALID_INPUT")
        for index in range(MAX_PER_USER):
            self.assertTrue(self.ask(fan, state, f"歌 {index}")["ok"])
        self.assertEqual(self.ask(fan, state, "再一首")["code"], "TOO_MANY")
        self.assertEqual(self.points(fan), START_POINTS - SONG_PRICE * MAX_PER_USER, "被拒的不扣點")

    def test_insufficient_points_is_rejected_without_queueing(self):
        host, state, fan = self.live()
        store = self.app.extensions["db_store"]
        with store._connection(write=True) as connection, store._cursor(connection) as cursor:
            store._execute(cursor, "UPDATE users SET points = 50 WHERE username = ?", (FAN_NAME,))
        result = self.ask(fan, state)
        self.assertEqual(result["code"], "INSUFFICIENT_POINTS")
        self.assertEqual(result["balance"], 50)
        self.assertEqual(self.call(fan, "song:sync")["queue"], [])

    def test_queue_limit(self):
        host, state, fan = self.live()
        songs = self.room_extensions()["songs"]
        with self.room_extensions()["webrtc_room"].lock:
            songs.stream_id = state["stream_id"]
            songs.queue = [{"id": 1000 + index, "title": "x", "user_id": -index - 1, "name": "n", "sid": "s",
                            "price": SONG_PRICE} for index in range(MAX_QUEUE)]
        self.assertEqual(self.ask(fan, state)["code"], "QUEUE_FULL")

    # ===== 主播 =====

    def test_host_start_skip_and_finish(self):
        host, state, fan = self.live()
        first = self.ask(fan, state, "第一首")["song"]["id"]
        second = self.ask(fan, state, "第二首")["song"]["id"]
        third = self.ask(fan, state, "第三首")["song"]["id"]
        stream = {"stream_id": state["stream_id"]}
        self.assertEqual(self.call(fan, "song:start", {**stream, "song_id": first})["code"], "HOST_REQUIRED")
        started = self.call(host, "song:start", {**stream, "song_id": first})
        self.assertEqual(started["current"]["title"], "第一首")
        self.assertEqual([item["title"] for item in started["queue"]], ["第二首", "第三首"])
        fan.get_received(NS)
        skipped = self.call(host, "song:skip", {**stream, "song_id": second})
        self.assertTrue(skipped["ok"])
        self.assertEqual(self.points(fan), START_POINTS - 2 * SONG_PRICE, "跳過退回 100 點")
        refunded = self.received(fan, "song:refunded")
        self.assertEqual((refunded[-1]["title"], refunded[-1]["reason"]), ("第二首", "skipped"))
        self.assertEqual(self.call(host, "song:skip", {**stream, "song_id": second})["code"], "NOT_FOUND")
        # 正在唱的也可以跳過（退點）；唱完不退點。
        self.call(host, "song:start", {**stream, "song_id": third})
        self.assertTrue(self.call(host, "song:finish", stream)["ok"])
        self.assertIsNone(self.call(host, "song:sync")["current"])
        self.assertEqual(self.points(fan), START_POINTS - 2 * SONG_PRICE)
        again = self.ask(fan, state, "第四首")["song"]["id"]
        self.call(host, "song:start", {**stream, "song_id": again})
        self.assertTrue(self.call(host, "song:skip", {**stream, "song_id": again})["ok"])
        self.assertEqual(self.points(fan), START_POINTS - 2 * SONG_PRICE)

    def test_stop_refunds_unsung_songs_and_clears_queue(self):
        host, state, fan = self.live()
        first = self.ask(fan, state, "唱到的")["song"]["id"]
        self.ask(fan, state, "沒唱到的")
        self.call(host, "song:start", {"stream_id": state["stream_id"], "song_id": first})
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.wait_points(fan, START_POINTS - SONG_PRICE)
        new_state = self.call(host, "broadcast:start", MEDIA)["state"]
        view = self.call(fan, "song:sync")
        self.assertEqual((view["stream_id"], view["queue"], view["current"]), (new_state["stream_id"], [], None))

    def test_muted_viewer_cannot_request(self):
        host, state, fan = self.live()
        chat = self.connect_chat(self.fan_http)
        message = chat.emit("chat:send", {"content": "hi"}, namespace="/chat", callback=True)["message"]
        self.assertTrue(self.call(host, "moderation:mute", {"message_id": message["id"]})["ok"])
        self.assertEqual(self.ask(fan, state)["code"], "MUTED")
        chat.disconnect(namespace="/chat")


class SingleRoomSongTests(SongScenarios, unittest.TestCase):
    def make_app(self):
        return create_app({"TESTING": True, "SECRET_KEY": "songs-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / "songs.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})

    def connect(self, http):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append(client)
        return client

    def connect_chat(self, http):
        return socketio.test_client(self.app, namespace="/chat", flask_test_client=http)

    def room_extensions(self):
        return self.app.extensions

    def all_song_states(self):
        return [self.app.extensions["songs"]]


class MultiroomSongTests(SongScenarios, unittest.TestCase):
    def make_app(self):
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "songs-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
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

    def connect(self, http, slug=None):
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http, auth={"channel": slug or self.slug})
        self.clients.append(client)
        return client

    def connect_chat(self, http):
        return socketio.test_client(self.app, namespace="/chat", flask_test_client=http, auth={"channel": self.slug})

    def room_extensions(self):
        return self.registry.contexts[self.slug].extensions

    def all_song_states(self):
        return [context.extensions["songs"] for context in self.registry.snapshot()]

    def cleanup(self):
        super().cleanup()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def test_queues_are_per_channel(self):
        host, state, fan = self.live()
        self.assertTrue(self.ask(fan, state, "這個頻道")["ok"])
        other_http = login_user(self.app, "另一頻道主播")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        other_host = self.connect(other_http, other_slug)
        other_state = self.call(other_host, "broadcast:start", MEDIA)["state"]
        elsewhere = self.connect(self.fan_http, other_slug)
        self.call(elsewhere, "viewer:join")
        self.assertEqual(self.call(elsewhere, "song:sync")["queue"], [])
        self.assertTrue(self.ask(elsewhere, other_state, "那個頻道")["ok"])
        self.assertEqual([item["title"] for item in self.call(fan, "song:sync")["queue"]], ["這個頻道"])
        self.assertEqual(self.points(fan), START_POINTS - 2 * SONG_PRICE, "點數是全站共用的")


if __name__ == "__main__":
    unittest.main()
