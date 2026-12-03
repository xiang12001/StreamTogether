"""PR20：pages_v1 完整應用的雙主播、四觀眾整合；不代表真實影音驗收。"""

from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest

from app import create_app, socketio
import channel_migration
import channel_page_migration
import room_migration
from rooms import active_room, using_room
from tests.helpers import csrf_from, login_user
from tests.test_pinned_thumbnail import jpeg


NS = "/webrtc"
CHAT = "/chat"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class MultiroomIntegrationTests(unittest.TestCase):
    """Flask HTTP test_client、資料層與 Socket.IO handler；SDP／ICE 僅驗證路由邏輯。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="streamtogether-pr20-")
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.path = self.folder / "integration.sqlite3"
        self.config = {
            "TESTING": True, "SECRET_KEY": "pr20-test-only-dummy-key",
            "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
            "MULTIROOM_ENABLED": False, "DEFAULT_CHANNEL_SLUG": None,
            "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None,
            "STALE_POLL_RETRY_DELAY": None,
        }
        create_app(self.config)
        # 每次建立全新測試庫；不使用 PR19 驗收庫，也不重跑其遷移。
        for name, migration in (("channels", channel_migration), ("rooms", room_migration),
                                ("pages", channel_page_migration)):
            plan = migration.check(self.path)["plan"]
            migration.apply(self.path, plan=plan, backup=self.folder / f"before-{name}.sqlite3")
        self.app = create_app({**self.config, "MULTIROOM_ENABLED": True})
        self.assertTrue(self.app.config["CHANNEL_PAGES_ENABLED"])
        self.registry = self.app.extensions["room_registry"]
        self.names = ("IntegratedHostA", "IntegratedHostB", "IntegratedA1", "IntegratedA2",
                      "IntegratedB1", "IntegratedB2")
        self.http = [login_user(self.app, name) for name in self.names]
        self.slugs = [client.get("/api/channel/me").get_json()["slug"] for client in self.http[:2]]
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        self.flush_polls()
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)
        self.flush_polls()

    def flush_polls(self):
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect(self, room, user, namespace=NS):
        client = socketio.test_client(self.app, namespace=namespace,
                                     flask_test_client=self.http[user],
                                     auth={"channel": self.slugs[room]})
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    def send(self, client, event, data=None, namespace=NS):
        return client.emit(event, data, namespace=namespace, callback=True)

    def received(self, client, event=None, namespace=NS):
        return [item["args"][0] for item in client.get_received(namespace)
                if event is None or item["name"] == event]

    def drain(self):
        for client, namespace in self.clients:
            if client.is_connected(namespace):
                client.get_received(namespace)

    def context(self, room):
        return self.registry.contexts[self.slugs[room]]

    def start_all(self):
        self.hosts = [self.connect(room, room) for room in range(2)]
        self.states = []
        for room, host in enumerate(self.hosts):
            result = self.send(host, "broadcast:start", {**MEDIA, "title": f"Integrated room {room}"})
            self.assertTrue(result["ok"], result)
            self.states.append(result["state"])
        self.viewers = [[], []]
        self.chats = [[], []]
        self.pairs = [[], []]
        self.host_chats = [self.connect(room, room, CHAT) for room in range(2)]
        for room in range(2):
            for seat in range(2):
                user = 2 + room * 2 + seat
                viewer = self.connect(room, user)
                self.drain()
                self.assertTrue(self.send(viewer, "viewer:join")["ok"])
                [pair] = self.received(self.hosts[room], "viewer:joined")
                [prepared] = self.received(viewer, "peer:prepare")
                self.assertEqual(prepared["connection_id"], pair["connection_id"])
                self.assertEqual(prepared["peer_id"], self.states[room]["broadcaster_id"])
                self.viewers[room].append(viewer)
                self.pairs[room].append(pair)
                self.chats[room].append(self.connect(room, user, CHAT))
        self.drain()

    def signal(self, room, seat, target, **payload):
        return {"stream_id": self.states[room]["stream_id"],
                "connection_id": self.pairs[room][seat]["connection_id"],
                "target_id": target, **payload}

    def assert_only_signal(self, target, event):
        # 每個目標外的連線都應沒有任何新事件，而不只是沒有同名事件。
        for client, namespace in self.clients:
            if not client.is_connected(namespace):
                continue
            received = client.get_received(namespace)
            self.assertEqual([item["name"] for item in received], [event] if client is target else [],
                             (event, namespace, received))

    def directory(self):
        response = self.app.test_client().get("/api/channels?sort=viewers")
        self.assertEqual(response.status_code, 200)
        return {item["slug"]: item for item in response.get_json()["items"]}

    def parallel(self, operations):
        """同時釋放有限個不同連線的操作，等待有界；不依賴 sleep 的碰巧交錯。"""
        barrier = threading.Barrier(len(operations), timeout=10)
        results = [None] * len(operations)
        failures = [None] * len(operations)

        def execute(index, operation):
            try:
                barrier.wait()
                results[index] = operation()
            except BaseException as error:
                failures[index] = error

        # daemon worker 避免 executor.__exit__ 的無限 shutdown(wait=True)。
        workers = [threading.Thread(target=execute, args=(index, operation), daemon=True,
                                    name=f"pr20-operation-{index}")
                   for index, operation in enumerate(operations)]
        deadline = time.monotonic() + 20
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(max(0, deadline - time.monotonic()))
        self.assertFalse([worker.name for worker in workers if worker.is_alive()],
                         "多人操作未在 20 秒內完成，可能有死鎖。")
        for failure in failures:
            if failure is not None:
                raise failure
        return results

    def test_pages_ready_two_hosts_four_viewers_and_pair_scoped_signaling(self):
        self.start_all()
        self.assertEqual(set(self.directory()), set(self.slugs))
        self.assertEqual([self.directory()[slug]["viewers"] for slug in self.slugs], [2, 2])
        self.assertNotEqual(self.states[0]["stream_id"], self.states[1]["stream_id"])
        self.assertEqual(len({pair["connection_id"] for room in self.pairs for pair in room}), 4)
        for room in range(2):
            for user in range(2, 6):
                page = self.http[user].get("/channels/" + self.slugs[room])
                self.assertEqual(page.status_code, 200)
                self.assertIn(f'data-channel="{self.slugs[room]}"'.encode(), page.data)
            for seat, viewer in enumerate(self.viewers[room]):
                pair = self.pairs[room][seat]
                offer = self.signal(room, seat, pair["viewer_id"],
                                    description={"type": "offer", "sdp": "v=0"})
                self.assertTrue(self.send(self.hosts[room], "webrtc:offer", offer)["ok"])
                self.assert_only_signal(viewer, "webrtc:offer")
                answer = self.signal(room, seat, self.states[room]["broadcaster_id"],
                                     description={"type": "answer", "sdp": "v=0"})
                self.assertTrue(self.send(viewer, "webrtc:answer", answer)["ok"])
                self.assert_only_signal(self.hosts[room], "webrtc:answer")
                for sender, target, target_id in (
                    (viewer, self.hosts[room], self.states[room]["broadcaster_id"]),
                    (self.hosts[room], viewer, pair["viewer_id"]),
                ):
                    ice = self.signal(room, seat, target_id, candidate=None)
                    self.assertTrue(self.send(sender, "webrtc:ice", ice)["ok"])
                    self.assert_only_signal(target, "webrtc:ice")
        # 同房換配對、跨房換目標、跨場換 stream_id 都不能繞過檢查。
        forged = [
            (self.viewers[0][0], "webrtc:answer", self.signal(
                0, 1, self.states[0]["broadcaster_id"], description={"type": "answer", "sdp": "v=0"})),
            (self.hosts[0], "webrtc:offer", self.signal(
                0, 0, self.pairs[0][1]["viewer_id"], description={"type": "offer", "sdp": "v=0"})),
            (self.hosts[0], "webrtc:ice", self.signal(1, 0, self.pairs[1][0]["viewer_id"], candidate=None)),
            (self.viewers[0][0], "webrtc:ice", self.signal(
                1, 0, self.states[1]["broadcaster_id"], candidate=None)),
        ]
        for client, event, payload in forged:
            self.assertFalse(self.send(client, event, payload)["ok"])
        for client, namespace in self.clients:
            self.assertEqual(self.received(client, namespace=namespace), [])

    def test_four_viewers_chat_votes_pins_and_thumbnails_remain_independent(self):
        self.start_all()
        pinned_ids = {}
        for room in range(2):
            for seat in range(2):
                self.drain()
                content = f"room {room} seat {seat} <script>example</script>"
                result = self.send(self.chats[room][seat], "chat:send", {"content": content}, CHAT)
                self.assertTrue(result["ok"], result)
                for chat in [self.host_chats[room], *self.chats[room]]:
                    [message] = self.received(chat, "chat:message", CHAT)
                    self.assertEqual(message["content"], content)
                for chat in [self.host_chats[1 - room], *self.chats[1 - room]]:
                    self.assertEqual(self.received(chat, namespace=CHAT), [])
                for viewer in self.viewers[1 - room]:
                    self.assertEqual(self.received(viewer), [])
                if seat == 0:
                    pinned = self.send(self.hosts[room], "moderation:pin", {"message_id": result["message"]["id"]})
                    self.assertTrue(pinned["ok"], pinned)
                    pinned_ids[room] = result["message"]["id"]
                    self.assertEqual(self.context(room).extensions["chat_pinned"].message["id"], result["message"]["id"])
                    for chat in self.chats[1 - room]:
                        self.assertEqual(self.received(chat, namespace=CHAT), [])
        self.assertNotEqual(pinned_ids[0], pinned_ids[1])
        for room in range(2):
            self.assertEqual(self.context(room).extensions["chat_pinned"].message["id"], pinned_ids[room])
        polls = [self.send(host, "poll:create", {"question": f"room {room} poll", "options": ["Y", "N"]})
                 for room, host in enumerate(self.hosts)]
        self.assertTrue(all(poll["ok"] for poll in polls), polls)
        self.flush_polls()
        self.drain()
        for room in range(2):
            for seat in range(2):
                result = self.send(self.viewers[room][seat], "poll:vote",
                                   {"poll_id": polls[room]["poll_id"], "option_id": seat + 1})
                self.assertTrue(result["ok"], result)
            self.context(room).extensions["poll_change_notifier"].flush()
            [changed] = self.received(self.viewers[room][0], "poll:changed")
            self.assertEqual(changed["poll"]["id"], polls[room]["poll_id"])
            self.assertEqual(changed["poll"]["total"], 2)
            for viewer in self.viewers[1 - room]:
                self.assertEqual(self.received(viewer, "poll:changed"), [])
            self.drain()
            self.assertFalse(self.send(self.viewers[room][0], "poll:vote",
                                       {"poll_id": polls[1 - room]["poll_id"], "option_id": 1})["ok"])
            self.assertFalse(self.send(self.hosts[room], "poll:close",
                                       {"poll_id": polls[1 - room]["poll_id"]})["ok"])
            image = self.send(self.hosts[room], "broadcast:thumbnail",
                              {"stream_id": self.states[room]["stream_id"], "image": jpeg()})
            self.assertTrue(image["ok"], image)
            directory = self.directory()
            url = directory[self.slugs[room]]["thumbnail_url"]
            self.assertIn("channel=" + self.slugs[room], url)
            self.assertEqual(self.app.test_client().get(url).status_code, 200)
            wrong = url.replace(self.slugs[room], self.slugs[1 - room])
            self.assertEqual(self.app.test_client().get(wrong).status_code, 404)
        self.flush_polls()

    def test_gift_ledger_leaderboards_and_global_points_reconcile_across_rooms(self):
        self.start_all()
        operations = [lambda room=room, seat=seat: self.send(
            self.viewers[room][seat], "gift:send", {"gift": "rose", "receiver_id": self.context(1 - room).owner_user_id})
            for room in range(2) for seat in range(2)]
        results = self.parallel(operations)
        self.assertTrue(all(result["ok"] for result in results), results)
        self.assertEqual([result["balance"] for result in results], [990] * 4)
        for room in range(2):
            for viewer in self.viewers[room]:
                shows = self.received(viewer, "gift:show")
                self.assertEqual(len(shows), 2)
                self.assertEqual({show["sender"] for show in shows}, set(self.names[2 + room * 2:4 + room * 2]))
                sync = self.send(viewer, "gift:sync")
                self.assertTrue(sync["ok"], sync)
                self.assertEqual(sync["balance"], 990)
                self.assertEqual(sync["leaderboard"]["stream_id"], self.states[room]["stream_id"])
                self.assertEqual({entry["username"]: entry["total"] for entry in sync["leaderboard"]["entries"]},
                                 {name: 10 for name in self.names[2 + room * 2:4 + room * 2]})
            for chat in self.chats[room]:
                shows = self.received(chat, "chat:gift", CHAT)
                self.assertEqual(len(shows), 2)
                self.assertEqual({show["nickname"] for show in shows}, set(self.names[2 + room * 2:4 + room * 2]))
        with closing(sqlite3.connect(self.path)) as connection:
            for room in range(2):
                rows = connection.execute(
                    "SELECT receiver_id, price, balance_after FROM gift_transactions WHERE channel_id = ?",
                    (self.context(room).channel_id,)).fetchall()
                self.assertEqual(rows, [(self.context(room).owner_user_id, 10, 990)] * 2)
            self.assertEqual(connection.execute("SELECT SUM(price) FROM gift_transactions").fetchone()[0], 40)
            self.assertEqual(connection.execute("SELECT SUM(points) FROM users").fetchone()[0], 5960)
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        # 同一帳號切到 B 仍使用全站餘額；每日點數不可跨頻道重領。
        switched = self.connect(1, 2)
        self.assertEqual(self.send(switched, "gift:sync")["balance"], 990)
        claimed = self.send(self.viewers[0][0], "points:claim")
        self.assertTrue(claimed["ok"], claimed)
        duplicate = self.send(switched, "points:claim")
        self.assertEqual(duplicate["code"], "ALREADY_CLAIMED")
        self.assertEqual(self.send(switched, "gift:sync")["balance"], claimed["balance"])

    def test_owner_permissions_are_enforced_by_pages_and_all_host_controls(self):
        self.start_all()
        self.assertEqual(self.http[1].get("/broadcast?channel=" + self.slugs[0]).status_code, 403)
        owner_page = self.http[0].get("/studio", follow_redirects=True)
        self.assertEqual(owner_page.status_code, 200)
        self.assertIn(f'data-channel="{self.slugs[0]}"'.encode(), owner_page.data)
        other_host = self.connect(0, 1)
        viewer_a = self.viewers[0][0]
        controls = (
            ("broadcast:start", MEDIA),
            ("broadcast:stop", {"stream_id": self.states[0]["stream_id"]}),
            ("broadcast:media", {**MEDIA, "stream_id": self.states[0]["stream_id"]}),
            ("broadcast:title", {"stream_id": self.states[0]["stream_id"], "title": "forged"}),
            ("broadcast:thumbnail", {"stream_id": self.states[0]["stream_id"], "image": jpeg()}),
            ("poll:create", {"question": "forged", "options": ["Y", "N"]}),
        )
        self.drain()
        for client in (other_host, viewer_a):
            for event, payload in controls:
                result = self.send(client, event, payload)
                self.assertFalse(result["ok"], (event, result))
            result = self.send(client, "viewer:join", {"channel": self.slugs[1]})
            self.assertEqual(result["code"], "ROOM_IMMUTABLE")
        for room in range(2):
            self.assertEqual(self.context(room).extensions["webrtc_room"].stream_id, self.states[room]["stream_id"])
            self.assertEqual(self.context(room).extensions["webrtc_room"].title, f"Integrated room {room}")
        for viewer in self.viewers[1]:
            self.assertEqual(self.received(viewer), [])
        # 離線頻道也必須驗證所有權；不能只因為「已有主播」而碰巧拒絕冒用者。
        stopped = self.send(self.hosts[0], "broadcast:stop", {"stream_id": self.states[0]["stream_id"]})
        self.assertTrue(stopped["ok"], stopped)
        self.drain()
        for client in (other_host, viewer_a):
            denied = self.send(client, "broadcast:start", MEDIA)
            self.assertEqual(denied["code"], "CHANNEL_OWNER_REQUIRED")
            self.assertFalse(self.context(0).extensions["webrtc_room"].state()["live"])
        self.assertEqual(self.context(1).extensions["webrtc_room"].stream_id, self.states[1]["stream_id"])
        for viewer in self.viewers[1]:
            self.assertEqual(self.received(viewer), [])

    def test_cross_room_message_moderation_is_rejected_without_mutation(self):
        self.start_all()
        messages = []
        pins = []
        for room, host in enumerate(self.hosts):
            sent = self.send(self.chats[room][0], "chat:send", {"content": f"room {room} private message"}, CHAT)
            self.assertTrue(sent["ok"], sent)
            message = sent["message"]
            pinned = self.send(host, "moderation:pin", {"message_id": message["id"]})
            self.assertTrue(pinned["ok"], pinned)
            messages.append(message)
            pins.append(pinned["message"])

        message_ids = [message["id"] for message in messages]
        self.assertNotEqual(*message_ids)
        missing_id = max(message_ids) + 1
        self.drain()

        with closing(sqlite3.connect(self.path)) as connection:
            stored_messages = "SELECT * FROM messages ORDER BY id"
            stored_moderation = "SELECT * FROM message_moderations ORDER BY message_id"
            before_messages = connection.execute(stored_messages).fetchall()
            before_moderation = connection.execute(stored_moderation).fetchall()

            for room, host in enumerate(self.hosts):
                foreign_id = message_ids[1 - room]
                permissions = self.send(host, "moderation:sync")
                self.assertTrue(permissions["can_moderate"], permissions)
                # Reach the room-scoped lookup, past the current broadcast's ID range check.
                self.assertGreater(foreign_id, permissions["after_message_id"])
                for event in ("moderation:pin", "moderation:delete"):
                    with self.subTest(room=room, event=event):
                        rejected = self.send(host, event, {"message_id": foreign_id})
                        self.assertFalse(rejected["ok"], rejected)
                        self.assertEqual(rejected["code"], "NOT_FOUND")
                        self.assertEqual(rejected, self.send(host, event, {"message_id": missing_id}))
                        for client, namespace in self.clients:
                            self.assertEqual(client.get_received(namespace), [])
                        self.assertEqual(connection.execute(stored_messages).fetchall(), before_messages)
                        self.assertEqual(connection.execute(stored_moderation).fetchall(), before_moderation)

        for room, host in enumerate(self.hosts):
            [history] = self.received(self.connect(room, 2 + room * 2, CHAT), "chat:history", CHAT)
            self.assertEqual(history["messages"], [messages[room]])
            self.assertEqual(history["pinned"], pins[room])
            self.assertEqual(self.context(room).extensions["chat_pinned"].message, pins[room])
            deleted = self.send(host, "moderation:delete", {"message_id": message_ids[room]})
            self.assertTrue(deleted["ok"], deleted)

    def test_switch_refresh_reconnect_and_restart_release_only_the_old_generation(self):
        self.start_all()
        context_a, context_b = self.context(0), self.context(1)
        original_b = self.states[1]["stream_id"]
        original_pair = dict(self.pairs[0][0])
        for room in range(2):
            self.assertTrue(self.send(self.chats[room][1], "chat:send",
                                      {"content": f"history {room}"}, CHAT)["ok"])
        self.drain()
        # A → B → A：影音及聊天室 namespace 各自離開、重建。
        self.viewers[0][0].disconnect(namespace=NS)
        self.chats[0][0].disconnect(namespace=CHAT)
        self.assertNotIn(original_pair["viewer_id"], context_a.extensions["webrtc_room"].pairs)
        b_viewer, b_chat = self.connect(1, 2), self.connect(1, 2, CHAT)
        [b_history] = self.received(b_chat, "chat:history", CHAT)
        self.assertEqual([item["content"] for item in b_history["messages"]], ["history 1"])
        self.drain()
        self.assertTrue(self.send(b_viewer, "viewer:join")["ok"])
        self.assertEqual(self.directory()[self.slugs[0]]["viewers"], 1)
        self.assertEqual(self.directory()[self.slugs[1]]["viewers"], 3)
        b_viewer.disconnect(namespace=NS)
        b_chat.disconnect(namespace=CHAT)
        restored, restored_chat = self.connect(0, 2), self.connect(0, 2, CHAT)
        [a_history] = self.received(restored_chat, "chat:history", CHAT)
        self.assertEqual([item["content"] for item in a_history["messages"]], ["history 0"])
        self.drain()
        self.assertTrue(self.send(restored, "viewer:join")["ok"])
        [new_pair] = self.received(self.hosts[0], "viewer:joined")
        self.assertNotEqual(new_pair["connection_id"], original_pair["connection_id"])
        self.assertNotEqual(new_pair["viewer_id"], original_pair["viewer_id"])
        self.drain()
        stale = self.signal(0, 0, original_pair["viewer_id"], candidate=None)
        self.assertFalse(self.send(self.hosts[0], "webrtc:ice", stale)["ok"])
        self.assertEqual(self.received(restored), [])
        # 重新整理使用相同頻道 URL，新 socket 必須收到新歷史而非舊連線回覆。
        self.assertEqual(self.http[2].get("/channels/" + self.slugs[0]).status_code, 200)
        self.assertTrue(self.send(restored_chat, "chat:send", {"content": "after switch"}, CHAT)["ok"])
        self.drain()
        result = self.send(self.hosts[0], "broadcast:stop", {"stream_id": self.states[0]["stream_id"]})
        self.assertTrue(result["ok"], result)
        self.assertEqual(context_a.extensions["webrtc_room"].pairs, {})
        for viewer in self.viewers[1]:
            self.assertEqual(self.received(viewer), [])
        self.assertEqual(context_b.extensions["webrtc_room"].stream_id, original_b)
        self.assertEqual(set(self.directory()), {self.slugs[1]})
        self.drain()
        restarted = self.send(self.hosts[0], "broadcast:start", MEDIA)
        self.assertTrue(restarted["ok"], restarted)
        self.assertNotEqual(restarted["state"]["stream_id"], self.states[0]["stream_id"])
        self.assertEqual(len(context_a.extensions["webrtc_room"].pairs), 2)
        for viewer in self.viewers[1]:
            self.assertEqual(self.received(viewer), [])
        self.hosts[0].disconnect(namespace=NS)
        self.assertFalse(context_a.extensions["webrtc_room"].state()["live"])
        replacement = self.connect(0, 0)
        self.drain()
        self.assertTrue(self.send(replacement, "broadcast:start", MEDIA)["ok"])
        self.assertEqual(context_b.extensions["webrtc_room"].stream_id, original_b)
        self.assertEqual([self.directory()[slug]["viewers"] for slug in self.slugs], [2, 2])

    def test_parallel_votes_gifts_and_other_room_stop_preserve_integrity(self):
        self.start_all()
        polls = [self.send(host, "poll:create", {"question": f"Concurrent {room}", "options": ["Y", "N"]})
                 for room, host in enumerate(self.hosts)]
        self.assertTrue(all(poll["ok"] for poll in polls), polls)
        self.flush_polls()
        self.drain()
        votes = self.parallel([
            lambda room=room, seat=seat: self.send(self.viewers[room][seat], "poll:vote",
                {"poll_id": polls[room]["poll_id"], "option_id": seat + 1})
            for room in range(2) for seat in range(2)])
        self.assertTrue(all(vote["ok"] for vote in votes), votes)
        # A 停播同時，B 兩位觀眾仍能送禮與讀取投票；操作不共用 socket。
        results = self.parallel([
            lambda: self.send(self.hosts[0], "broadcast:stop", {"stream_id": self.states[0]["stream_id"]}),
            lambda: self.send(self.viewers[1][0], "gift:send", {"gift": "rose"}),
            lambda: self.send(self.viewers[1][1], "gift:send", {"gift": "cake"}),
            lambda: self.send(self.hosts[1], "poll:sync"),
        ])
        self.assertTrue(all(result["ok"] for result in results), results)
        self.flush_polls()
        poll_b = self.send(self.viewers[1][0], "poll:sync")["poll"]
        self.assertEqual(poll_b["id"], polls[1]["poll_id"])
        self.assertEqual(poll_b["total"], 2)
        self.assertIsNone(poll_b["closed_at"])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM poll_votes").fetchone()[0], 4)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM channel_active_polls").fetchone()[0], 1)
            rows = connection.execute("SELECT channel_id, SUM(price) FROM gift_transactions GROUP BY channel_id").fetchall()
            self.assertEqual(rows, [(self.context(1).channel_id, 60)])
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertTrue(self.context(1).extensions["webrtc_room"].state()["live"])

    def test_logout_and_final_disconnect_clear_bindings_pairs_and_background_tasks(self):
        self.start_all()
        # 真正建立一個 room-aware 背景工作，檢查 scope、定向輸出及計數回收。
        adapter = self.app.extensions["room_socketio"]
        seen = []
        context_a, context_b = self.context(0), self.context(1)

        def notify():
            seen.append(active_room())
            adapter.emit("test:pr20-room", {"room": "A"}, namespace=NS)

        with self.app.app_context(), using_room(context_a):
            task = adapter.start_background_task(notify)
        task.join(10)
        self.assertFalse(task.is_alive())
        self.assertEqual(seen, [context_a])
        self.assertEqual(context_a.tasks, 0)
        for viewer in self.viewers[0]:
            self.assertEqual(self.received(viewer, "test:pr20-room"), [{"room": "A"}])
        for viewer in self.viewers[1]:
            self.assertEqual(self.received(viewer), [])
        self.drain()
        response = self.http[0].post("/logout", data={"csrf_token": csrf_from(self.http[0], "/logout")})
        self.assertEqual(response.status_code, 302)
        self.assertFalse(self.host_chats[0].is_connected(CHAT))
        self.assertFalse(context_a.extensions["webrtc_room"].state()["live"])
        self.assertTrue(context_b.extensions["webrtc_room"].state()["live"])
        self.assertFalse(self.send(self.hosts[0], "broadcast:start", MEDIA)["ok"])
        for viewer in self.viewers[1]:
            self.assertEqual(self.received(viewer), [])
        self.cleanup_clients()
        self.assertEqual(self.registry.bindings, {})
        self.assertEqual(self.registry.contexts, {})
        self.assertIsNone(active_room())
        for context in (context_a, context_b):
            room = context.extensions["webrtc_room"]
            self.assertEqual(context.members, 0)
            self.assertEqual(context.tasks, 0)
            self.assertTrue(all(not sids for sids in context.sids.values()))
            self.assertEqual(room.connected, set())
            self.assertEqual(room.viewers, set())
            self.assertEqual(room.pairs, {})
            self.assertEqual(room.viewer_quality, {})
            self.assertEqual(room.reaction_times, {})
            self.assertFalse(context.extensions["poll_change_notifier"].pending)


if __name__ == "__main__":
    unittest.main()
