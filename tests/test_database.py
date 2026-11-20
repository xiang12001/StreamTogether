"""Step 04 資料層驗證：只建立暫存 SQLite；真實 MySQL 預設不連線。"""

from contextlib import closing
import hashlib
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch
import uuid

import pymysql

from database import DuplicateUsername, MySQLStore, SQLiteStore, StorageError, create_store


BASE_DIR = Path(__file__).resolve().parents[1]


class SQLiteDatabaseTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "test.sqlite3"
        self.store = create_store(
            {"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path)}, BASE_DIR
        )

    def login(self, username="測試帳號", key="測試帳號", token=None):
        user = self.store.create_user(username, key, "dummy-test-password-hash")
        token = token or hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        self.store.create_login_session(user["id"], token, int(time.time()) + 600)
        return user, token

    def test_connection_modes_default_write_and_snapshot(self):
        # 預設模式維持原本行為：不另開交易；寫入模式仍是 BEGIN IMMEDIATE。
        with self.store._connection() as connection:
            self.assertFalse(connection.in_transaction)
        with self.store._connection(write=True) as connection:
            self.assertTrue(connection.in_transaction)
            other = sqlite3.connect(self.path, isolation_level=None, timeout=0.2)
            try:
                with self.assertRaises(sqlite3.OperationalError):
                    other.execute("BEGIN IMMEDIATE")
            finally:
                other.close()
        # 讀取快照交易：有交易但不取得寫入鎖，其他連線可以同時寫入。
        with self.store._connection(snapshot=True) as connection:
            connection.execute("SELECT COUNT(*) FROM users").fetchone()
            self.assertTrue(connection.in_transaction)
            other = sqlite3.connect(self.path, isolation_level=None, timeout=0.2)
            try:
                other.execute("BEGIN IMMEDIATE")
                other.execute("ROLLBACK")
            finally:
                other.close()

    def test_relative_path_and_foreign_keys(self):
        directory = self.path.parent / "relative"
        directory.mkdir()
        (directory / "schema.sql").write_text(
            (BASE_DIR / "schema.sql").read_text(encoding="utf-8"), encoding="utf-8"
        )
        store = create_store(
            {"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": "instance/nested.sqlite3"}, directory
        )
        self.assertEqual(store.path, directory / "instance/nested.sqlite3")
        with closing(store.connect()) as connection:
            self.assertEqual(connection.execute("PRAGMA foreign_keys").fetchone()[0], 1)

    def test_user_parameters_unicode_and_duplicate_key(self):
        user = self.store.create_user("中文😀", "中文😀", "dummy-test-hash")
        self.assertEqual(self.store.find_user_by_key("中文😀"), {
            **user, "password_hash": "dummy-test-hash"
        })
        with self.assertRaises(DuplicateUsername):
            self.store.create_user("另一個顯示名", "中文😀", "another-dummy-hash")
        self.assertIsNone(self.store.find_user_by_key("' OR 1=1 --"))
        self.assertIsNone(self.store.find_user_by_key("missing"))

    def test_session_is_expiring_revocable_and_keeps_hash_only(self):
        user, token = self.login()
        self.assertEqual(self.store.resolve_login_session(token), user)
        with closing(self.store.connect()) as connection:
            row = connection.execute("SELECT * FROM auth_sessions").fetchone()
            self.assertEqual(row["token_hash"], token)
            expiry = row["expires_at"]
        self.assertIsNone(self.store.resolve_login_session(token, now=expiry))
        self.assertEqual(self.store.resolve_login_session(token, now=expiry - 1), user)
        self.store.revoke_login_session(token)
        self.store.revoke_login_session(token)
        self.assertIsNone(self.store.resolve_login_session(token))
        self.assertIsNone(self.store.resolve_login_session(None))
        self.assertIsNone(self.store.resolve_login_session("unknown-hash"))

    def test_messages_use_account_name_and_save_html_as_plain_text(self):
        user, token = self.login()
        content = '<img src=x onerror="alert(1)">; DROP TABLE users; --😀'
        message = self.store.save_message(token, content)
        # user_id 只給伺服器算名字顏色與徽章；廣播前由 chat.public_message 拿掉。
        self.assertEqual(set(message), {"id", "user_id", "nickname", "content", "created_at"})
        self.assertEqual(message["user_id"], user["id"])
        self.assertEqual(message["nickname"], user["username"])
        self.assertEqual(message["content"], content)
        self.assertEqual(self.store.recent_messages(), [message])
        with closing(self.store.connect()) as connection:
            row = connection.execute("SELECT user_id FROM messages").fetchone()
            self.assertEqual(row["user_id"], user["id"])

    def test_revoked_expired_missing_sessions_cannot_save(self):
        _, token = self.login()
        self.store.revoke_login_session(token)
        self.assertIsNone(self.store.save_message(token, "登出後禁止"))
        self.assertIsNone(self.store.save_message(None, "訪客禁止"))
        self.assertIsNone(self.store.save_message("unknown-hash", "未知登入禁止"))
        user = self.store.create_user("到期帳號", "到期帳號", "dummy-test-hash")
        self.store.create_login_session(user["id"], "a" * 64, int(time.time()) - 1)
        self.assertIsNone(self.store.save_message("a" * 64, "過期禁止"))
        self.assertEqual(self.store.recent_messages(), [])

    def test_latest_fifty_messages_and_restart_persist(self):
        _, token = self.login()
        messages = [self.store.save_message(token, f"訊息 {index}") for index in range(55)]
        self.assertEqual(self.store.recent_messages(), messages[-50:])
        reloaded = SQLiteStore(self.path)
        reloaded.initialize(BASE_DIR / "schema.sql")
        self.assertEqual(reloaded.recent_messages(), messages[-50:])
        self.assertEqual(reloaded.resolve_login_session(token)["username"], "測試帳號")

    def test_legacy_migration_preserves_exact_rows_and_is_repeatable(self):
        legacy_path = self.path.parent / "legacy.sqlite3"
        original = [(4, "歷史匿名", "原始訊息😀", "2026-11-01T10:00:00+00:00"),
                    (9, "測試帳號", "不可自動指派給新帳號", "legacy timestamp")]
        with closing(sqlite3.connect(legacy_path)) as connection:
            connection.execute(
                "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "nickname TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)"
            )
            connection.executemany("INSERT INTO messages VALUES (?, ?, ?, ?)", original)
            connection.commit()
        store = SQLiteStore(legacy_path)
        store.initialize(BASE_DIR / "schema.sql")
        store.create_user("測試帳號", "測試帳號", "dummy-test-hash")
        store.initialize(BASE_DIR / "schema.sql")
        with closing(store.connect()) as connection:
            rows = connection.execute(
                "SELECT id, nickname, content, created_at FROM messages ORDER BY id"
            ).fetchall()
            self.assertEqual([tuple(row) for row in rows], original)
            self.assertEqual([row[0] for row in connection.execute(
                "SELECT user_id FROM messages ORDER BY id"
            )], [None, None])
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_incompatible_legacy_schema_fails_without_creating_other_tables(self):
        path = self.path.parent / "incompatible.sqlite3"
        with closing(sqlite3.connect(path)) as connection:
            connection.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, old_text TEXT)")
            connection.execute("INSERT INTO messages VALUES (1, 'keep this exact row')")
            connection.commit()
        store = SQLiteStore(path)
        with self.assertRaisesRegex(StorageError, "不相容"):
            store.initialize(BASE_DIR / "schema.sql")
        with closing(sqlite3.connect(path)) as connection:
            self.assertEqual(connection.execute("SELECT * FROM messages").fetchall(),
                             [(1, "keep this exact row")])
            self.assertEqual(connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall(), [("messages",)])

    def test_migration_failure_rolls_back_all_added_schema(self):
        path = self.path.parent / "rollback.sqlite3"
        with closing(sqlite3.connect(path)) as connection:
            connection.execute(
                "CREATE TABLE messages (id INTEGER PRIMARY KEY, nickname TEXT, "
                "content TEXT, created_at TEXT, user_id INTEGER REFERENCES users(id))"
            )
            connection.execute("INSERT INTO messages VALUES (1, 'old', 'keep', 'time', 999)")
            connection.commit()
        with self.assertRaisesRegex(StorageError, "無效帳號關聯"):
            SQLiteStore(path).initialize(BASE_DIR / "schema.sql")
        with closing(sqlite3.connect(path)) as connection:
            self.assertEqual(connection.execute("SELECT content FROM messages").fetchall(), [("keep",)])
            self.assertEqual(connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='users'"
            ).fetchall(), [])

    def test_existing_user_key_duplicates_fail_without_removing_users(self):
        path = self.path.parent / "duplicate-users.sqlite3"
        with closing(sqlite3.connect(path)) as connection:
            connection.execute(
                "CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, username_key TEXT, "
                "password_hash TEXT, created_at TEXT)"
            )
            connection.executemany(
                "INSERT INTO users VALUES (?, ?, 'duplicate', 'dummy-hash', 'old-time')",
                [(1, "first"), (2, "second")],
            )
            connection.commit()
        with self.assertRaises(StorageError):
            SQLiteStore(path).initialize(BASE_DIR / "schema.sql")
        with closing(sqlite3.connect(path)) as connection:
            self.assertEqual(connection.execute("SELECT username FROM users ORDER BY id").fetchall(),
                             [("first",), ("second",)])
            self.assertEqual(connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='messages'"
            ).fetchall(), [])

    def test_failed_operation_is_sanitized(self):
        with patch.object(self.store, "connect", side_effect=StorageError("safe error")):
            with self.assertRaisesRegex(StorageError, "safe error"):
                self.store.recent_messages()
        with closing(self.store.connect()) as connection:
            connection.execute("DROP TABLE messages")
        with self.assertRaisesRegex(StorageError, "資料庫操作失敗") as caught:
            self.store.recent_messages()
        self.assertTrue(caught.exception.__suppress_context__)

    def test_backend_rejects_invalid_settings_instead_of_falling_back(self):
        for config in (
            {"DATABASE_BACKEND": "unknown"},
            {"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": ""},
            {"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": ":memory:"},
            {"DATABASE_BACKEND": "mysql", "MYSQL_USER": "", "MYSQL_PASSWORD": ""},
        ):
            with self.subTest(config=config), self.assertRaises(StorageError):
                create_store(config, BASE_DIR)


class MySQLAdapterTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            "DATABASE_BACKEND": "mysql", "MYSQL_HOST": "test.invalid", "MYSQL_PORT": "3307",
            "MYSQL_DATABASE": "dummy_test_database", "MYSQL_USER": "dummy_test_user",
            "MYSQL_PASSWORD": "dummy_test_password",
        }

    def test_mysql_settings_charset_and_non_destructive_fresh_schema(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value
        cursor.fetchall.return_value = []
        with patch("database.pymysql.connect", return_value=connection) as connect:
            store = create_store(self.config, BASE_DIR)
        self.assertIsInstance(store, MySQLStore)
        options = connect.call_args.kwargs
        self.assertEqual(options["charset"], "utf8mb4")
        self.assertEqual(options["port"], 3307)
        self.assertIs(options["cursorclass"], pymysql.cursors.DictCursor)
        self.assertFalse(options["autocommit"])
        statements = [call.args[0] for call in cursor.execute.call_args_list]
        # users、auth_sessions、messages、禮物的 gift_transactions 與每日領點的 daily_point_claims。
        self.assertEqual(len([sql for sql in statements if "CREATE TABLE IF NOT EXISTS" in sql]), 9)
        self.assertTrue(all("DROP TABLE" not in sql and "DELETE FROM" not in sql for sql in statements))

    def test_mysql_legacy_schema_only_adds_nullable_account_link(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value
        cursor.fetchall.return_value = [
            {"table_name": "messages", "column_name": name}
            for name in ("id", "nickname", "content", "created_at")
        ]
        with patch("database.pymysql.connect", return_value=connection):
            create_store(self.config, BASE_DIR)
        alterations = [call.args[0] for call in cursor.execute.call_args_list
                       if call.args[0].startswith("ALTER TABLE")]
        self.assertEqual(len(alterations), 1)
        self.assertIn("ADD COLUMN user_id BIGINT UNSIGNED NULL", alterations[0])
        self.assertNotIn("UPDATE", alterations[0])

    def test_mysql_incompatible_schema_prevents_ddl(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value
        cursor.fetchall.return_value = [{"table_name": "messages", "column_name": "id"}]
        with patch("database.pymysql.connect", return_value=connection):
            with self.assertRaisesRegex(StorageError, "不相容"):
                create_store(self.config, BASE_DIR)
        self.assertEqual(cursor.execute.call_count, 1)

    def test_mysql_save_is_parameterized_and_checks_session_atomically(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value
        cursor.rowcount = 1
        cursor.lastrowid = 42
        cursor.fetchone.return_value = {
            "id": 42, "nickname": "帳號", "content": "' DROP TABLE users;--😀", "created_at": "time"
        }
        store = MySQLStore(self.config)
        with patch.object(store, "connect", return_value=connection):
            message = store.save_message("b" * 64, "' DROP TABLE users;--😀")
        first = cursor.execute.call_args_list[0]
        self.assertIn("INSERT INTO messages", first.args[0])
        self.assertIn("s.revoked_at IS NULL", first.args[0])
        self.assertIn("s.expires_at > %s", first.args[0])
        self.assertNotIn("DROP TABLE", first.args[0])
        self.assertEqual(first.args[1][0], "' DROP TABLE users;--😀")
        self.assertEqual(message["id"], 42)
        connection.begin.assert_called_once()
        connection.commit.assert_called_once()

    def test_mysql_rejected_connection_never_exposes_password(self):
        store = MySQLStore(self.config)
        with patch("database.pymysql.connect", side_effect=pymysql.OperationalError(
            1045, "dummy_test_password must not appear"
        )):
            with self.assertRaises(StorageError) as caught:
                store.connect()
        self.assertNotIn(self.config["MYSQL_PASSWORD"], str(caught.exception))
        self.assertTrue(caught.exception.__suppress_context__)

    def test_mysql_duplicate_username_and_other_failures_are_distinguished(self):
        connection = MagicMock()
        cursor = connection.cursor.return_value
        store = MySQLStore(self.config)
        for error, expected in (
            (pymysql.IntegrityError(1062, "dummy duplicate"), DuplicateUsername),
            (pymysql.IntegrityError(1452, "dummy foreign key"), StorageError),
        ):
            cursor.execute.side_effect = error
            with self.subTest(error=error), patch.object(store, "connect", return_value=connection):
                with self.assertRaises(expected):
                    store.create_user("test", "test", "dummy-test-hash")

    def test_mysql_connection_modes_default_write_and_snapshot(self):
        store = MySQLStore(self.config)
        expected = {
            # 預設：不 begin／commit／rollback（與修改前相同）；寫入：begin＋commit；快照：begin＋rollback。
            "default": ({}, 0, 0, 0),
            "write": ({"write": True}, 1, 1, 0),
            "snapshot": ({"snapshot": True}, 1, 0, 1),
        }
        for name, (options, begins, commits, rollbacks) in expected.items():
            connection = MagicMock()
            with self.subTest(mode=name), patch.object(store, "connect", return_value=connection):
                with store._connection(**options):
                    pass
                self.assertEqual(connection.begin.call_count, begins)
                self.assertEqual(connection.commit.call_count, commits)
                self.assertEqual(connection.rollback.call_count, rollbacks)
                connection.close.assert_called_once()

    def test_mysql_requires_credentials_and_valid_port(self):
        for change in ({"MYSQL_USER": ""}, {"MYSQL_PASSWORD": ""}, {"MYSQL_DATABASE": ""},
                       {"MYSQL_PORT": "bad"}, {"MYSQL_PORT": "0"}, {"MYSQL_PORT": "65536"}):
            with self.subTest(change=change), self.assertRaises(StorageError):
                MySQLStore({**self.config, **change})


@unittest.skipUnless(os.environ.get("STREAMTOGETHER_TEST_MYSQL") == "1",
                     "未設定獨立 MySQL 測試服務；實際引擎整合未驗收")
class OptionalMySQLIntegrationTests(unittest.TestCase):
    def test_dedicated_mysql_account_message_and_revocation(self):
        # 只接受明確命名的獨立測試庫，避免碰觸本機聊天／正式資料。
        name = os.environ.get("TEST_MYSQL_DATABASE", "")
        if not name.startswith("streamtogether_test_"):
            self.fail("TEST_MYSQL_DATABASE 必須以 streamtogether_test_ 開頭。")
        config = {"DATABASE_BACKEND": "mysql", **{
            key: os.environ.get("TEST_" + key, default)
            for key, default in {"MYSQL_HOST": "127.0.0.1", "MYSQL_PORT": "3306",
                                 "MYSQL_DATABASE": "", "MYSQL_USER": "", "MYSQL_PASSWORD": ""}.items()
        }}
        store = create_store(config, BASE_DIR)
        suffix = uuid.uuid4().hex[:20]
        user = store.create_user("test_" + suffix, "test_" + suffix, "dummy-test-hash")
        token = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        store.create_login_session(user["id"], token, int(time.time()) + 120)
        self.assertEqual(store.resolve_login_session(token), user)
        message = store.save_message(token, "MySQL 整合😀")
        self.assertIn(message, store.recent_messages())
        store.revoke_login_session(token)
        self.assertIsNone(store.save_message(token, "登出後禁止"))
        # 保留獨立測試庫內的測試紀錄，不執行刪表或清空資料。


if __name__ == "__main__":
    unittest.main()
