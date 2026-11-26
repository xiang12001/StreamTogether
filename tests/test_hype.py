"""#59 熱度列車：熱度、升級、最多 5 級、沒互動時下降與掉級、只在升級時廣播、換場重設、多房間各自一份。"""

from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
import channel_migration
from hype import DECAY_AFTER, DECAY_PER_SECOND, GAINS, MAX_LEVEL, THRESHOLDS, HypeState, gift_gain
import room_migration
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class HypeStateTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.wall = [1_700_000_000.0]
        self.hype = HypeState(clock=self.clock, wall_clock=lambda: self.wall[0])
        self.hype.reset("s1")

    def advance(self, seconds):
        self.clock.now += seconds
        self.wall[0] += seconds

    def test_gains_and_level_up(self):
        self.assertEqual(GAINS, {"reaction": 1, "chat": 3})
        self.assertEqual((gift_gain(10), gift_gain(100), gift_gain(500), gift_gain(None)), (5, 10, 50, 5))
        for _ in range(THRESHOLDS[0] - 1):
            self.assertIsNone(self.hype.add(1))
        self.assertEqual(self.hype.add(1), 1)
        self.assertEqual((self.hype.level, self.hype.heat), (1, 0))
        # 一份大禮可以連升好幾級。
        self.assertEqual(self.hype.add(THRESHOLDS[1] + THRESHOLDS[2] + 5), 3)
        self.assertEqual((self.hype.level, self.hype.heat), (3, 5))

    def test_max_level_caps_the_bar(self):
        self.assertEqual(self.hype.add(10_000), MAX_LEVEL)
        self.assertEqual(self.hype.level, MAX_LEVEL)
        self.assertEqual(self.hype.heat, THRESHOLDS[-1])
        self.assertIsNone(self.hype.add(100), "最多 5 級")

    def test_decay_and_level_drop(self):
        self.hype.add(THRESHOLDS[0] + 6)
        self.assertEqual((self.hype.level, self.hype.heat), (1, 6))
        self.advance(DECAY_AFTER)
        self.hype.settle()
        self.assertEqual(self.hype.heat, 6, "最後一次互動 15 秒內不下降")
        self.advance(1)
        self.hype.settle()
        self.assertAlmostEqual(self.hype.heat, 6 - DECAY_PER_SECOND)
        self.advance(1)
        self.hype.settle()
        self.assertEqual(self.hype.level, 0, "條空了掉一級")
        self.assertAlmostEqual(self.hype.heat, THRESHOLDS[0] / 2)
        self.advance(100)
        self.hype.settle()
        self.assertEqual((self.hype.level, self.hype.heat), (0, 0))

    def test_view_has_numbers_only(self):
        self.hype.add(3)
        view = self.hype.view()
        self.assertEqual(set(view), {"stream_id", "level", "max_level", "heat", "goal", "updated_at", "last_activity_at",
                                     "decay_after_ms", "decay_per_second", "server_time", "levelled_up"})
        self.assertEqual(view["goal"], THRESHOLDS[0])
        self.assertEqual(view["server_time"], int(self.wall[0] * 1000))


class HypeScenarios:
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.app = self.make_app()
        self.host_http = login_user(self.app, "熱度主播")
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

    def live(self):
        host = self.connect(self.host_http)
        state = self.call(host, "broadcast:start", MEDIA)["state"]
        viewer = self.connect(self.app.test_client())
        self.assertTrue(self.call(viewer, "viewer:join")["ok"])
        room = self.room_extensions()["webrtc_room"]
        clock = [0.0]
        room.clock = lambda: clock[0]
        return host, state, viewer, clock

    def react(self, viewer, clock):
        clock[0] += 1.0  # 表情限流每秒 3 次
        return self.call(viewer, "reaction:send", {"reaction": "heart"})

    def test_interactions_add_heat_and_only_level_up_broadcasts(self):
        host, state, viewer, clock = self.live()
        member_http = login_user(self.app, "熱度觀眾")
        chat = self.connect(member_http, "/chat")
        for client, namespace in ((host, NS), (viewer, NS)):
            client.get_received(namespace)
        self.assertTrue(self.react(viewer, clock)["ok"])
        self.assertTrue(self.call(chat, "chat:send", {"content": "加油"}, "/chat")["ok"])
        synced = self.call(viewer, "hype:sync")
        self.assertEqual((synced["stream_id"], synced["level"], synced["heat"]), (state["stream_id"], 0, 4))
        self.assertEqual([item for item in viewer.get_received(NS) if item["name"] == "hype:state"], [],
                         "一般互動不廣播（表情、留言原本的事件順序不變）")
        member = self.connect(member_http)
        self.call(member, "viewer:join")
        self.assertTrue(self.call(member, "gift:send", {"gift": "crown"})["ok"], "皇冠 500 點 → +50 熱度")
        levels = [item["args"][0] for item in viewer.get_received(NS) if item["name"] == "hype:state"]
        self.assertEqual(len(levels), 1)
        self.assertEqual(levels[0]["levelled_up"], 1)
        self.assertEqual(levels[0]["level"], 1)
        self.assertEqual([item["args"][0]["levelled_up"] for item in host.get_received(NS) if item["name"] == "hype:state"], [1],
                         "主播頁也收到")

    def test_stream_change_resets_and_not_live_does_not_accumulate(self):
        host, state, viewer, clock = self.live()
        for _ in range(3):
            self.react(viewer, clock)
        self.assertEqual(self.call(viewer, "hype:sync")["heat"], 3)
        self.assertTrue(self.call(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        stopped = self.call(viewer, "hype:sync")
        self.assertEqual((stopped["stream_id"], stopped["level"], stopped["heat"]), (None, 0, 0))
        new_state = self.call(host, "broadcast:start", MEDIA)["state"]
        fresh = self.call(viewer, "hype:sync")
        self.assertEqual((fresh["stream_id"], fresh["heat"]), (new_state["stream_id"], 0))


class SingleRoomHypeTests(HypeScenarios, unittest.TestCase):
    def make_app(self):
        return create_app({"TESTING": True, "SECRET_KEY": "hype-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                           "SQLITE_PATH": str(Path(self.temp.name) / "hype.sqlite3"), "WEBRTC_STUN_URLS": "",
                           "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None})

    def connect(self, http, namespace=NS):
        client = socketio.test_client(self.app, namespace=namespace, flask_test_client=http)
        self.clients.append((client, namespace))
        return client

    def room_extensions(self):
        return self.app.extensions


class MultiroomHypeTests(HypeScenarios, unittest.TestCase):
    def make_app(self):
        path = Path(self.temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "hype-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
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

    def test_channels_have_separate_trains(self):
        host, state, viewer, clock = self.live()
        self.react(viewer, clock)
        other_http = login_user(self.app, "另一頻道")
        other_slug = other_http.get("/api/channel/me").get_json()["slug"]
        other_host = self.connect(other_http, NS, other_slug)
        self.call(other_host, "broadcast:start", MEDIA)
        elsewhere = self.connect(self.app.test_client(), NS, other_slug)
        self.call(elsewhere, "viewer:join")
        self.assertEqual(self.call(elsewhere, "hype:sync")["heat"], 0)
        self.assertEqual(self.call(viewer, "hype:sync")["heat"], 1)


if __name__ == "__main__":
    unittest.main()
