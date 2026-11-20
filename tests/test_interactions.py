"""使用暫存 SQLite 測試真實 Socket.IO 事件，不操作個人／正式資料。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import patch, MagicMock

from app import create_app, socketio
from database import StorageError, MySQLStore, SQLiteStore
from deploy.migrate_interactions import INTERACTION_TABLES, SQLITE_SCHEMA, inspect_mysql, inspect_sqlite, main as migrate
import interactions as interaction_module
from interaction_store import InteractionError, REMOVED_MESSAGE
from tests.helpers import login_user, csrf_from, create_gift_era_database, create_step04_database, gift_era_rows


NS = "/webrtc"


class InteractionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "test.sqlite3"
        # POLL_CHANGE_DELAY=None：不啟動背景計時器，合併廣播由測試以 flush() 送出，結果可預期。
        # STALE_POLL_RETRY_DELAY=None：換場失敗時不在背景重試；需要的測試自行設定。
        self.config = {"TESTING": True, "SECRET_KEY": "interactions-test-only-key",
                       "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path),
                       "POLL_CHANGE_DELAY": None, "STALE_POLL_RETRY_DELAY": None}
        self.app = create_app(self.config)
        self.clients = []
        self.addCleanup(self.cleanup)
        self.host_http, self.host = self.client("Host")
        self.viewer_http, self.viewer = self.client("Viewer")
        self.guest_http, self.guest = self.client()
        result = self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertTrue(result["ok"])
        self.stream = result["state"]["stream_id"]
        self.store = self.app.extensions["db_store"]

    def client(self, name=None, http=None):
        http = http or (login_user(self.app, username=name) if name else self.app.test_client())
        client = socketio.test_client(self.app, namespace=NS, flask_test_client=http)
        client.connect(namespace="/chat")
        self.clients.append(client)
        return http, client

    def cleanup(self):
        for client in self.clients:
            for namespace in (NS, "/chat"):
                if client.is_connected(namespace):
                    client.disconnect(namespace=namespace)

    def emit(self, client, event, data=None):
        return client.emit(event, data or {}, namespace=NS, callback=True)

    def create_poll(self, question="Choose a feature", options=None):
        result = self.emit(self.host, "poll:create", {"question": question, "options": options or ["Chat", "Video"]})
        self.assertTrue(result["ok"], result)
        return result["poll_id"]

    def snapshot(self, client=None):
        return self.emit(client or self.viewer, "poll:sync")

    def send_message(self, client=None, content="A viewer message"):
        result = (client or self.viewer).emit("chat:send", {"content": content}, namespace="/chat", callback=True)
        self.assertTrue(result["ok"], result)
        return result["message"]["id"]

    def token(self, http):
        with http.session_transaction() as state:
            return hashlib.sha256(state["login_token"].encode("ascii")).hexdigest()

    def flush(self):
        return self.app.extensions["poll_change_notifier"].flush()

    def drain(self):
        for client in self.clients:
            for namespace in (NS, "/chat"):
                if client.is_connected(namespace):
                    client.get_received(namespace)

    def poll_changes(self, client):
        return [event["args"][0] for event in client.get_received(NS) if event["name"] == "poll:changed"]

    def fake_clock(self, limiter):
        now = [1000.0]
        limiter.clock = lambda: now[0]
        return now

    def room_lock_free(self):
        """從另一條執行緒試著取得 room.lock；取得得到才代表目前沒有人持鎖。"""
        room = self.app.extensions["webrtc_room"]
        acquired = []

        def other_thread():
            got = room.lock.acquire(timeout=1)
            if got:
                room.lock.release()
            acquired.append(got)

        thread = threading.Thread(target=other_thread)
        thread.start()
        thread.join(3)
        return bool(acquired and acquired[0])

    def assert_room_lock_free_during(self, method, action):
        """在資料庫方法執行的當下確認 room.lock 沒被占用，代表沒有持鎖做 I/O。"""
        original = getattr(self.store, method)
        observed = []

        def probe(*args, **kwargs):
            observed.append(self.room_lock_free())
            return original(*args, **kwargs)

        with patch.object(self.store, method, side_effect=probe):
            result = action()
        self.assertTrue(result["ok"], (method, result))
        self.assertTrue(observed, f"{method} 沒有被呼叫")
        self.assertTrue(all(observed), f"{method} 執行時 room.lock 被占用")

    def test_only_current_host_session_can_delete(self):
        message_id = self.send_message()
        for client in (self.viewer, self.guest):
            self.assertEqual(self.emit(client, "moderation:delete", {"message_id": message_id})["code"], "HOST_REQUIRED")
        # 同主播帳號的另一個獨立登入也不能接管目前主播的權限。
        other_http = self.app.test_client()
        other_http.post("/login", data={"username": "Host", "password": "test-only-password-123",
                                       "csrf_token": csrf_from(other_http)})
        _, other = self.client(http=other_http)
        self.assertFalse(self.emit(other, "moderation:delete", {"message_id": message_id})["ok"])
        self.assertTrue(self.emit(self.host, "moderation:delete", {"message_id": message_id})["ok"])

    def test_soft_delete_masks_history_keeps_original_and_notifies_everyone(self):
        message_id = self.send_message(content="private original text")
        for client in self.clients:
            client.get_received("/chat")
            client.get_received(NS)
        self.assertTrue(self.emit(self.host, "moderation:delete", {"message_id": message_id})["ok"])
        for client in self.clients:
            deleted = [event for event in client.get_received("/chat") if event["name"] == "chat:deleted"]
            self.assertEqual(len(deleted), 1)
            self.assertNotIn("private original text", str(deleted))
            self.assertTrue(any(event["name"] == "moderation:deleted" for event in client.get_received(NS)))
        history = self.store.recent_messages()
        self.assertEqual(history[0]["content"], REMOVED_MESSAGE)
        self.assertTrue(history[0]["deleted"])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT content FROM messages WHERE id = ?", (message_id,)).fetchone()[0],
                             "private original text")
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM message_moderations").fetchone()[0], 1)
        self.emit(self.host, "moderation:delete", {"message_id": message_id})
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM message_moderations").fetchone()[0], 1)
        _, late = self.client()
        self.assertNotIn("private original text", str(late.get_received("/chat")))

    def test_bad_ids_own_message_and_missing_message_rejected(self):
        for bad in (True, 0, -1, "1", 1.2, 2 ** 53):
            self.assertFalse(self.emit(self.host, "moderation:delete", {"message_id": bad})["ok"])
        self.assertEqual(self.emit(self.host, "moderation:delete", {"message_id": 999})["code"], "NOT_FOUND")
        own_id = self.send_message(self.host)
        self.assertEqual(self.emit(self.host, "moderation:delete", {"message_id": own_id})["code"], "OWN_MESSAGE")

    def test_stopped_host_cannot_moderate_or_create_poll(self):
        message_id = self.send_message()
        self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})
        self.assertFalse(self.emit(self.host, "moderation:sync")["can_moderate"])
        self.assertFalse(self.emit(self.host, "moderation:delete", {"message_id": message_id})["ok"])
        self.assertFalse(self.emit(self.host, "poll:create", {"question": "Q", "options": ["A", "B"]})["ok"])

    def test_poll_validation_and_host_permissions(self):
        for client in (self.viewer, self.guest):
            self.assertEqual(self.emit(client, "poll:create", {"question": "Q", "options": ["A", "B"]})["code"], "HOST_REQUIRED")
        for data in ({}, {"question": "", "options": ["A", "B"]}, {"question": "Q", "options": ["A"]},
                     {"question": "Q", "options": ["A", "a"]}, {"question": "Q", "options": ["A", "B"] * 3},
                     {"question": "Q" * 101, "options": ["A", "B"]}, {"question": "Q", "options": [True, "B"]},
                     {"question": "Q", "options": ["A" * 51, "B"]}, {"question": "Q\x00", "options": ["A", "B"]}):
            self.assertFalse(self.emit(self.host, "poll:create", data)["ok"], data)
        poll_id = self.create_poll(question="😀" * 100, options=["😀" * 50, "B", "C", "D"])
        self.assertEqual(self.snapshot()["poll"]["id"], poll_id)

    def test_one_active_poll_and_one_vote_per_account_across_tabs(self):
        poll_id = self.create_poll()
        self.assertEqual(self.emit(self.host, "poll:create", {"question": "Other", "options": ["A", "B"]})["code"], "POLL_ACTIVE")
        _, second_tab = self.client(http=self.viewer_http)
        self.assertTrue(self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})["ok"])
        self.assertEqual(self.emit(second_tab, "poll:vote", {"poll_id": poll_id, "option_id": 2})["code"], "ALREADY_VOTED")
        state = self.snapshot(second_tab)
        self.assertEqual(state["poll"]["total"], 1)
        self.assertEqual(state["poll"]["voted_option"], 1)
        self.assertFalse(state["can_vote"])

    def test_guests_host_and_invalid_options_cannot_vote(self):
        poll_id = self.create_poll()
        self.assertEqual(self.emit(self.guest, "poll:vote", {"poll_id": poll_id, "option_id": 1})["code"], "AUTH_REQUIRED")
        self.assertEqual(self.emit(self.host, "poll:vote", {"poll_id": poll_id, "option_id": 1})["code"], "HOST_CANNOT_VOTE")
        self.assertEqual(self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 99})["code"], "INVALID_OPTION")
        self.assertEqual(self.snapshot()["poll"]["total"], 0)

    def test_results_public_personal_choice_private_and_late_join_works(self):
        poll_id = self.create_poll(question="<img src=x>")
        self.flush()
        self.drain()
        self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 2})
        self.assertTrue(self.flush())
        for client in self.clients:
            changes = self.poll_changes(client)
            # 廣播直接附公開結果：票數與版本，不含任何人的選擇、主播帳號 id 或投票者名稱。
            self.assertEqual(len(changes), 1)
            public = changes[0]["poll"]
            self.assertEqual((public["id"], public["total"], public["stream_id"]), (poll_id, 1, self.stream))
            self.assertNotIn("voted_option", public)
            self.assertNotIn("host_user_id", public)
            self.assertNotIn("Viewer", str(changes))
        _, late = self.client()
        public = self.snapshot(late)
        self.assertEqual(public["poll"]["total"], 1)
        self.assertIsNone(public["poll"]["voted_option"])
        self.assertNotIn("host_user_id", public["poll"])
        self.assertNotIn("Viewer", str(public))

    def test_close_and_new_poll_keep_previous_records(self):
        poll_id = self.create_poll()
        self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})
        self.assertFalse(self.emit(self.viewer, "poll:close", {"poll_id": poll_id})["ok"])
        self.assertTrue(self.emit(self.host, "poll:close", {"poll_id": poll_id})["ok"])
        self.assertIsNotNone(self.snapshot()["poll"]["closed_at"])
        self.assertEqual(self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})["code"], "POLL_CLOSED")
        next_id = self.create_poll()
        self.assertGreater(next_id, poll_id)
        self.assertTrue(self.snapshot()["can_vote"])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM poll_votes").fetchone()[0], 1)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM polls").fetchone()[0], 2)

    def test_stop_disconnect_and_restart_close_poll_without_losing_results(self):
        poll_id = self.create_poll()
        self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})
        self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})
        self.assertIsNotNone(self.snapshot()["poll"]["closed_at"])
        self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.create_poll()
        self.host.disconnect(namespace=NS)
        self.assertIsNotNone(self.snapshot()["poll"]["closed_at"])
        self.cleanup()
        restarted = create_app(self.config)
        snapshot = restarted.extensions["db_store"].poll_snapshot()
        self.assertIsNotNone(snapshot["closed_at"])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM poll_votes WHERE poll_id = ?", (poll_id,)).fetchone()[0], 1)

    def test_logout_revokes_management_and_vote_permissions(self):
        poll_id = self.create_poll()
        self.viewer_http.post("/logout", data={"csrf_token": csrf_from(self.viewer_http, "/logout")})
        self.assertEqual(self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})["code"], "AUTH_REQUIRED")
        self.host_http.post("/logout", data={"csrf_token": csrf_from(self.host_http, "/logout")})
        self.assertFalse(self.emit(self.host, "poll:close", {"poll_id": poll_id})["ok"])
        self.assertIsNotNone(self.snapshot(self.guest)["poll"]["closed_at"])

    def test_expired_viewer_session_cannot_vote(self):
        poll_id = self.create_poll()
        with closing(sqlite3.connect(self.path)) as connection:
            connection.execute("UPDATE auth_sessions SET expires_at = 0 WHERE user_id = "
                               "(SELECT id FROM users WHERE username = 'Viewer')")
            connection.commit()
        self.assertEqual(self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})["code"], "AUTH_REQUIRED")
        self.assertEqual(self.snapshot(self.guest)["poll"]["total"], 0)

    def test_restart_ends_an_actively_running_poll_and_preserves_vote(self):
        poll_id = self.create_poll()
        self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})
        self.assertIsNone(self.store.poll_snapshot()["closed_at"])
        # 不先斷開舊主播，模擬程式崩潰後重新建立應用程式。
        restarted = create_app(self.config)
        snapshot = restarted.extensions["db_store"].poll_snapshot()
        self.assertEqual(snapshot["id"], poll_id)
        self.assertEqual(snapshot["total"], 1)
        self.assertIsNotNone(snapshot["closed_at"])

    def test_storage_failure_never_broadcasts_false_success(self):
        message_id = self.send_message()
        self.guest.get_received("/chat")
        with patch.object(self.store, "moderate_message", side_effect=StorageError("private")):
            result = self.emit(self.host, "moderation:delete", {"message_id": message_id})
        self.assertEqual(result["code"], "STORAGE_ERROR")
        self.assertNotIn("private", str(result))
        self.assertFalse(any(event["name"] == "chat:deleted" for event in self.guest.get_received("/chat")))

    def test_duplicate_concurrent_votes_commit_only_once(self):
        poll_id = self.create_poll()
        with self.viewer_http.session_transaction() as state:
            import hashlib
            token = hashlib.sha256(state["login_token"].encode("ascii")).hexdigest()
        def vote(_):
            try:
                self.store.vote_poll(token, poll_id, 1, self.stream)
                return "ok"
            except InteractionError as error:
                return error.code
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(vote, range(2)))
        self.assertEqual(sorted(results), ["ALREADY_VOTED", "ok"])
        self.assertEqual(self.snapshot()["poll"]["total"], 1)

    def test_host_and_viewer_pages_have_interaction_ui_and_script(self):
        host = self.host_http.get("/broadcast").get_data(as_text=True)
        viewer = self.guest_http.get("/watch").get_data(as_text=True)
        for html in (host, viewer):
            self.assertIn('id="poll-panel"', html)
            self.assertIn("js/interactions.js", html)
        self.assertIn('id="host-chat"', host)
        self.assertIn("js/chat.js", host)
        self.assertNotIn('id="host-chat"', viewer)

    # ---- 投票扇出與合併廣播 ----

    def test_vote_fan_out_is_coalesced_into_one_public_broadcast(self):
        voters = [self.client(f"Voter{index}")[1] for index in range(5)]
        poll_id = self.create_poll()
        self.flush()
        self.drain()
        notifier = self.app.extensions["poll_change_notifier"]
        with patch.object(self.store, "poll_snapshot", wraps=self.store.poll_snapshot) as reads:
            for voter in voters:
                self.assertTrue(self.emit(voter, "poll:vote", {"poll_id": poll_id, "option_id": 1})["ok"])
            # 五票只排一次廣播；投票本身不查結果，各頁也不會因此回頭查詢。
            self.assertTrue(notifier.pending)
            self.assertEqual(reads.call_count, 0)
            for client in self.clients:
                self.assertEqual(self.poll_changes(client), [])
            self.assertTrue(notifier.flush())
            self.assertFalse(notifier.flush())
            self.assertEqual(reads.call_count, 1)
        for client in self.clients:
            changes = self.poll_changes(client)
            self.assertEqual(len(changes), 1)
            self.assertEqual(changes[0]["poll"]["total"], 5)
        # 送出後再有變更，會再排下一次廣播。
        _, late = self.client("LateVoter")
        self.assertTrue(self.emit(late, "poll:vote", {"poll_id": poll_id, "option_id": 2})["ok"])
        self.assertTrue(notifier.flush())
        self.assertEqual(self.poll_changes(self.guest)[0]["poll"]["total"], 6)

    def test_poll_change_timer_sends_broadcast_in_background(self):
        notifier = self.app.extensions["poll_change_notifier"]
        done = threading.Event()
        original_flush = notifier.flush

        def flush_and_signal():
            try:
                return original_flush()
            finally:
                done.set()

        notifier.flush = flush_and_signal
        notifier.delay = 0.05
        self.addCleanup(lambda: (notifier.__dict__.pop("flush", None), setattr(notifier, "delay", None)))
        poll_id = self.create_poll()
        self.assertTrue(done.wait(3), "合併廣播沒有在背景送出")
        changes = self.poll_changes(self.guest)
        self.assertEqual(changes[0]["poll"]["id"], poll_id)
        self.assertFalse(notifier.pending)

    # ---- 鎖：資料庫 I/O 不在 room.lock 內；換場與寫入互相排隊 ----

    def test_database_io_never_runs_inside_room_lock(self):
        message_id = self.send_message()
        poll_id = self.create_poll()
        self.flush()
        checks = (
            ("poll_snapshot", lambda: self.emit(self.viewer, "poll:sync")),
            ("resolve_login_session", lambda: self.emit(self.host, "moderation:sync")),
            ("vote_poll", lambda: self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})),
            ("moderate_message", lambda: self.emit(self.host, "moderation:delete", {"message_id": message_id})),
            ("close_poll", lambda: self.emit(self.host, "poll:close", {"poll_id": poll_id})),
            ("create_poll", lambda: self.emit(self.host, "poll:create", {"question": "Next", "options": ["A", "B"]})),
        )
        for method, action in checks:
            with self.subTest(method=method):
                self.assert_room_lock_free_during(method, action)

    def test_stop_waits_for_inflight_poll_write_and_then_closes_it(self):
        _, host_tab = self.client(http=self.host_http)
        entered, release = threading.Event(), threading.Event()
        original = self.store.create_poll

        def slow_create(*args, **kwargs):
            entered.set()
            release.wait(5)
            return original(*args, **kwargs)

        results = {}
        with patch.object(self.store, "create_poll", side_effect=slow_create):
            creator = threading.Thread(target=lambda: results.setdefault(
                "create", self.emit(host_tab, "poll:create", {"question": "Q", "options": ["A", "B"]})))
            creator.start()
            self.assertTrue(entered.wait(5))
            stopper = threading.Thread(target=lambda: results.setdefault(
                "stop", self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})))
            stopper.start()
            stopper.join(0.3)
            self.assertTrue(stopper.is_alive(), "停播應等待進行中的投票寫入完成")
            release.set()
            creator.join(5)
            stopper.join(5)
        self.assertTrue(results["create"]["ok"], results)
        self.assertTrue(results["stop"]["ok"], results)
        # 寫入先 commit，換場再結束它：不會留下屬於已結束場次的進行中投票。
        snapshot = self.store.poll_snapshot()
        self.assertEqual(snapshot["id"], results["create"]["poll_id"])
        self.assertIsNotNone(snapshot["closed_at"])
        self.assertTrue(self.app.extensions["poll_change_notifier"].pending)

    def test_write_rejected_if_stream_ends_after_permission_check(self):
        real = interaction_module.get_current_user
        token = self.token(self.host_http)

        def stop_after_check():
            user = real()
            # 權限檢查剛通過、還沒進入寫入時，主播登出使直播停止。
            self.app.extensions["auth_revoked_callback"](token)
            return user

        with patch.object(interaction_module, "get_current_user", side_effect=stop_after_check):
            result = self.emit(self.host, "poll:create", {"question": "Q", "options": ["A", "B"]})
        self.assertEqual(result["code"], "HOST_REQUIRED")
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM polls").fetchone()[0], 0)

    def test_poll_snapshot_reads_while_another_connection_holds_write_lock(self):
        self.create_poll()
        blocker = sqlite3.connect(self.path, isolation_level=None, timeout=1)
        try:
            blocker.execute("BEGIN IMMEDIATE")
            started = time.monotonic()
            snapshot = self.store.poll_snapshot()
            elapsed = time.monotonic() - started
        finally:
            blocker.execute("ROLLBACK")
            blocker.close()
        # 改為一般讀取交易後，不必等其他寫入（改前會等到 10 秒 timeout）。
        self.assertEqual(snapshot["question"], "Choose a feature")
        self.assertLess(elapsed, 2)

    # ---- 限流 ----

    def test_sync_rate_limit_per_connection_and_event_without_database(self):
        now = self.fake_clock(self.app.extensions["interaction_sync_limiter"])
        with patch.object(self.store, "poll_snapshot", wraps=self.store.poll_snapshot) as reads:
            for _ in range(5):
                self.assertTrue(self.snapshot()["ok"])
            limited = self.snapshot()
            self.assertEqual(limited["code"], "RATE_LIMITED")
            # 被擋下的請求不查資料庫。
            self.assertEqual(reads.call_count, 5)
            # 不同事件、不同連線各自計數。
            self.assertTrue(self.emit(self.viewer, "moderation:sync")["ok"])
            self.assertTrue(self.snapshot(self.guest)["ok"])
            now[0] += 5.0
            self.assertTrue(self.snapshot()["ok"])

    def test_disconnect_forgets_sync_rate_limit_records(self):
        limiter = self.app.extensions["interaction_sync_limiter"]
        _, extra = self.client("Extra")
        before = len(limiter)
        self.assertTrue(self.emit(extra, "poll:sync")["ok"])
        self.assertEqual(len(limiter), before + 1)
        extra.disconnect(namespace=NS)
        self.assertEqual(len(limiter), before)

    def test_moderation_rate_limit_per_host_and_non_hosts_do_not_count(self):
        now = self.fake_clock(self.app.extensions["moderation_rate_limiter"])
        token = self.token(self.viewer_http)
        ids = [self.store.save_message(token, f"message {index}")["id"] for index in range(6)]
        for _ in range(10):
            self.assertEqual(self.emit(self.viewer, "moderation:delete", {"message_id": ids[0]})["code"],
                             "HOST_REQUIRED")
        self.assertEqual(self.emit(self.host, "moderation:delete", {"message_id": "bad"})["code"], "INVALID_INPUT")
        for message_id in ids[:5]:
            self.assertTrue(self.emit(self.host, "moderation:delete", {"message_id": message_id})["ok"])
        self.assertEqual(self.emit(self.host, "moderation:delete", {"message_id": ids[5]})["code"], "RATE_LIMITED")
        now[0] += 10.0
        self.assertTrue(self.emit(self.host, "moderation:delete", {"message_id": ids[5]})["ok"])

    # ---- 只能刪本場留言 ----

    def test_only_messages_from_current_stream_can_be_deleted(self):
        earlier = self.send_message(content="before this stream")
        self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})
        offline = self.send_message(content="sent while offline")
        self.assertTrue(self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})["ok"])
        current = self.send_message(content="current stream")
        permission = self.emit(self.host, "moderation:sync")
        self.assertTrue(permission["can_moderate"])
        self.assertEqual(permission["after_message_id"], offline)
        for message_id in (earlier, offline):
            self.assertEqual(self.emit(self.host, "moderation:delete", {"message_id": message_id})["code"],
                             "NOT_CURRENT_STREAM")
        self.assertTrue(self.emit(self.host, "moderation:delete", {"message_id": current})["ok"])
        with closing(sqlite3.connect(self.path)) as connection:
            self.assertEqual(connection.execute("SELECT message_id FROM message_moderations").fetchall(), [(current,)])
        viewer = self.emit(self.viewer, "moderation:sync")
        self.assertFalse(viewer["can_moderate"])
        self.assertIsNone(viewer["after_message_id"])

    def test_moderation_unavailable_when_stream_start_cannot_read_message_baseline(self):
        self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})
        with patch.object(self.store, "latest_message_id", side_effect=StorageError("private")):
            self.assertTrue(self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})["ok"])
        message_id = self.send_message()
        permission = self.emit(self.host, "moderation:sync")
        self.assertTrue(permission["can_moderate"])
        self.assertIsNone(permission["after_message_id"])
        result = self.emit(self.host, "moderation:delete", {"message_id": message_id})
        self.assertEqual(result["code"], "MODERATION_UNAVAILABLE")
        self.assertNotIn("private", str(result))

    # ---- 第 9 項：新一場不顯示上一場的投票 ----

    def test_new_stream_hides_previous_poll_but_offline_page_shows_last_result(self):
        old_poll = self.create_poll()
        self.emit(self.viewer, "poll:vote", {"poll_id": old_poll, "option_id": 1})
        self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})
        offline = self.snapshot(self.guest)
        self.assertEqual(offline["poll"]["id"], old_poll)
        self.assertIsNotNone(offline["poll"]["closed_at"])
        self.assertIsNone(offline["stream_id"])
        started = self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        live = self.snapshot(self.guest)
        self.assertIsNone(live["poll"])
        self.assertEqual(live["stream_id"], started["state"]["stream_id"])
        new_poll = self.create_poll()
        self.assertEqual(self.snapshot(self.guest)["poll"]["id"], new_poll)
        host_view = self.snapshot(self.host)
        self.assertTrue(host_view["can_manage"])
        self.assertTrue(host_view["is_host_account"])
        viewer_view = self.snapshot(self.viewer)
        self.assertFalse(viewer_view["is_host_account"])
        self.assertTrue(viewer_view["can_vote"])

    # ---- 停播時結束投票失敗 ----

    def test_stale_poll_closes_automatically_after_stop_cleanup_fails(self):
        """停播當下資料庫錯誤，舊題目不應一直停在進行中，要等下一次換場或重啟才結束。"""
        self.app.config["STALE_POLL_RETRY_DELAY"] = 0.05
        poll_id = self.create_poll()
        self.assertTrue(self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 1})["ok"])
        self.flush()
        self.drain()
        original = self.store.close_stale_polls
        failures = []
        retry_lock_free = []

        def flaky(*args, **kwargs):
            # 停播那一次與第一次重試都失敗，之後資料庫恢復。
            if len(failures) < 2:
                failures.append(args)
                raise StorageError("private")
            # 背景重試不在 room.lock 內，不阻擋 signaling。
            retry_lock_free.append(self.room_lock_free())
            return original(*args, **kwargs)

        state = self.app.extensions["interactions"]
        notifier = self.app.extensions["poll_change_notifier"]
        with patch.object(self.store, "close_stale_polls", side_effect=flaky):
            self.emit(self.host, "broadcast:stop", {"stream_id": self.stream})
            self.assertIsNone(self.store.poll_snapshot()["closed_at"], "停播當下沒能結束")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and not (
                    self.store.poll_snapshot()["closed_at"] and notifier.pending):
                time.sleep(0.02)
        snapshot = self.store.poll_snapshot()
        self.assertIsNotNone(snapshot["closed_at"], "資料庫恢復後應自動結束停播前的投票")
        self.assertEqual(snapshot["total"], 1, "結束不影響已投的票")
        self.assertEqual(len(failures), 2)
        self.assertEqual(retry_lock_free, [True])
        self.assertFalse(state.stale_polls_pending)
        # 結束後各頁收到最後結果。
        self.assertTrue(self.flush())
        self.assertIsNotNone(self.poll_changes(self.guest)[-1]["poll"]["closed_at"])
        # 下一場可以正常發起新題。
        self.emit(self.host, "broadcast:start", {"camera_enabled": True, "mic_enabled": True})
        self.assertGreater(self.create_poll(), poll_id)


def sqlite_structure(path):
    """讀出暫存測試庫的表、索引與欄位，用來比對 initialize() 實際做了哪些結構變更。"""
    with closing(sqlite3.connect(path)) as connection:
        rows = connection.execute("SELECT type, name, tbl_name FROM sqlite_master "
                                  "WHERE type IN ('table', 'index')").fetchall()
        tables = {name for kind, name, _ in rows if kind == "table" and not name.startswith("sqlite_")}
        indexes = {(table, name) for kind, name, table in rows if kind == "index"}
        columns = {table: {row[1] for row in connection.execute(f"PRAGMA table_info({table})")} for table in tables}
    return tables, indexes, columns


def structure_changes(before, after):
    (old_tables, old_indexes, old_columns), (new_tables, new_indexes, new_columns) = before, after
    changes = {table: {"create_table"} for table in new_tables - old_tables}
    for table in old_tables:
        for column in new_columns[table] - old_columns[table]:
            changes.setdefault(table, set()).add(f"add_column:{column}")
    for table, name in new_indexes - old_indexes:
        if table in old_tables:
            changes.setdefault(table, set()).add(f"add_index:{name}")
    return changes


def interaction_era_database(path):
    """領點／斗內留言已上線、還沒有互動表的資料庫（只建立在暫存目錄）。"""
    create_gift_era_database(path)
    SQLiteStore(path).initialize(SQLITE_SCHEMA)
    with closing(sqlite3.connect(path)) as connection:
        for table in ("poll_votes", "poll_options", "polls", "message_moderations"):
            connection.execute(f"DROP TABLE {table}")
        connection.commit()


class FakeMySQLCursor:
    """只回應 INFORMATION_SCHEMA 與 COUNT 查詢，並記下所有執行過的 SQL。"""

    def __init__(self, columns, unique, counts):
        self.columns, self.unique, self.counts = columns, unique, counts
        self.statements = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, parameters=None):
        self.statements.append(sql)

    def fetchall(self):
        if "INFORMATION_SCHEMA.COLUMNS" in self.statements[-1]:
            return [{"table_name": table, "column_name": column}
                    for table, names in self.columns.items() for column in names]
        return [{"table_name": table, "index_name": index, "column_name": column}
                for table, index, column in self.unique]

    def fetchone(self):
        return {"total": self.counts[self.statements[-1].rsplit(" ", 1)[-1]]}


class FakeMySQLConnection:
    def __init__(self, cursor):
        self._cursor = cursor
        self.closed = False

    def cursor(self):
        return self._cursor

    def close(self):
        self.closed = True


# 尚未升級禮物／領點／互動的 MySQL（對應目前正式庫的階段）；只用於替身測試。
STEP05_MYSQL_COLUMNS = {
    "users": {"id", "username", "username_key", "password_hash", "created_at"},
    "auth_sessions": {"token_hash", "user_id", "expires_at", "revoked_at", "created_at"},
    "messages": {"id", "user_id", "nickname", "content", "created_at"},
}
STEP05_MYSQL_UNIQUE = [("users", "PRIMARY", "id"), ("users", "idx_users_username_key", "username_key"),
                       ("auth_sessions", "PRIMARY", "token_hash"), ("messages", "PRIMARY", "id")]
TEST_MYSQL_SETTINGS = {"MYSQL_USER": "test-only-user", "MYSQL_PASSWORD": "test-only-password",
                       "MYSQL_DATABASE": "streamtogether_test"}


class InteractionMigrationTests(unittest.TestCase):
    def test_incompatible_existing_interaction_table_is_not_rebuilt(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "bad.sqlite3"
            create_gift_era_database(path)
            with closing(sqlite3.connect(path)) as connection:
                connection.execute("CREATE TABLE polls (id INTEGER PRIMARY KEY)")
                connection.commit()
            before = path.read_bytes()
            self.assertEqual(inspect_sqlite(path)["status"], "incompatible")
            self.assertEqual(migrate(["--sqlite", str(path), "--apply"]), 1)
            self.assertEqual(migrate(["--sqlite", str(path), "--apply", "--confirm-tables",
                                      "daily_point_claims,gift_transactions,message_moderations,"
                                      "poll_options,poll_votes"]), 1)
            self.assertEqual(path.read_bytes(), before)

    def test_apply_lists_gift_and_points_tables_and_refuses_without_confirmation(self):
        """尚未升級領點／斗內留言的資料庫：檢查必須列出這些表，未逐一確認就不得變更。"""
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "old.sqlite3"
            create_gift_era_database(path)
            original = gift_era_rows(path)
            before = path.read_bytes()
            plan = inspect_sqlite(path)
            self.assertEqual(path.read_bytes(), before, "檢查不得寫入資料庫")
            self.assertEqual(plan["status"], "migration_needed")
            # 完整清單由 test_check_lists_exactly_what_initialize_changes 與 initialize() 實際比對。
            self.assertLessEqual({"daily_point_claims", "gift_transactions", *INTERACTION_TABLES},
                                 set(plan["tables_to_change"]))
            self.assertLessEqual({"daily_point_claims", "gift_transactions"}, set(plan["other_tables_to_change"]))
            self.assertFalse(set(INTERACTION_TABLES) & set(plan["other_tables_to_change"]))
            self.assertEqual(plan["changes"]["daily_point_claims"], ["create_table"])
            self.assertIn("add_column:message", plan["changes"]["gift_transactions"])
            self.assertEqual(plan["counts"]["gift_transactions"], 2)
            only_interactions = ",".join(INTERACTION_TABLES)
            for extra in ([], ["--confirm-tables", only_interactions],
                          ["--confirm-tables", ",".join(plan["tables_to_change"]) + ",not_in_plan"]):
                with self.subTest(extra=extra):
                    self.assertEqual(migrate(["--sqlite", str(path), "--apply", *extra]), 1)
                    self.assertEqual(path.read_bytes(), before, "確認清單不符時不得變更任何表")
            # 順序與空白不影響；內容必須與檢查列出的表完全相同。
            confirm = " , ".join(reversed(plan["tables_to_change"]))
            self.assertEqual(migrate(["--sqlite", str(path), "--apply", "--confirm-tables", confirm]), 0)
            self.assertEqual(inspect_sqlite(path)["status"], "ready")
            self.assertEqual(gift_era_rows(path), original)
            # 已經不需要變更：不帶確認清單也能安全重跑，不會再動結構。
            self.assertEqual(migrate(["--sqlite", str(path), "--apply"]), 0)
            with closing(sqlite3.connect(path)) as connection:
                self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_check_lists_exactly_what_initialize_changes(self):
        """實際執行 App 啟動用的 initialize()，比對檢查列出的變更沒有遺漏或多列。"""
        fixtures = {"step04": create_step04_database, "gift_era": create_gift_era_database,
                    "interaction_era": interaction_era_database,
                    "ready": lambda path: SQLiteStore(path).initialize(SQLITE_SCHEMA)}
        for name, build in fixtures.items():
            with self.subTest(fixture=name), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / f"{name}.sqlite3"
                build(path)
                plan = inspect_sqlite(path)
                before = sqlite_structure(path)
                SQLiteStore(path).initialize(SQLITE_SCHEMA)
                actual = structure_changes(before, sqlite_structure(path))
                self.assertEqual({table: set(items) for table, items in plan["changes"].items()}, actual)
                self.assertEqual(plan["tables_to_change"], sorted(actual))
                self.assertEqual(inspect_sqlite(path)["status"], "ready")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "interaction_era.sqlite3"
            interaction_era_database(path)
            plan = inspect_sqlite(path)
            self.assertEqual(plan["tables_to_change"], sorted(INTERACTION_TABLES))
            self.assertEqual(plan["other_tables_to_change"], [])

    def test_mysql_check_lists_every_table_and_runs_only_select(self):
        cursor = FakeMySQLCursor(STEP05_MYSQL_COLUMNS, STEP05_MYSQL_UNIQUE,
                                 {"users": 2, "auth_sessions": 1, "messages": 5})
        connection = FakeMySQLConnection(cursor)
        store = MagicMock(options={"database": "streamtogether_test"})
        store.connect.return_value = connection
        plan = inspect_mysql(store)
        self.assertTrue(connection.closed)
        self.assertTrue(all(sql.startswith("SELECT") for sql in cursor.statements), cursor.statements)
        self.assertEqual(plan["changes"], {
            "daily_point_claims": ["create_table"], "gift_transactions": ["create_table"],
            "message_moderations": ["create_table"], "poll_options": ["create_table"],
            "poll_votes": ["create_table"], "polls": ["create_table"], "users": ["add_column:points"],
        })
        self.assertEqual(plan["other_tables_to_change"], ["daily_point_claims", "gift_transactions", "users"])
        self.assertEqual(plan["counts"], {"users": 2, "auth_sessions": 1, "messages": 5})
        # 缺少 username_key 單欄唯一索引時，initialize() 會補上，也要列出。
        without_unique = [row for row in STEP05_MYSQL_UNIQUE if row[1] != "idx_users_username_key"]
        store.connect.return_value = FakeMySQLConnection(FakeMySQLCursor(STEP05_MYSQL_COLUMNS, without_unique, {
            "users": 2, "auth_sessions": 1, "messages": 5}))
        self.assertEqual(inspect_mysql(store)["changes"]["users"],
                         ["add_column:points", "add_unique_index:username_key"])

    def test_mysql_apply_without_matching_confirmation_never_runs_ddl(self):
        def connect():
            cursor = FakeMySQLCursor(STEP05_MYSQL_COLUMNS, STEP05_MYSQL_UNIQUE,
                                     {"users": 2, "auth_sessions": 1, "messages": 5})
            return FakeMySQLConnection(cursor)

        with patch("deploy.migrate_interactions.load_mysql_settings", return_value=TEST_MYSQL_SETTINGS), \
                patch.object(MySQLStore, "connect", side_effect=connect), \
                patch.object(MySQLStore, "initialize") as initialize:
            for extra in ([], ["--confirm-tables", ",".join(INTERACTION_TABLES)]):
                with self.subTest(extra=extra):
                    self.assertEqual(migrate(["--env-file", "unused-test.env", "--apply", *extra]), 1)
            self.assertEqual(migrate(["--env-file", "unused-test.env"]), 0)
        initialize.assert_not_called()

    def test_confirm_tables_only_with_apply(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "old.sqlite3"
            create_gift_era_database(path)
            with self.assertRaises(SystemExit):
                migrate(["--sqlite", str(path), "--confirm-tables", "polls"])

    def test_missing_database_not_created(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "missing.sqlite3"
            self.assertEqual(migrate(["--sqlite", str(path)]), 1)
            self.assertFalse(path.exists())


class MySQLInteractionAdapterTests(unittest.TestCase):
    """只驗證 MySQL SQL 與交易流程，不宣稱已通過真實 MySQL 引擎。"""

    def store_and_cursor(self):
        store = MySQLStore({"MYSQL_DATABASE": "test_only", "MYSQL_USER": "test_only",
                            "MYSQL_PASSWORD": "test-only-dummy-password"})
        connection = MagicMock()
        cursor = connection.cursor.return_value
        return store, connection, cursor

    def test_mysql_delete_locks_and_keeps_original_message(self):
        store, connection, cursor = self.store_and_cursor()
        cursor.fetchone.side_effect = [{"id": 1, "username": "Host", "points": 1000},
                                       {"id": 7, "user_id": 2}, None]
        with patch.object(store, "connect", return_value=connection):
            result = store.moderate_message("a" * 64, 1, 7)
        queries = [call.args[0] for call in cursor.execute.call_args_list]
        self.assertTrue(queries[0].endswith("FOR UPDATE"))
        self.assertTrue(queries[1].endswith("FOR UPDATE"))
        self.assertIn("INSERT INTO message_moderations", queries[-1])
        self.assertFalse(any("DELETE FROM" in sql or "UPDATE messages" in sql for sql in queries))
        self.assertTrue(result["deleted"])
        connection.commit.assert_called_once()

    def test_mysql_vote_is_atomic_and_parameterized(self):
        store, connection, cursor = self.store_and_cursor()
        cursor.fetchone.side_effect = [{"id": 2, "username": "Viewer", "points": 1000},
                                       {"id": 9, "host_user_id": 1, "stream_id": "stream-test", "closed_at": None},
                                       {"option_id": 1}, None]
        with patch.object(store, "connect", return_value=connection):
            store.vote_poll("a" * 64, 9, 1, "stream-test")
        queries = [call.args[0] for call in cursor.execute.call_args_list]
        self.assertTrue(queries[1].endswith("FOR UPDATE"))
        insert = next(call for call in cursor.execute.call_args_list if "INSERT INTO poll_votes" in call.args[0])
        self.assertIn("%s", insert.args[0])
        self.assertEqual(insert.args[1][:3], (9, 2, 1))
        connection.commit.assert_called_once()

    def test_mysql_poll_snapshot_is_plain_read_transaction(self):
        store, connection, cursor = self.store_and_cursor()
        cursor.fetchone.side_effect = [
            {"id": 9, "stream_id": "stream-test", "host_user_id": 1, "question": "Q", "created_at": "t",
             "closed_at": None, "version": 2},
            {"option_id": 1},
        ]
        cursor.fetchall.return_value = [{"option_id": 1, "label": "A", "votes": 2},
                                        {"option_id": 2, "label": "B", "votes": 0}]
        with patch.object(store, "connect", return_value=connection):
            poll = store.poll_snapshot(5, stream_id="stream-test")
        queries = [call.args[0] for call in cursor.execute.call_args_list]
        self.assertIn("WHERE stream_id = %s", queries[0])
        self.assertFalse(any("FOR UPDATE" in sql for sql in queries))
        connection.begin.assert_called_once()
        connection.commit.assert_not_called()
        connection.rollback.assert_called_once()
        self.assertEqual((poll["total"], poll["voted_option"]), (2, 1))

    def test_invalid_vote_rolls_back_without_insert(self):
        store, connection, cursor = self.store_and_cursor()
        cursor.fetchone.side_effect = [{"id": 2, "username": "Viewer", "points": 1000},
                                       {"id": 9, "host_user_id": 1, "stream_id": "stream-test", "closed_at": None}, None]
        with patch.object(store, "connect", return_value=connection):
            with self.assertRaises(InteractionError):
                store.vote_poll("a" * 64, 9, 99, "stream-test")
        connection.rollback.assert_called_once()
        connection.commit.assert_not_called()
        self.assertFalse(any("INSERT" in call.args[0] for call in cursor.execute.call_args_list))


if __name__ == "__main__":
    unittest.main()
