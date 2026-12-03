"""Step 03 signaling 與 ICE 設定測試；不使用真實鏡頭或使用者的 SQLite。"""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest

from app import create_app, socketio
from tests.helpers import csrf_from, login_user
from webrtc import (
    MAX_CANDIDATE_LENGTH, MAX_SDP_LENGTH, MAX_TITLE_LENGTH, REACTION_CODES, REACTION_LIMIT,
    ice_servers_from_setting,
)


NS = "/webrtc"
# 觀看人數在每次加入／離開時廣播；只檢查其他事件的測試先濾掉它，人數另有專門測試。
COUNT_EVENT = "viewers:count"


class ForbiddenStore:
    """任何資料庫存取都視為失敗，用來證明表情反應不經過資料層。"""

    def __getattr__(self, name):
        raise AssertionError(f"表情反應不應存取資料庫：{name}")


class WebRTCTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config = {
            "TESTING": True, "SECRET_KEY": "webrtc-test-only-dummy-key",
            "DATABASE_BACKEND": "sqlite",
            "SQLITE_PATH": str(Path(directory.name) / "webrtc-test.sqlite3"),
            "WEBRTC_STUN_URLS": "stun:stun.example.test:19302,stuns:secure.example.test:5349",
        }
        self.app = create_app(self.config)
        self.clients = []
        self.addCleanup(self.disconnect_clients)

    def disconnect_clients(self):
        for client in self.clients:
            if client.is_connected(NS):
                client.disconnect(namespace=NS)

    def connect(self, *, authenticated=False):
        # 觀眾保持訪客，只有要開播的測試 Socket 使用真實登入流程。
        http_client = login_user(self.app) if authenticated else self.app.test_client()
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http_client)
        self.assertTrue(client.is_connected(NS))
        self.clients.append(client)
        return client

    def send(self, client, event, data=None):
        return client.emit(event, data, namespace=NS, callback=True)

    def events(self, client):
        """收到的完整事件（不含觀看人數）；保留名稱與 namespace，供需要比對順序的測試使用。"""
        return [item for item in client.get_received(NS) if item["name"] != COUNT_EVENT]

    def received(self, client, event=None):
        events = client.get_received(NS)
        return [item["args"][0] for item in events
                if (item["name"] != COUNT_EVENT if event is None else item["name"] == event)]

    def counts(self, client):
        return [payload["count"] for payload in self.received(client, COUNT_EVENT)]

    def start(self, client):
        result = self.send(client, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertTrue(result["ok"], result)
        return result["state"]

    def paired(self, count=1):
        host = self.connect(authenticated=True)
        self.received(host)
        state = self.start(host)
        self.received(host)
        viewers, pairs = [], []
        for _ in range(count):
            viewer = self.connect()
            self.received(viewer)
            self.assertTrue(self.send(viewer, "viewer:join")["ok"])
            prepared = self.received(viewer, "peer:prepare")
            self.assertEqual(len(prepared), 1)
            joined = self.received(host, "viewer:joined")
            self.assertEqual(len(joined), 1)
            self.assertEqual(prepared[0]["connection_id"], joined[0]["connection_id"])
            self.assertEqual(prepared[0]["peer_id"], state["broadcaster_id"])
            # viewer:joined 另附觀眾自選畫質（quality.py）；沒選過時為「自動」。其餘欄位就是配對的世代識別。
            self.assertEqual(joined[0].pop("quality"), "auto")
            viewers.append(viewer)
            pairs.append(joined[0])
        return host, state, viewers, pairs

    def signal(self, state, pair, target, **payload):
        return {
            "target_id": target, "stream_id": state["stream_id"],
            "connection_id": pair["connection_id"], **payload,
        }

    def test_connect_reports_waiting_and_single_broadcaster_is_enforced(self):
        host, other = self.connect(authenticated=True), self.connect(authenticated=True)
        waiting = self.received(host, "stream:state")[0]
        self.assertEqual(waiting, {
            "live": False, "broadcaster_id": None, "stream_id": None, "title": "",
            "host_name": "", "started_at": None,
            "camera_enabled": False, "mic_enabled": False, "screen_sharing": False,
            # #22 方案 A：主播斷線寬限的兩個欄位；沒有寬限時為 False／None。
            "reconnecting": False, "resume_deadline": None,
            # #72：直播分類，沒有直播時是預設「聊天」。
            "category": "chatting",
            # #80：直播延遲模式，沒有直播時是預設「低延遲」。
            "latency_mode": "low",
            # #108：AR 禮物特效，沒有直播時是關。
            "ar_effects": False,
            # #124：延遲量測模式，沒有直播時是關。
            "measure_mode": False,
            # #114：應援棒人海的總開關與顏色模式，沒有直播時是關、紫色。
            "crowd": {"enabled": False, "color": "purple"},
        })
        state = self.start(host)
        result = self.send(other, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertFalse(result["ok"])
        self.assertEqual(self.app.extensions["webrtc_room"].state(), state)
        duplicate = self.start(host)
        self.assertEqual(duplicate, state)

    def test_waiting_viewers_receive_state_before_pair_and_distinct_connections(self):
        viewers = [self.connect(), self.connect()]
        for viewer in viewers:
            self.received(viewer)
            self.assertTrue(self.send(viewer, "viewer:join")["ok"])
            self.assertEqual(self.received(viewer), [])
        host = self.connect(authenticated=True)
        self.received(host)
        state = self.start(host)
        connection_ids = set()
        for viewer in viewers:
            events = self.events(viewer)
            self.assertEqual([event["name"] for event in events], ["stream:state", "peer:prepare"])
            self.assertEqual(events[0]["args"][0], state)
            connection_ids.add(events[1]["args"][0]["connection_id"])
        self.assertEqual(len(connection_ids), 2)
        self.assertEqual(len(self.received(host, "viewer:joined")), 2)

    def test_offer_answer_and_candidates_only_reach_the_paired_peer(self):
        host, state, viewers, pairs = self.paired(2)
        first, second = viewers
        offer = {"type": "offer", "sdp": "v=0\r\ntest offer"}
        self.assertTrue(self.send(host, "webrtc:offer", self.signal(state, pairs[0], pairs[0]["viewer_id"], description=offer))["ok"])
        self.assertEqual(self.received(first, "webrtc:offer"), [{
            "sender_id": state["broadcaster_id"], "stream_id": state["stream_id"],
            "connection_id": pairs[0]["connection_id"], "description": offer,
        }])
        self.assertEqual(self.received(second), [])
        answer = {"type": "answer", "sdp": "v=0\r\ntest answer"}
        self.assertTrue(self.send(first, "webrtc:answer", self.signal(state, pairs[0], state["broadcaster_id"], description=answer))["ok"])
        self.assertEqual(self.received(host, "webrtc:answer")[0]["sender_id"], pairs[0]["viewer_id"])
        candidate = {"candidate": "candidate:test", "sdpMid": "0", "sdpMLineIndex": 0, "usernameFragment": "test"}
        for sender, receiver, target in ((host, first, pairs[0]["viewer_id"]), (first, host, state["broadcaster_id"])):
            result = self.send(sender, "webrtc:ice", self.signal(state, pairs[0], target, candidate=candidate))
            self.assertTrue(result["ok"])
            self.assertEqual(self.received(receiver, "webrtc:ice")[0]["candidate"], candidate)
        self.assertEqual(self.received(second), [])

    def test_end_of_candidates_accepts_null_and_empty_candidate(self):
        host, state, viewers, pairs = self.paired()
        for candidate in (None, {"candidate": "", "sdpMid": None, "sdpMLineIndex": None}):
            with self.subTest(candidate=candidate):
                result = self.send(host, "webrtc:ice", self.signal(state, pairs[0], pairs[0]["viewer_id"], candidate=candidate))
                self.assertTrue(result["ok"])
                self.assertEqual(self.received(viewers[0], "webrtc:ice")[0]["candidate"], candidate)

    def test_unregistered_cross_viewer_and_spoofed_signals_are_rejected(self):
        host, state, viewers, pairs = self.paired(2)
        intruder = self.connect()
        self.received(intruder)
        answer = {"type": "answer", "sdp": "v=0\r\n"}
        invalid = [
            (intruder, self.signal(state, pairs[0], state["broadcaster_id"], description=answer)),
            (viewers[0], self.signal(state, pairs[0], pairs[1]["viewer_id"], description=answer)),
            (viewers[0], self.signal(state, pairs[1], state["broadcaster_id"], description=answer)),
        ]
        for client, data in invalid:
            data["sender_id"] = state["broadcaster_id"]
            self.assertFalse(self.send(client, "webrtc:answer", data)["ok"])
        for client in (host, *viewers, intruder):
            self.assertEqual(self.received(client), [])

    def test_wrong_sdp_direction_and_stale_generations_are_rejected(self):
        host, state, viewers, pairs = self.paired()
        viewer, pair = viewers[0], pairs[0]
        offer, answer = {"type": "offer", "sdp": "v=0"}, {"type": "answer", "sdp": "v=0"}
        self.assertFalse(self.send(viewer, "webrtc:offer", self.signal(state, pair, state["broadcaster_id"], description=offer))["ok"])
        self.assertFalse(self.send(host, "webrtc:answer", self.signal(state, pair, pair["viewer_id"], description=answer))["ok"])
        for key in ("stream_id", "connection_id"):
            payload = self.signal(state, pair, pair["viewer_id"], description=offer)
            payload[key] = "stale-generation"
            self.assertFalse(self.send(host, "webrtc:offer", payload)["ok"])
        self.assertEqual(self.received(host), [])
        self.assertEqual(self.received(viewer), [])

    def test_malformed_signals_are_rejected_without_broadcast(self):
        host, state, viewers, pairs = self.paired()
        base = self.signal(state, pairs[0], pairs[0]["viewer_id"])
        invalid_offers = [None, [], {}, {**base, "description": None},
                          {**base, "description": {"type": "answer", "sdp": "v=0"}},
                          {**base, "description": {"type": "offer", "sdp": " "}},
                          {**base, "description": {"type": "offer", "sdp": "s" * (MAX_SDP_LENGTH + 1)}},
                          {**base, "description": {"type": "offer", "sdp": "\ud800"}}]
        for data in invalid_offers:
            with self.subTest(data=repr(data)[:100]):
                self.assertFalse(self.send(host, "webrtc:offer", data)["ok"])
        invalid_candidates = [[], "candidate", {}, {"candidate": 3}, {"candidate": "c"},
                              {"candidate": "c" * (MAX_CANDIDATE_LENGTH + 1)},
                              {"candidate": "c", "sdpMid": 2},
                              {"candidate": "c", "sdpMLineIndex": True},
                              {"candidate": "c", "sdpMLineIndex": -1},
                              {"candidate": "c", "usernameFragment": []}]
        self.assertFalse(self.send(host, "webrtc:ice", base)["ok"])
        for candidate in invalid_candidates:
            self.assertFalse(self.send(host, "webrtc:ice", {**base, "candidate": candidate})["ok"])
        self.assertEqual(self.received(viewers[0]), [])

    def test_viewer_retry_rotates_only_its_pair(self):
        host, state, viewers, pairs = self.paired(2)
        self.assertTrue(self.send(viewers[0], "viewer:retry")["ok"])
        events = self.events(host)
        self.assertEqual([event["name"] for event in events], ["viewer:left", "viewer:joined"])
        self.assertEqual(events[0]["args"][0], pairs[0])
        replacement = self.received(viewers[0], "peer:prepare")[0]
        self.assertNotEqual(replacement["connection_id"], pairs[0]["connection_id"])
        self.assertEqual(self.received(viewers[1]), [])
        self.assertEqual(self.app.extensions["webrtc_room"].pairs[pairs[1]["viewer_id"]], pairs[1]["connection_id"])
        stale = self.signal(state, pairs[0], state["broadcaster_id"], candidate=None)
        self.assertFalse(self.send(viewers[0], "webrtc:ice", stale)["ok"])

    def test_duplicate_join_is_idempotent_and_retry_requires_registration(self):
        host, state, viewers, pairs = self.paired()
        self.assertTrue(self.send(viewers[0], "viewer:join")["ok"])
        self.assertEqual(self.received(host), [])
        self.assertEqual(self.received(viewers[0]), [])
        stranger = self.connect()
        self.received(stranger)
        self.assertFalse(self.send(stranger, "viewer:retry")["ok"])
        self.assertFalse(self.send(host, "viewer:join")["ok"])

    def test_viewer_disconnect_removes_pair_and_notifies_host(self):
        host, state, viewers, pairs = self.paired()
        viewers[0].disconnect(namespace=NS)
        self.assertEqual(self.received(host, "viewer:left"), [pairs[0]])
        room = self.app.extensions["webrtc_room"]
        self.assertEqual(room.viewers, set())
        self.assertEqual(room.pairs, {})
        self.assertTrue(room.state()["live"])

    def test_host_disconnect_and_replacement_repair_waiting_viewers(self):
        host, previous, viewers, pairs = self.paired()
        host.disconnect(namespace=NS)
        stopped = self.received(viewers[0], "stream:state")[0]
        self.assertFalse(stopped["live"])
        self.assertEqual(self.app.extensions["webrtc_room"].pairs, {})
        new_host = self.connect(authenticated=True)
        self.received(new_host)
        restarted = self.start(new_host)
        self.assertNotEqual(restarted["stream_id"], previous["stream_id"])
        events = self.events(viewers[0])
        self.assertEqual([event["name"] for event in events], ["stream:state", "peer:prepare"])
        self.assertNotEqual(events[1]["args"][0]["connection_id"], pairs[0]["connection_id"])

    def test_stop_restart_rejects_old_messages_and_keeps_viewers(self):
        host, previous, viewers, pairs = self.paired()
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": previous["stream_id"]})["ok"])
        self.received(host)
        self.received(viewers[0])
        restarted = self.start(host)
        self.assertNotEqual(restarted["stream_id"], previous["stream_id"])
        self.assertFalse(self.send(host, "broadcast:stop", {"stream_id": previous["stream_id"]})["ok"])
        self.assertFalse(self.send(host, "webrtc:ice", self.signal(previous, pairs[0], pairs[0]["viewer_id"], candidate=None))["ok"])
        self.assertEqual(len(self.received(viewers[0], "peer:prepare")), 1)

    def test_only_current_broadcaster_can_update_media_or_stop(self):
        host, state, viewers, pairs = self.paired()
        flags = {"stream_id": state["stream_id"], "camera_enabled": False, "mic_enabled": False}
        self.assertFalse(self.send(viewers[0], "broadcast:media", flags)["ok"])
        self.assertFalse(self.send(viewers[0], "broadcast:stop", flags)["ok"])
        self.assertTrue(self.send(host, "broadcast:media", flags)["ok"])
        updated = self.received(viewers[0], "stream:state")[0]
        self.assertFalse(updated["camera_enabled"])
        self.assertFalse(updated["mic_enabled"])
        for invalid in (None, [], {}, {"camera_enabled": 1, "mic_enabled": True}):
            self.assertFalse(self.send(host, "broadcast:media", invalid)["ok"])
            self.assertFalse(self.send(viewers[0], "broadcast:start", invalid)["ok"])

    # ===== 螢幕分享狀態 =====
    def media(self, state, **flags):
        return {"stream_id": state["stream_id"], "camera_enabled": True, "mic_enabled": True, **flags}

    def test_screen_sharing_flag_reaches_viewers_without_new_pairing(self):
        host, state, viewers, pairs = self.paired(2)
        self.assertFalse(state["screen_sharing"], "每一場都從鏡頭開始")
        for viewer in viewers:
            self.received(viewer)
        self.assertTrue(self.send(host, "broadcast:media", self.media(state, screen_sharing=True))["ok"])
        for viewer in viewers:
            events = self.events(viewer)
            self.assertEqual([event["name"] for event in events], ["stream:state"], "只更新狀態，不重新配對")
            updated = events[0]["args"][0]
            self.assertTrue(updated["screen_sharing"])
            self.assertEqual(updated["stream_id"], state["stream_id"], "同一場，觀眾頁不會重新連線")
        self.assertTrue(self.app.extensions["webrtc_room"].state()["screen_sharing"])
        # 晚進來的觀眾一連線就知道正在分享螢幕。
        late = self.connect()
        self.assertTrue(self.received(late, "stream:state")[0]["screen_sharing"])

        # 沒給視為 False（舊版主播頁只送攝影機與麥克風）。
        self.assertTrue(self.send(host, "broadcast:media", self.media(state))["ok"])
        self.assertFalse(self.received(viewers[0], "stream:state")[-1]["screen_sharing"])

    def test_invalid_screen_sharing_flag_is_rejected_and_only_host_can_set_it(self):
        host, state, viewers, pairs = self.paired()
        room = self.app.extensions["webrtc_room"]
        self.received(viewers[0])
        for invalid in ("yes", 1, 0, None, [], {}):
            with self.subTest(screen_sharing=invalid):
                result = self.send(host, "broadcast:media", self.media(state, screen_sharing=invalid))
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"], "螢幕分享狀態格式不正確。")
        self.assertFalse(room.screen_sharing)
        self.assertEqual(self.received(viewers[0], "stream:state"), [], "格式錯誤時不廣播")
        self.assertFalse(self.send(viewers[0], "broadcast:media", self.media(state, screen_sharing=True))["ok"])
        self.assertFalse(room.screen_sharing, "觀眾不能設定")

    def test_screen_sharing_resets_on_stop_restart_and_host_disconnect(self):
        host, state, viewers, pairs = self.paired()
        room = self.app.extensions["webrtc_room"]
        self.assertTrue(self.send(host, "broadcast:media", self.media(state, screen_sharing=True))["ok"])
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertFalse(room.screen_sharing)
        self.assertFalse(self.received(viewers[0], "stream:state")[-1]["screen_sharing"])
        restarted = self.start(host)
        self.assertFalse(restarted["screen_sharing"], "重新開播從鏡頭開始")
        self.assertTrue(self.send(host, "broadcast:media", self.media(restarted, screen_sharing=True))["ok"])
        host.disconnect(namespace=NS)
        self.assertFalse(room.screen_sharing, "主播斷線時重設")
        self.assertFalse(room.state()["live"])

    def test_simultaneous_start_allows_only_one_broadcaster(self):
        clients = [self.connect(authenticated=True), self.connect(authenticated=True)]
        for client in clients:
            self.received(client)
        def claim(client):
            return self.send(client, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(claim, clients))
        self.assertEqual(sum(result["ok"] for result in results), 1)

    # ===== 表情反應 =====
    def react(self, client, code="heart"):
        return self.send(client, "reaction:send", {"reaction": code})

    def fake_clock(self, start=100.0):
        # 讓限流測試不依賴真實時間；回傳可修改的時間值。
        now = [start]
        self.app.extensions["webrtc_room"].clock = lambda: now[0]
        return now

    def test_guest_viewer_reaction_reaches_host_and_every_viewer(self):
        self.assertEqual(REACTION_CODES, {"heart", "laugh", "clap", "wow"})
        host, state, viewers, pairs = self.paired(2)
        now = self.fake_clock()
        for code in sorted(REACTION_CODES):
            # 每種代號間隔 1 秒，避免同一連線第 4 次觸發限流（限流另有專門測試）。
            now[0] += 1.0
            with self.subTest(code=code):
                self.assertEqual(self.react(viewers[0], code), {"ok": True})
                # 訪客送出後，主播、送出者自己與其他觀眾都收到同一個代號。
                for client in (host, *viewers):
                    self.assertEqual(self.events(client), [
                        {"name": "reaction:show", "args": [{"reaction": code}], "namespace": NS},
                    ])

    def test_reaction_is_rejected_when_not_live(self):
        viewers = [self.connect(), self.connect()]
        for viewer in viewers:
            self.received(viewer)
            self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        self.assertFalse(self.react(viewers[0])["ok"])
        host, state, live_viewers, pairs = self.paired()
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        for client in (host, *viewers, *live_viewers):
            self.received(client)
        self.assertFalse(self.react(live_viewers[0])["ok"])
        for client in (host, *viewers, *live_viewers):
            self.assertEqual(self.received(client, "reaction:show"), [])

    def test_invalid_reaction_payloads_are_rejected_without_broadcast(self):
        host, state, viewers, pairs = self.paired()
        invalid = [None, [], "heart", {}, {"reaction": None}, {"reaction": 1}, {"reaction": ["heart"]},
                   {"reaction": "fire"}, {"reaction": "❤️"}, {"reaction": "HEART"}, {"reaction": " heart"},
                   {"reaction": "__proto__"}, {"reaction": "h" * 10000}]
        for data in invalid:
            with self.subTest(data=repr(data)[:60]):
                self.assertFalse(self.send(viewers[0], "reaction:send", data)["ok"])
        for client in (host, *viewers):
            self.assertEqual(self.received(client), [])

    def test_reaction_rate_limit_uses_sliding_one_second_window(self):
        host, state, viewers, pairs = self.paired(2)
        now = self.fake_clock()
        self.assertEqual(REACTION_LIMIT, 3)
        # 0、0.5、0.9 秒通過；0.95 秒是 1 秒內第 4 次，直接丟掉。
        expected = [(0.0, True), (0.5, True), (0.9, True), (0.95, False),
                    # 1.0 秒時 0 秒那筆已滿 1 秒，可再送；1.2 秒時 0.5、0.9、1.0 仍在視窗內。
                    (1.0, True), (1.2, False), (1.49, False), (1.5, True)]
        for offset, allowed in expected:
            with self.subTest(offset=offset):
                now[0] = 100.0 + offset
                result = self.react(viewers[0])
                self.assertEqual(result["ok"], allowed, result)
                if not allowed:
                    self.assertEqual(result["code"], "RATE_LIMITED")
        accepted = sum(allowed for _, allowed in expected)
        for client in (host, *viewers):
            self.assertEqual(len(self.received(client, "reaction:show")), accepted)

    def test_reaction_rate_limit_is_per_connection(self):
        host, state, viewers, pairs = self.paired(2)
        self.fake_clock()
        first, second = viewers
        results = [self.react(first)["ok"] for _ in range(REACTION_LIMIT + 2)]
        self.assertEqual(results, [True] * REACTION_LIMIT + [False, False])
        # 第一位觀眾用完額度，第二位觀眾在同一秒仍有自己的額度。
        self.assertEqual([self.react(second, "clap")["ok"] for _ in range(REACTION_LIMIT)], [True] * REACTION_LIMIT)
        self.assertFalse(self.react(second, "clap")["ok"])
        self.assertEqual(len(self.received(host, "reaction:show")), REACTION_LIMIT * 2)

    def test_only_joined_viewers_can_react_and_disconnect_clears_rate_state(self):
        host, state, viewers, pairs = self.paired()
        stranger = self.connect()
        self.received(stranger)
        # 主播連線與尚未加入觀眾的連線都不能送出。
        self.assertFalse(self.react(host)["ok"])
        self.assertFalse(self.react(stranger)["ok"])
        for client in (host, *viewers, stranger):
            self.assertEqual(self.received(client, "reaction:show"), [])
        room = self.app.extensions["webrtc_room"]
        self.assertEqual(set(room.reaction_times), set())
        self.assertTrue(self.react(viewers[0])["ok"])
        self.assertEqual(len(room.reaction_times), 1)
        viewers[0].disconnect(namespace=NS)
        self.assertEqual(room.reaction_times, {})

    def test_reaction_does_not_touch_database(self):
        host, state, viewers, pairs = self.paired()
        saved = {name: self.app.extensions[name] for name in ("db_store", "chat_store")}
        self.addCleanup(self.app.extensions.update, saved)
        self.app.extensions.update({name: ForbiddenStore() for name in saved})
        self.assertEqual(self.react(viewers[0], "wow"), {"ok": True})
        self.assertEqual(self.received(host, "reaction:show"), [{"reaction": "wow"}])

    # ===== 觀看人數 =====
    def test_viewer_count_is_sent_on_connect_and_broadcast_on_join_and_leave(self):
        host = self.connect(authenticated=True)
        self.assertEqual(self.counts(host), [0], "連線時單獨收到目前人數")
        first = self.connect()
        self.assertEqual(self.counts(first), [0])
        self.assertEqual(self.counts(host), [], "只連線、尚未加入觀眾不算人數")
        self.assertTrue(self.send(first, "viewer:join")["ok"])
        for client in (host, first):
            self.assertEqual(self.counts(client), [1])
        second = self.connect()
        self.assertEqual(self.counts(second), [1])
        self.assertTrue(self.send(second, "viewer:join")["ok"])
        for client in (host, first, second):
            self.assertEqual(self.counts(client), [2])
        self.assertTrue(self.send(second, "viewer:join")["ok"])
        for client in (host, first, second):
            self.assertEqual(self.counts(client), [], "重複 join 不改變人數，也不重發")
        second.disconnect(namespace=NS)
        for client in (host, first):
            self.assertEqual(self.counts(client), [1])
        stranger = self.connect()
        self.received(stranger)
        stranger.disconnect(namespace=NS)
        for client in (host, first):
            self.assertEqual(self.counts(client), [], "未加入觀眾的連線離開不影響人數")

    def test_broadcaster_is_not_counted_and_waiting_viewers_still_count_after_stop(self):
        host, state, viewers, pairs = self.paired(2)
        late = self.connect()
        self.assertEqual(self.counts(late), [2], "訪客觀眾計入、主播不計入")
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertEqual(self.counts(host), [], "停播不改變人數")
        self.assertEqual(self.counts(self.connect()), [2], "留在頁面等待的觀眾仍算在內")

    def test_viewer_connection_that_starts_broadcast_leaves_the_audience(self):
        host = self.connect(authenticated=True)
        self.received(host)
        self.assertTrue(self.send(host, "viewer:join")["ok"])
        self.assertEqual(self.counts(host), [1])
        self.start(host)
        self.assertEqual(self.counts(host), [0])

    # ===== 直播標題 =====
    def start_with_title(self, client, title):
        return self.send(client, "broadcast:start", {"camera_enabled": True, "mic_enabled": True, "title": title})

    def test_title_is_normalized_kept_in_memory_and_sent_to_viewers(self):
        viewer = self.connect()
        self.received(viewer)
        self.assertTrue(self.send(viewer, "viewer:join")["ok"])
        host = self.connect(authenticated=True)
        self.received(host)
        result = self.start_with_title(host, "  期末\n Demo\t彩排  ")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["state"]["title"], "期末 Demo 彩排")
        self.assertEqual(self.received(viewer, "stream:state")[-1]["title"], "期末 Demo 彩排")
        self.assertEqual(self.received(self.connect(), "stream:state")[0]["title"], "期末 Demo 彩排",
                         "直播中才進來的觀眾也收到標題")
        # 直播中重送開播不會改掉標題。
        self.assertEqual(self.start_with_title(host, "另一個標題")["state"]["title"], "期末 Demo 彩排")
        self.assertEqual(self.app.extensions["webrtc_room"].title, "期末 Demo 彩排")

    def test_title_length_counts_unicode_characters(self):
        self.assertEqual(MAX_TITLE_LENGTH, 40)
        host = self.connect(authenticated=True)
        self.received(host)
        rejected = self.start_with_title(host, "😀" * 41)
        self.assertFalse(rejected["ok"])
        self.assertIn("40", rejected["error"])
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])
        accepted = self.start_with_title(host, "😀" * 40)
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(accepted["state"]["title"], "😀" * 40)

    def test_invalid_titles_are_rejected_and_blank_title_means_none(self):
        host = self.connect(authenticated=True)
        self.received(host)
        for title in (1, True, [], {"text": "標題"}, "標題\x00", "鈴聲\x07", "\ud800"):
            with self.subTest(title=repr(title)):
                self.assertFalse(self.start_with_title(host, title)["ok"])
        self.assertFalse(self.app.extensions["webrtc_room"].state()["live"])
        self.assertEqual(self.received(host, "stream:state"), [])
        for title in (None, " \n\t "):
            with self.subTest(title=repr(title)):
                state = self.start_with_title(host, title)["state"]
                self.assertEqual(state["title"], "")
                self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])

    def test_title_is_cleared_on_stop_broadcaster_disconnect_and_logout(self):
        room = self.app.extensions["webrtc_room"]
        host = self.connect(authenticated=True)
        self.received(host)
        state = self.start_with_title(host, "第一場")["state"]
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        self.assertEqual((room.title, room.state()["title"]), ("", ""))
        self.assertEqual(self.start(host)["title"], "", "下一場不帶標題時不沿用上一場")
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": room.stream_id})["ok"])
        self.assertTrue(self.start_with_title(host, "第二場")["ok"])
        host.disconnect(namespace=NS)
        self.assertEqual(room.title, "")
        http = login_user(self.app, username="登出主播")
        other = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        self.clients.append(other)
        self.assertTrue(self.start_with_title(other, "第三場")["ok"])
        self.assertEqual(http.post("/logout", data={"csrf_token": csrf_from(http, "/logout")}).status_code, 302)
        self.assertFalse(room.state()["live"])
        self.assertEqual(room.title, "")

    def test_home_page_shows_escaped_title_only_while_live(self):
        http = self.app.test_client()
        self.assertIn("目前沒有直播", http.get("/").get_data(as_text=True))
        host = self.connect(authenticated=True)
        self.received(host)
        state = self.start(host)
        page = http.get("/").get_data(as_text=True)
        # #78：沒有標題時顯示「{主播名稱} 的直播」（login_user 的預設帳號是「測試帳號」）。
        self.assertIn("測試帳號 的直播", page)
        self.assertNotIn("live-card-title", page)
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        state = self.start_with_title(host, "<b>期末</b> Demo")["state"]
        page = http.get("/").get_data(as_text=True)
        self.assertIn("&lt;b&gt;期末&lt;/b&gt; Demo", page)
        self.assertNotIn("<b>期末</b>", page)
        self.assertTrue(self.send(host, "broadcast:stop", {"stream_id": state["stream_id"]})["ok"])
        page = http.get("/").get_data(as_text=True)
        self.assertNotIn("期末", page)
        self.assertIn("目前沒有直播", page)

    def test_ice_endpoint_uses_backend_settings_and_is_not_cached(self):
        response = self.app.test_client().get("/api/ice")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "iceServers": [{"urls": ["stun:stun.example.test:19302", "stuns:secure.example.test:5349"]}],
            "iceTransportPolicy": "all",
        })
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertNotIn("SECRET_KEY", response.get_data(as_text=True))
        self.assertEqual(ice_servers_from_setting(""), [])
        self.assertEqual(ice_servers_from_setting("stun:localhost,stun:localhost"), [{"urls": ["stun:localhost"]}])

    def test_invalid_stun_configuration_fails_without_exposing_credentials(self):
        for value in (None, [], "https://example.test", "turn:example.test", "stun:user:secret@example.test",
                      "stun:example.test:0", "stun:example.test:65536", "stun:example.test?transport=udp",
                      "stun:[:::]:3478"):
            with self.subTest(value=value):
                with self.assertRaisesRegex(RuntimeError, "WEBRTC_STUN_URLS") as caught:
                    ice_servers_from_setting(value)
                self.assertNotIn("secret", str(caught.exception))

    def test_live_state_belongs_to_each_application(self):
        self.start(self.connect(authenticated=True))
        previous_room = self.app.extensions["webrtc_room"]
        self.disconnect_clients()
        second = create_app(self.config)
        self.assertIsNot(previous_room, second.extensions["webrtc_room"])
        self.assertFalse(second.extensions["webrtc_room"].state()["live"])


if __name__ == "__main__":
    unittest.main()
