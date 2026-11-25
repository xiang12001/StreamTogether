"""#20：主播 signaling 限流應隨觀眾數放大；按「每一對配對、每個方向」計數。

真實 Socket.IO 事件、每個測試各自的暫存 SQLite，不開實體影音。時間以替換 LiveRoom.clock 的
假時鐘控制，不 sleep。同一組情境在單房間（MULTIROOM_ENABLED=0）與多房間（MULTIROOM_ENABLED=1）各跑一次。
"""

from pathlib import Path
import tempfile
import unittest
from uuid import uuid4

from app import create_app, socketio
import channel_migration
import room_migration
from rooms import RoomSocketIO
from tests.helpers import login_user


NS = "/webrtc"
MEDIA = {"camera_enabled": True, "mic_enabled": True}
OFFER = {"type": "offer", "sdp": "v=0"}
ANSWER = {"type": "answer", "sdp": "v=0"}
# 與 webrtc.py 的每一對上限一致；這裡寫死數字，常數若被放寬，測試不會跟著放寬。
PAIR_ICE_LIMIT = 120
PAIR_OFFER_LIMIT = 30
PAIR_ANSWER_LIMIT = 30
WINDOW_SECONDS = 10


def ice(index):
    """合法的 host candidate；index 讓每一個都不同。"""
    return {"candidate": f"candidate:{index} 1 udp 2122260223 192.0.2.10 {40000 + index} typ host",
            "sdpMid": "0", "sdpMLineIndex": 0}


