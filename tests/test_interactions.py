"""使用暫存 SQLite 測試真實 Socket.IO 事件，不操作個人／正式資料。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch, MagicMock

from app import create_app, socketio
from database import StorageError, MySQLStore
from deploy.migrate_interactions import inspect_sqlite, main as migrate
from interaction_store import InteractionError, REMOVED_MESSAGE
from tests.helpers import login_user, csrf_from, create_gift_era_database, gift_era_rows


NS = "/webrtc"


class InteractionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "test.sqlite3"
        self.config = {"TESTING": True, "SECRET_KEY": "interactions-test-only-key",
                       "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path)}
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
        for client in self.clients:
            client.get_received(NS)
        self.emit(self.viewer, "poll:vote", {"poll_id": poll_id, "option_id": 2})
        for client in self.clients:
            changes = [event for event in client.get_received(NS) if event["name"] == "poll:changed"]
            self.assertEqual(changes[0]["args"], [{}])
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
            self.assertEqual(path.read_bytes(), before)

    def test_additive_migration_preserves_old_data_and_readonly_check(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "old.sqlite3"
            create_gift_era_database(path)
            original = gift_era_rows(path)
            before = path.read_bytes()
            self.assertEqual(inspect_sqlite(path)["status"], "migration_needed")
            self.assertEqual(path.read_bytes(), before)
            self.assertEqual(migrate(["--sqlite", str(path), "--apply"]), 0)
            self.assertEqual(inspect_sqlite(path)["status"], "ready")
            self.assertEqual(gift_era_rows(path), original)
            self.assertEqual(migrate(["--sqlite", str(path), "--apply"]), 0)
            with closing(sqlite3.connect(path)) as connection:
                self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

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
