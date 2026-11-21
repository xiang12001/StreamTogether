"""雙主播／雙群觀眾：真實 Socket.IO 事件，隔離 SQLite，不開實體影音。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

from app import create_app, socketio
import channel_migration
import room_migration
from rooms import active_room, using_room
from tests.helpers import csrf_from, login_user
from tests.test_pinned_thumbnail import jpeg


NS = "/webrtc"
CHAT = "/chat"
MEDIA = {"camera_enabled": True, "mic_enabled": True}


class MultiroomTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "rooms.sqlite3"
        self.config = {"TESTING": True, "SECRET_KEY": "rooms-test-only-dummy-key",
                       "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
                       "WEBRTC_STUN_URLS": "", "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        create_app(self.config)
        channel_migration.apply(self.path, plan=channel_migration.check(self.path)["plan"],
                                backup=Path(self.temp.name) / "before-channels.sqlite3")
        room_migration.apply(self.path, plan=room_migration.check(self.path)["plan"],
                             backup=Path(self.temp.name) / "before-rooms.sqlite3")
        self.app = create_app({**self.config, "MULTIROOM_ENABLED": True})
        self.registry = self.app.extensions["room_registry"]
        self.http = [login_user(self.app, name) for name in ("HostA", "HostB", "ViewerA", "ViewerB")]
        self.channels = [self.http[i].get("/api/channel/me").get_json()["slug"] for i in range(2)]
        self.clients = []
        self.addCleanup(self.cleanup_clients)

    def cleanup_clients(self):
        for client, namespace in reversed(self.clients):
            if client.is_connected(namespace):
                client.disconnect(namespace=namespace)
        for context in self.registry.snapshot():
            context.extensions["poll_change_notifier"].flush()

    def connect(self, room=0, user=None, namespace=NS, auth=None):
        client = socketio.test_client(self.app, namespace=namespace,
                                     flask_test_client=self.http[user] if user is not None else self.app.test_client(),
                                     auth=auth if auth is not None else {"channel": self.channels[room]})
        self.assertTrue(client.is_connected(namespace))
        self.clients.append((client, namespace))
        return client

    def send(self, client, event, data=None, namespace=NS):
        return client.emit(event, data, namespace=namespace, callback=True)

    def received(self, client, event=None, namespace=NS):
        return [item["args"][0] for item in client.get_received(namespace) if event is None or item["name"] == event]

    def drain(self):
        for client, ns in self.clients:
            if client.is_connected(ns):
                client.get_received(ns)

    def live(self):
        self.hosts = [self.connect(i, i) for i in range(2)]
        self.states = [self.send(host, "broadcast:start", {**MEDIA, "title": f"Room {i}"})["state"]
                       for i, host in enumerate(self.hosts)]
        self.viewers = [self.connect(i, i + 2) for i in range(2)]
        self.pairs = []
        self.drain()
        for i, viewer in enumerate(self.viewers):
            self.assertTrue(self.send(viewer, "viewer:join")["ok"])
            self.pairs.append(self.received(self.hosts[i], "viewer:joined")[0])
        self.drain()

    def signal(self, room, target, **payload):
        return {"stream_id": self.states[room]["stream_id"],
                "connection_id": self.pairs[room]["connection_id"], "target_id": target, **payload}

    def context(self, room):
        return self.registry.contexts[self.channels[room]]

    def test_two_hosts_and_viewer_counts_are_independent(self):
        self.live()
        for i in range(2):
            context = self.context(i)
            self.assertEqual(context.extensions["webrtc_room"].broadcaster_user_id, context.owner_user_id)
            self.assertEqual(len(context.extensions["webrtc_room"].viewers), 1)
        self.assertIsNot(self.context(0).extensions["webrtc_room"], self.context(1).extensions["webrtc_room"])
        extra = self.connect(0)
        self.drain()
        self.send(extra, "viewer:join")
        self.assertEqual(self.received(self.viewers[0], "viewers:count"), [{"count": 2}])
        self.assertEqual(self.received(self.viewers[1]), [])

    def test_host_owner_checks_and_payload_scope_forgery(self):
        outsider = self.connect(0, 1)
        result = self.send(outsider, "broadcast:start", MEDIA)
        self.assertEqual(result["code"], "CHANNEL_OWNER_REQUIRED")
        guest = self.connect(0)
        self.assertEqual(self.send(guest, "broadcast:start", MEDIA)["code"], "AUTH_REQUIRED")
        for key, value in (("channel_id", 123), ("channel", self.channels[1]), ("room", self.channels[1])):
            self.assertEqual(self.send(outsider, "viewer:join", {key: value})["code"], "ROOM_IMMUTABLE")
        self.assertIsNone(self.context(0).extensions["webrtc_room"].broadcaster_id)

    def test_unknown_missing_reserved_or_id_auth_is_refused(self):
        for auth in (None, {}, {"channel": "not-a-channel"}, {"channel": "legacy-room"},
                     {"channel_id": 1}, {"channel": self.channels[0], "role": "host"}, {"channel": "../api"}):
            with self.subTest(auth=auth):
                client = socketio.test_client(self.app, namespace=NS, auth=auth)
                self.assertFalse(client.is_connected(NS))
        self.assertEqual(self.registry.bindings, {})

    def test_offer_answer_and_ice_only_reach_the_paired_room(self):
        self.live()
        for i in range(2):
            offer = self.signal(i, self.pairs[i]["viewer_id"], description={"type": "offer", "sdp": "v=0"})
            self.assertTrue(self.send(self.hosts[i], "webrtc:offer", offer)["ok"])
            self.assertEqual(len(self.received(self.viewers[i], "webrtc:offer")), 1)
            self.assertEqual(self.received(self.viewers[1 - i]), [])
            answer = self.signal(i, self.states[i]["broadcaster_id"], description={"type": "answer", "sdp": "v=0"})
            self.assertTrue(self.send(self.viewers[i], "webrtc:answer", answer)["ok"])
            self.assertEqual(len(self.received(self.hosts[i], "webrtc:answer")), 1)
            self.assertEqual(self.received(self.hosts[1 - i]), [])
            ice = self.signal(i, self.states[i]["broadcaster_id"], candidate=None)
            self.assertTrue(self.send(self.viewers[i], "webrtc:ice", ice)["ok"])
            self.assertEqual(len(self.received(self.hosts[i], "webrtc:ice")), 1)
        for event, description in (("webrtc:offer", {"description": {"type": "offer", "sdp": "v=0"}}),
                                   ("webrtc:ice", {"candidate": None})):
            forged = self.signal(1, self.pairs[1]["viewer_id"], **description)
            self.assertFalse(self.send(self.hosts[0], event, forged)["ok"])
        self.assertFalse(self.send(self.viewers[0], "webrtc:answer", self.signal(
            1, self.states[1]["broadcaster_id"], description={"type": "answer", "sdp": "v=0"}))["ok"])
        self.assertEqual(self.received(self.viewers[1]), [])

    def test_chat_history_danmaku_and_xss_are_scoped(self):
        self.live()
        chats = [self.connect(i, i + 2, CHAT) for i in range(2)]
        self.drain()
        text = '<img src=x onerror="alert(1)">'
        sent = self.send(chats[0], "chat:send", {"content": text}, CHAT)
        self.assertTrue(sent["ok"])
        self.assertEqual(self.received(chats[0], "chat:message", CHAT)[0]["content"], text)
        self.assertEqual(self.received(chats[1], namespace=CHAT), [])
        self.assertEqual(len(self.received(self.viewers[0], "danmaku:show")), 1)
        self.assertEqual(self.received(self.viewers[1]), [])
        for i in range(2):
            late = self.connect(i, namespace=CHAT)
            history = self.received(late, "chat:history", CHAT)[0]["messages"]
            self.assertEqual([m["content"] for m in history], [text] if i == 0 else [])
            self.assertFalse(any("channel_id" in m or "user_id" in m for m in history))

    def test_two_polls_votes_results_and_stop_are_scoped(self):
        self.live()
        polls = [self.send(host, "poll:create", {"question": f"Room{i}", "options": ["A", "B"]})
                 for i, host in enumerate(self.hosts)]
        self.assertTrue(all(p["ok"] for p in polls), polls)
        for i in range(2):
            result = self.send(self.viewers[i], "poll:vote", {"poll_id": polls[i]["poll_id"], "option_id": 1})
            self.assertTrue(result["ok"], result)
            self.context(i).extensions["poll_change_notifier"].flush()
            self.assertEqual(self.received(self.viewers[i], "poll:changed")[0]["poll"]["id"], polls[i]["poll_id"])
            self.assertEqual(self.received(self.viewers[1 - i]), [])
        self.assertFalse(self.send(self.viewers[0], "poll:vote", {"poll_id": polls[1]["poll_id"], "option_id": 2})["ok"])
        self.assertFalse(self.send(self.hosts[0], "poll:close", {"poll_id": polls[1]["poll_id"]})["ok"])
        self.assertTrue(self.send(self.hosts[0], "broadcast:stop", {"stream_id": self.states[0]["stream_id"]})["ok"])
        b = self.send(self.viewers[1], "poll:sync")
        self.assertTrue(b["can_vote"] is False)  # 已投過，結果仍開放、保留該房的票。
        self.assertEqual(b["poll"]["id"], polls[1]["poll_id"])
        self.assertIsNone(b["poll"]["closed_at"])
        self.assertEqual(b["poll"]["total"], 1)

    def test_pin_delete_and_message_ids_cannot_cross_rooms(self):
        self.live()
        chats = [self.connect(i, i + 2, CHAT) for i in range(2)]
        messages = [self.send(chats[i], "chat:send", {"content": f"Message{i}"}, CHAT)["message"] for i in range(2)]
        self.drain()
        self.assertTrue(self.send(self.hosts[0], "moderation:pin", {"message_id": messages[0]["id"]})["ok"])
        self.assertEqual(len(self.received(chats[0], "chat:pinned", CHAT)), 1)
        self.assertEqual(self.received(chats[1], namespace=CHAT), [])
        for event in ("moderation:pin", "moderation:delete"):
            self.assertFalse(self.send(self.hosts[0], event, {"message_id": messages[1]["id"]})["ok"])
        self.assertTrue(self.send(self.hosts[1], "moderation:pin", {"message_id": messages[1]["id"]})["ok"])
        self.drain()
        self.assertTrue(self.send(self.hosts[0], "moderation:delete", {"message_id": messages[0]["id"]})["ok"])
        self.assertIsNone(self.context(0).extensions["chat_pinned"].message)
        self.assertEqual(self.context(1).extensions["chat_pinned"].message["id"], messages[1]["id"])
        self.assertEqual(self.received(chats[1], namespace=CHAT), [])

    def test_gifts_ledger_points_and_leaderboards_are_scoped(self):
        self.live()
        chats = [self.connect(i, namespace=CHAT) for i in range(2)]
        self.drain()
        result = self.send(self.viewers[0], "gift:send", {"gift": "rose", "receiver_id": self.context(1).owner_user_id})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["balance"], 990)
        self.assertEqual(self.received(self.viewers[1]), [])
        self.assertEqual(self.received(chats[1], namespace=CHAT), [])
        self.assertEqual(self.send(self.viewers[1], "gift:sync")["balance"], 1000)
        self.assertEqual(self.send(self.viewers[1], "gift:sync")["leaderboard"]["entries"], [])
        with closing(sqlite3.connect(self.path)) as connection:
            row = connection.execute("SELECT channel_id, receiver_id, price FROM gift_transactions").fetchone()
            self.assertEqual(row, (self.context(0).channel_id, self.context(0).owner_user_id, 10))
        same_account_other_room = self.connect(1, 2)
        first = self.send(self.viewers[0], "points:claim")
        second = self.send(same_account_other_room, "points:claim")
        self.assertTrue(first["ok"])
        self.assertEqual(second["code"], "ALREADY_CLAIMED")

    def test_thumbnail_title_latency_quality_and_reactions_are_scoped(self):
        self.live()
        self.assertTrue(self.send(self.hosts[0], "broadcast:title", {"stream_id": self.states[0]["stream_id"], "title": "<b>RoomA</b>"})["ok"])
        self.assertEqual(self.received(self.viewers[1]), [])
        image = self.send(self.hosts[0], "broadcast:thumbnail", {"stream_id": self.states[0]["stream_id"], "image": jpeg()})
        self.assertTrue(image["ok"], image)
        a_url = f'/api/live/thumbnail?channel={self.channels[0]}&v={image["version"]}'
        b_url = f'/api/live/thumbnail?channel={self.channels[1]}&v={image["version"]}'
        self.assertEqual(self.app.test_client().get(a_url).status_code, 200)
        self.assertEqual(self.app.test_client().get(b_url).status_code, 404)
        latency = self.send(self.hosts[0], "latency:start", {"stream_id": self.states[0]["stream_id"], "clock_error_ms": 1})
        self.assertTrue(latency["ok"], latency)
        self.assertEqual(self.received(self.viewers[1]), [])
        self.assertTrue(self.send(self.viewers[0], "quality:set", {"quality": "low"})["ok"])
        self.assertEqual(self.received(self.hosts[1]), [])
        report = self.signal(1, self.pairs[1]["viewer_id"], quality="low", applied=True)
        self.assertFalse(self.send(self.hosts[0], "quality:report", report)["ok"])
        self.assertTrue(self.send(self.viewers[0], "reaction:send", {"reaction": "heart"})["ok"])
        self.assertEqual(self.received(self.viewers[1]), [])

    def test_stop_restart_and_disconnect_do_not_touch_other_room(self):
        self.live()
        previous = dict(self.states[0])
        self.send(self.hosts[0], "broadcast:stop", {"stream_id": previous["stream_id"]})
        self.assertEqual(self.received(self.viewers[1]), [])
        restarted = self.send(self.hosts[0], "broadcast:start", MEDIA)
        self.assertTrue(restarted["ok"])
        self.assertNotEqual(restarted["state"]["stream_id"], previous["stream_id"])
        self.assertFalse(self.send(self.hosts[0], "webrtc:ice", self.signal(0, self.pairs[0]["viewer_id"], candidate=None))["ok"])
        self.drain()
        self.hosts[0].disconnect(namespace=NS)
        self.assertEqual(self.received(self.viewers[1]), [])
        self.assertEqual(self.context(1).extensions["webrtc_room"].stream_id, self.states[1]["stream_id"])
        replacement = self.connect(0, 0)
        self.drain()
        self.assertTrue(self.send(replacement, "broadcast:start", MEDIA)["ok"])
        self.assertEqual(self.received(self.viewers[1]), [])

    def test_secondary_host_tab_disconnect_does_not_stop_publisher(self):
        self.live()
        secondary = self.connect(0, 0)
        self.drain()
        secondary.disconnect(namespace=NS)
        self.assertEqual(self.received(self.viewers[0]), [])
        self.assertTrue(self.context(0).extensions["webrtc_room"].state()["live"])

    def test_background_scope_is_captured_and_task_counter_released(self):
        self.live()
        adapter = self.app.extensions["room_socketio"]
        started, finish = threading.Event(), threading.Event()
        seen = []

        def work():
            seen.append(active_room())
            started.set()
            if not finish.wait(5):
                raise AssertionError("background task timed out")
            adapter.emit("test:room-only", {"ok": True}, namespace=NS)

        context = self.context(0)
        with self.app.app_context(), using_room(context):
            task = adapter.start_background_task(work)
        try:
            self.assertTrue(started.wait(5))
            self.assertEqual(context.tasks, 1)
        finally:
            finish.set()
            task.join(5)
        self.assertEqual(context.tasks, 0)
        self.assertEqual(seen, [context])
        self.assertEqual(self.received(self.viewers[0], "test:room-only"), [{"ok": True}])
        self.assertEqual(self.received(self.viewers[1]), [])
        with self.app.app_context(), using_room(context), patch.object(adapter.raw, "start_background_task", side_effect=RuntimeError("test-only-start-failure")):
            with self.assertRaises(RuntimeError):
                adapter.start_background_task(lambda: None)
        self.assertEqual(context.tasks, 0)

    def test_bind_uses_current_generation_after_idle_context_was_replaced(self):
        with self.app.app_context():
            old = self.registry.get(self.channels[0])
            self.registry.contexts.pop(self.channels[0])
            current = self.registry.get(self.channels[0])
            binding = self.registry.bind(NS, "test-only-race-sid", old)
            self.assertIs(binding.context, current)
            self.registry.unbind(NS, "test-only-race-sid", binding)
        self.assertEqual(self.registry.bindings, {})

    def test_sender_limits_survive_extra_tabs_and_are_room_local(self):
        self.live()
        context = self.context(0)
        limiter = context.extensions["write_limiter"]
        limiter.limit = 1
        tab_a = self.connect(0, 2, CHAT)
        tab_b = self.connect(0, 2, CHAT)
        self.assertTrue(self.send(tab_a, "chat:send", {"content": "first"}, CHAT)["ok"])
        self.assertEqual(self.send(tab_b, "chat:send", {"content": "second"}, CHAT)["code"], "RATE_LIMITED")
        other = self.connect(1, 2, CHAT)
        self.assertTrue(self.send(other, "chat:send", {"content": "other room"}, CHAT)["ok"])

    def test_viewer_switch_disconnects_old_pair_and_cleans_bindings(self):
        self.live()
        old_pair = self.pairs[0]["viewer_id"]
        self.viewers[0].disconnect(namespace=NS)
        self.assertNotIn(old_pair, self.context(0).extensions["webrtc_room"].pairs)
        switched = self.connect(1, 2)
        self.drain()
        self.assertTrue(self.send(switched, "viewer:join")["ok"])
        self.assertEqual(self.received(self.hosts[0]), [])
        self.assertEqual(len(self.context(1).extensions["webrtc_room"].viewers), 2)

    def test_logout_revokes_only_that_host_and_stale_socket_writes(self):
        self.live()
        chat_a = self.connect(0, 0, CHAT)
        self.drain()
        response = self.http[0].post("/logout", data={"csrf_token": csrf_from(self.http[0], "/logout")})
        self.assertEqual(response.status_code, 302)
        self.assertFalse(chat_a.is_connected(CHAT))
        self.assertFalse(self.context(0).extensions["webrtc_room"].state()["live"])
        self.assertTrue(self.context(1).extensions["webrtc_room"].state()["live"])
        self.assertEqual(self.received(self.viewers[1]), [])
        self.assertFalse(self.send(self.hosts[0], "broadcast:start", MEDIA)["ok"])

    def test_parallel_poll_and_gift_writes_keep_channel_and_account_integrity(self):
        self.live()
        with ThreadPoolExecutor(max_workers=2) as pool:
            polls = list(pool.map(lambda i: self.send(self.hosts[i], "poll:create", {"question": f"Q{i}", "options": ["Y", "N"]}), range(2)))
        self.assertTrue(all(result["ok"] for result in polls), polls)
        with ThreadPoolExecutor(max_workers=2) as pool:
            gifts = list(pool.map(lambda i: self.send(self.viewers[i], "gift:send", {"gift": "rose"}), range(2)))
        self.assertTrue(all(result["ok"] for result in gifts), gifts)
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM channel_active_polls").fetchone()[0], 2)
            self.assertEqual(connection.execute("SELECT COUNT(DISTINCT channel_id) FROM gift_transactions").fetchone()[0], 2)
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_queued_operation_after_disconnect_is_rejected(self):
        client = self.connect(0, 2, CHAT)
        binding = next(binding for (ns, _), binding in self.registry.bindings.items() if ns == CHAT)
        # 模擬事件先查到 binding，disconnect 已完成才取得連線鎖。
        client.disconnect(namespace=CHAT)
        with patch.object(self.registry, "binding", return_value=binding):
            handler = socketio.server.handlers[CHAT]["chat:send"].__wrapped__
            with self.app.test_request_context("/socket.io"):
                from flask import request
                request.sid = "test-only-disconnected-sid"
                request.namespace = CHAT
                result = handler({"content": "不能寫入"})
        self.assertFalse(result["ok"])

    def test_reconnect_cleanup_and_contextvar_reset(self):
        for _ in range(10):
            client = self.connect(0)
            self.send(client, "latency:clock")
            client.disconnect(namespace=NS)
        self.assertEqual(self.registry.bindings, {})
        self.assertEqual(self.registry.contexts, {})
        self.assertIsNone(active_room())

    def test_cleanup_exception_still_unbinds_and_marks_connection_inactive(self):
        client = self.connect(0)
        binding = next(iter(self.registry.bindings.values()))
        original = self.app.extensions["quality_connection_closed"]

        def failed_cleanup(sid):
            raise RuntimeError("test-only-cleanup-failure")

        self.app.extensions["quality_connection_closed"] = failed_cleanup
        try:
            with self.assertRaises(RuntimeError):
                client.disconnect(namespace=NS)
        finally:
            self.app.extensions["quality_connection_closed"] = original
        self.assertFalse(binding.active)
        self.assertEqual(binding.context.members, 0)
        self.assertEqual(self.registry.bindings, {})
        self.assertEqual(self.registry.contexts, {})

    def test_default_channel_compatibility_and_http_owner_permissions(self):
        self.app.config["DEFAULT_CHANNEL_SLUG"] = self.channels[0]
        client = socketio.test_client(self.app, namespace=NS)
        self.assertTrue(client.is_connected(NS))
        self.clients.append((client, NS))
        self.assertEqual(self.http[0].get("/broadcast").status_code, 200)
        self.assertEqual(self.http[1].get("/broadcast").status_code, 403)
        self.assertEqual(self.http[1].get(f"/broadcast?channel={self.channels[1]}").status_code, 200)
        self.assertEqual(self.app.test_client().get("/watch").status_code, 200)
        self.assertIn(f'data-channel="{self.channels[0]}"', self.app.test_client().get("/watch").get_data(as_text=True))
        uppercase = self.app.test_client().get(f"/watch?channel={self.channels[1].upper()}")
        self.assertIn(f'data-channel="{self.channels[1]}"', uppercase.get_data(as_text=True))
        self.assertEqual(self.app.test_client().get("/api/channel/me").status_code, 302)

    def test_adapter_fails_closed_for_unscoped_or_cross_room_direct_emit(self):
        self.live()
        with self.app.app_context():
            adapter = self.app.extensions["room_socketio"]
            with self.assertRaises(RuntimeError):
                adapter.emit("test", {}, namespace=NS)
            with using_room(self.context(0)), self.assertRaises(RuntimeError):
                adapter.emit("test", {}, to=self.pairs[1]["viewer_id"], namespace=NS)

    def test_room_capacity_is_bounded_without_replacing_active_contexts(self):
        a = self.connect(0)
        context_a = self.context(0)
        self.registry.max_rooms = 1
        b = socketio.test_client(self.app, namespace=NS, auth={"channel": self.channels[1]})
        self.assertFalse(b.is_connected(NS))
        self.assertIs(self.context(0), context_a)
        a.disconnect(namespace=NS)
        self.connect(1)

    def test_startup_refuses_mysql_and_unmigrated_database_before_store_creation(self):
        for config in ({"DATABASE_BACKEND": "mysql"}, {"SQLITE_PATH": str(Path(self.temp.name) / "missing.sqlite3")}):
            with self.subTest(config=config), patch("app.create_store", side_effect=AssertionError("must not initialize")):
                with self.assertRaises(RuntimeError):
                    create_app({**self.config, "MULTIROOM_ENABLED": True, **config})