class FakeClock:
    """替換 LiveRoom.clock：只有測試呼叫 advance 時時間才前進。"""

    def __init__(self, start=1000.0):
        self.now = start

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class SignalingScenarios:
    """單房間與多房間共用的情境；子類別提供 setUp、connect_host、connect_viewer、live_room 與外層限流檢查。"""

    def cleanup_clients(self):
        for client in reversed(self.clients):
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def track(self, client):
        self.assertTrue(client.is_connected(NS))
        self.clients.append(client)
        return client

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def received(self, client, event=None):
        return [item["args"][0] for item in client.get_received(NS)
                if event is None or item["name"] == event]

    def start(self, host):
        result = self.send(host, "broadcast:start", MEDIA)
        self.assertTrue(result["ok"], result)
        return result["state"]

    def join(self, host, state):
        """一位訪客觀眾加入並完成配對；回傳（觀眾, 主播收到的 viewer:joined）。"""
        viewer = self.connect_viewer()
        self.received(viewer)
        self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        prepared = self.received(viewer, "peer:prepare")
        joined = self.received(host, "viewer:joined")
        self.assertEqual(len(prepared), 1)
        self.assertEqual(len(joined), 1)
        self.assertEqual(prepared[0]["connection_id"], joined[0]["connection_id"])
        self.assertEqual(prepared[0]["stream_id"], state["stream_id"])
        return viewer, joined[0]

    def paired(self, count):
        host = self.connect_host()
        self.received(host)
        state = self.start(host)
        self.received(host)
        viewers, pairs = [], []
        for _ in range(count):
            viewer, pair = self.join(host, state)
            viewers.append(viewer)
            pairs.append(pair)
        return host, state, viewers, pairs

    @staticmethod
    def signal(state, pair, target, **payload):
        return {"target_id": target, "stream_id": state["stream_id"],
                "connection_id": pair["connection_id"], **payload}

    def frozen_clock(self):
        clock = FakeClock()
        self.live_room().clock = clock
        return clock

    # ===== 主播 → 觀眾：總量隨觀眾數放大 =====

    def test_host_sends_11_ice_to_each_of_12_paired_viewers(self):
        host, state, viewers, pairs = self.paired(12)
        self.frozen_clock()
        sent = 0
        for number, pair in enumerate(pairs, start=1):
            for index in range(11):
                sent += 1
                result = self.send(host, "webrtc:ice",
                                   self.signal(state, pair, pair["viewer_id"], candidate=ice(index)))
                self.assertTrue(result["ok"], f"第 {sent} 個 ICE（第 {number} 位觀眾）被拒：{result}")
        for viewer, pair in zip(viewers, pairs):
            delivered = self.received(viewer, "webrtc:ice")
            self.assertEqual(len(delivered), 11)
            self.assertEqual({item["connection_id"] for item in delivered}, {pair["connection_id"]})
            self.assertEqual({item["sender_id"] for item in delivered}, {state["broadcaster_id"]})

    def test_31_waiting_viewers_each_get_an_offer_when_host_starts(self):
        host = self.connect_host()
        self.received(host)
        viewers = []
        for _ in range(31):
            viewer = self.connect_viewer()
            self.assertTrue(self.send(viewer, "viewer:join")["ok"])
            viewers.append(viewer)
        self.received(host)
        state = self.start(host)
        joined = self.received(host, "viewer:joined")
        self.assertEqual(len(joined), 31)
        expected = {}
        for viewer in viewers:
            prepared = self.received(viewer, "peer:prepare")
            self.assertEqual(len(prepared), 1)
            expected[prepared[0]["connection_id"]] = viewer
        self.assertEqual(set(expected), {pair["connection_id"] for pair in joined})
        self.frozen_clock()
        for number, pair in enumerate(joined, start=1):
            result = self.send(host, "webrtc:offer",
                               self.signal(state, pair, pair["viewer_id"], description=OFFER))
            self.assertTrue(result["ok"], f"第 {number} 個 offer 被拒：{result}")
        for connection_id, viewer in expected.items():
            offers = self.received(viewer, "webrtc:offer")
            self.assertEqual([item["connection_id"] for item in offers], [connection_id])

    def test_host_offer_limit_is_30_per_pair_and_other_pairs_are_unaffected(self):
        host, state, viewers, pairs = self.paired(2)
        self.frozen_clock()
        to_first = self.signal(state, pairs[0], pairs[0]["viewer_id"], description=OFFER)
        for number in range(1, PAIR_OFFER_LIMIT + 1):
            result = self.send(host, "webrtc:offer", to_first)
            self.assertTrue(result["ok"], f"第 {number} 個 offer 被拒：{result}")
        self.assertEqual(self.send(host, "webrtc:offer", to_first).get("code"), "RATE_LIMITED")
        to_second = self.signal(state, pairs[1], pairs[1]["viewer_id"], description=OFFER)
        self.assertTrue(self.send(host, "webrtc:offer", to_second)["ok"])
        self.assertEqual(len(self.received(viewers[0], "webrtc:offer")), PAIR_OFFER_LIMIT)

    # ===== 觀眾 → 主播：每一對維持 10 秒 120 次 =====

    def test_single_viewer_ice_to_host_is_limited_to_120_per_10_seconds(self):
        host, state, viewers, pairs = self.paired(1)
        self.frozen_clock()
        for index in range(PAIR_ICE_LIMIT):
            result = self.send(viewers[0], "webrtc:ice",
                               self.signal(state, pairs[0], state["broadcaster_id"], candidate=ice(index)))
            self.assertTrue(result["ok"], f"第 {index + 1} 個 ICE 被拒：{result}")
        rejected = self.send(viewers[0], "webrtc:ice",
                             self.signal(state, pairs[0], state["broadcaster_id"], candidate=ice(999)))
        self.assertFalse(rejected["ok"])
        self.assertEqual(rejected.get("code"), "RATE_LIMITED")
        # 被拒的那一個不轉發。
        self.assertEqual(len(self.received(host, "webrtc:ice")), PAIR_ICE_LIMIT)

    def test_viewer_answer_limit_is_30_per_pair(self):
        host, state, viewers, pairs = self.paired(1)
        self.frozen_clock()
        answer = self.signal(state, pairs[0], state["broadcaster_id"], description=ANSWER)
        for number in range(1, PAIR_ANSWER_LIMIT + 1):
            result = self.send(viewers[0], "webrtc:answer", answer)
            self.assertTrue(result["ok"], f"第 {number} 個 answer 被拒：{result}")
        self.assertEqual(self.send(viewers[0], "webrtc:answer", answer).get("code"), "RATE_LIMITED")
        self.assertEqual(len(self.received(host, "webrtc:answer")), PAIR_ANSWER_LIMIT)

    def test_pair_window_slides_with_the_live_room_clock(self):
        host, state, viewers, pairs = self.paired(1)
        clock = self.frozen_clock()
        payload = self.signal(state, pairs[0], state["broadcaster_id"], candidate=ice(1))
        for _ in range(PAIR_ICE_LIMIT):
            self.assertTrue(self.send(viewers[0], "webrtc:ice", payload)["ok"])
        self.assertEqual(self.send(viewers[0], "webrtc:ice", payload).get("code"), "RATE_LIMITED")
        clock.advance(WINDOW_SECONDS - 0.5)
        self.assertEqual(self.send(viewers[0], "webrtc:ice", payload).get("code"), "RATE_LIMITED")
        clock.advance(0.5)
        self.assertTrue(self.send(viewers[0], "webrtc:ice", payload)["ok"])

    def test_each_pair_and_direction_has_its_own_quota(self):
        host, state, viewers, pairs = self.paired(2)
        self.frozen_clock()
        to_host = self.signal(state, pairs[0], state["broadcaster_id"], candidate=ice(1))
        for _ in range(PAIR_ICE_LIMIT):
            self.assertTrue(self.send(viewers[0], "webrtc:ice", to_host)["ok"])
        self.assertEqual(self.send(viewers[0], "webrtc:ice", to_host).get("code"), "RATE_LIMITED")
        # 同一對的反方向（主播 → 觀眾）與另一對都不受影響。
        self.assertTrue(self.send(host, "webrtc:ice",
                                  self.signal(state, pairs[0], pairs[0]["viewer_id"], candidate=ice(2)))["ok"])
        self.assertTrue(self.send(viewers[1], "webrtc:ice",
                                  self.signal(state, pairs[1], state["broadcaster_id"], candidate=ice(3)))["ok"])

    # ===== 驗證之前不建立任何狀態 =====

    def test_unpaired_stale_and_unknown_targets_are_rejected_without_growing_limit_state(self):
        host, state, viewers, pairs = self.paired(2)
        room = self.live_room()
        self.frozen_clock()
        first = pairs[0]
        self.assertTrue(self.send(host, "webrtc:ice",
                                  self.signal(state, first, first["viewer_id"], candidate=ice(0)))["ok"])
        self.assertEqual(set(room.signal_times), {first["connection_id"]})
        # 已連線、但沒有加入觀眾的連線：伺服器有它的 SID，沒有配對。
        lurker = self.connect_viewer()
        known = {state["broadcaster_id"], *(pair["viewer_id"] for pair in pairs)}
        (lurker_id,) = room.connected - known
        # 加入後又離開的觀眾：配對已移除。
        leaver, left_pair = self.join(host, state)
        leaver.disconnect(namespace=NS)
        self.received(host)
        cases = [
            ("未配對的連線", self.signal(state, first, lurker_id, candidate=ice(1))),
            ("已離開的觀眾", self.signal(state, left_pair, left_pair["viewer_id"], candidate=ice(2))),
            ("過期的 connection_id", {**self.signal(state, first, first["viewer_id"], candidate=ice(3)),
                                     "connection_id": str(uuid4())}),
            ("過期的 stream_id", {**self.signal(state, first, first["viewer_id"], candidate=ice(4)),
                                 "stream_id": str(uuid4())}),
            ("不存在的 target", self.signal(state, first, str(uuid4()), candidate=ice(5))),
        ]
        for label, payload in cases:
            with self.subTest(label):
                result = self.send(host, "webrtc:ice", payload)
                self.assertFalse(result["ok"])
                self.assertNotEqual(result.get("code"), "RATE_LIMITED")
        for index in range(300):
            result = self.send(host, "webrtc:ice",
                               self.signal(state, first, f"fake-{uuid4()}", candidate=ice(index)))
            self.assertFalse(result["ok"])
            self.assertNotEqual(result.get("code"), "RATE_LIMITED")
        # 被拒的訊號不建立紀錄，也不占用真實配對的額度：第一對還能再送到滿 120 個。
        self.assertEqual(set(room.signal_times), {first["connection_id"]})
        for index in range(1, PAIR_ICE_LIMIT):
            self.assertTrue(self.send(host, "webrtc:ice",
                                      self.signal(state, first, first["viewer_id"], candidate=ice(index)))["ok"])
        self.assertEqual(self.send(host, "webrtc:ice", self.signal(
            state, first, first["viewer_id"], candidate=ice(500))).get("code"), "RATE_LIMITED")
        for other in (viewers[1], lurker):
            self.assertEqual(self.received(other, "webrtc:ice"), [])
        self.assert_outer_limits_bounded(state)

    # ===== 清除時機 =====

    def test_pair_limit_records_are_cleared_on_leave_retry_and_stop(self):
        host, state, viewers, pairs = self.paired(3)
        room = self.live_room()
        self.frozen_clock()
        for pair in pairs:
            self.assertTrue(self.send(host, "webrtc:ice",
                                      self.signal(state, pair, pair["viewer_id"], candidate=ice(0)))["ok"])
        self.assertEqual(set(room.signal_times), {pair["connection_id"] for pair in pairs})
        # 觀眾斷線：只清除那一對。
        viewers[0].disconnect(namespace=NS)
        self.assertEqual(set(room.signal_times), {pairs[1]["connection_id"], pairs[2]["connection_id"]})
        # viewer:retry 換新 connection_id：舊紀錄清除，新配對從零開始。
        self.received(host)
        self.assertTrue(self.send(viewers[1], "viewer:retry")["ok"])
        renewed = self.received(host, "viewer:joined")
        self.assertEqual(len(renewed), 1)
        self.assertNotEqual(renewed[0]["connection_id"], pairs[1]["connection_id"])
        self.assertNotIn(pairs[1]["connection_id"], room.signal_times)
        for index in range(PAIR_ICE_LIMIT):
            self.assertTrue(self.send(host, "webrtc:ice", self.signal(
                state, renewed[0], renewed[0]["viewer_id"], candidate=ice(index)))["ok"])
        # 主播停播：全部清除。
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertEqual(room.signal_times, {})

    def test_host_disconnect_clears_all_pair_limit_records(self):
        host, state, viewers, pairs = self.paired(2)
        room = self.live_room()
        for pair in pairs:
            self.assertTrue(self.send(host, "webrtc:ice",
                                      self.signal(state, pair, pair["viewer_id"], candidate=ice(0)))["ok"])
        self.assertEqual(len(room.signal_times), 2)
        host.disconnect(namespace=NS)
        self.assertIsNone(room.stream_id)
        self.assertEqual(room.signal_times, {})


class SingleRoomSignalingLimitTests(SignalingScenarios, unittest.TestCase):
    """單房間模式：沒有外層每連線限流（維持現狀），只有每一對的上限。"""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.app = create_app({
            "TESTING": True, "SECRET_KEY": "stability-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "single-room.sqlite3"), "WEBRTC_STUN_URLS": "",
            "MULTIROOM_ENABLED": False, "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None,
        })
        self.host_http = login_user(self.app, "StabilityHost")
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def connect_host(self):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=self.host_http))

    def connect_viewer(self):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=self.app.test_client()))

    def live_room(self):
        return self.app.extensions["webrtc_room"]

    def assert_outer_limits_bounded(self, state):
        """單房間沒有外層每連線限流，沒有可增長的外層狀態。"""


class MultiroomSignalingLimitTests(SignalingScenarios, unittest.TestCase):
    """多房間模式：每連線的外層防洗版上限＋每一對的上限。"""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "rooms.sqlite3"
        config = {"TESTING": True, "SECRET_KEY": "stability-test-only-dummy-key", "DATABASE_BACKEND": "sqlite",
                  "SQLITE_PATH": str(path), "WEBRTC_STUN_URLS": "",
                  "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        create_app(config)
        channel_migration.apply(path, plan=channel_migration.check(path)["plan"],
                                backup=Path(temp.name) / "before-channels.sqlite3")
        room_migration.apply(path, plan=room_migration.check(path)["plan"],
                             backup=Path(temp.name) / "before-rooms.sqlite3")
        self.app = create_app({**config, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.host_http = login_user(self.app, "StabilityHost")
        self.slug = self.host_http.get("/api/channel/me").get_json()["slug"]
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        super().cleanup_clients()
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect_host(self):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=self.host_http,
                                               auth={"channel": self.slug}))

    def connect_viewer(self):
        return self.track(socketio.test_client(self.app, namespace=NS, flask_test_client=self.app.test_client(),
                                               auth={"channel": self.slug}))

    def live_room(self):
        return self.registry.contexts[self.slug].extensions["webrtc_room"]

    def assert_outer_limits_bounded(self, state):
        # 外層每連線限流只以連線 SID 計數，不會因 target_id 增加紀錄。
        binding = self.registry.binding(NS, state["broadcaster_id"])
        self.assertIsNotNone(binding)
        for event, limiter in binding.limits.items():
            self.assertLessEqual(len(limiter), 1, event)

    def test_outer_per_connection_limits_are_raised_only_for_signaling(self):
        self.assertEqual(RoomSocketIO.LIMITS["webrtc:ice"], (1200, 10))
        self.assertEqual(RoomSocketIO.LIMITS["webrtc:offer"], (120, 10))
        self.assertEqual(RoomSocketIO.LIMITS["webrtc:answer"], (120, 10))
        others = {event: value for event, value in RoomSocketIO.LIMITS.items()
                  if event not in {"webrtc:ice", "webrtc:offer", "webrtc:answer"}}
        self.assertEqual(others, {
            "viewer:retry": (10, 10), "broadcast:start": (5, 30), "broadcast:stop": (10, 10),
            "broadcast:media": (30, 10), "gift:send": (10, 5), "gift:sync": (10, 5),
            "points:claim": (5, 10), "poll:create": (5, 30), "poll:vote": (10, 5), "poll:close": (5, 10),
            # 即時字幕（PR #38）新增的事件；與 signaling 的上限調整無關。
            "caption:send": (60, 10),
        })


if __name__ == "__main__":
    unittest.main()
